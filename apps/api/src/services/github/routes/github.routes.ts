// GitHub App route handlers

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { UserId } from '@vessel/shared';
import AdmZip from 'adm-zip';
import { GitHubService } from '../github.service.js';
import { GitHubRepository } from '../github.repository.js';
import { ProjectsRepository } from '../../project/project.repository.js';
import { buildGitHubPayload } from '../../generation/github-payload.util.js';
import { formatCommitMessage } from '../../generation/types/generation.dto.js';
import type { CreateRepoBodyType, PushCodeBodyType } from '../types/github.dto.js';
import { CreateRepoBody } from '../types/github.dto.js';
import type { CreateRepoOptions, FileMap } from '../types/github.types.js';
import {
  GitHubInstallStateError,
  GitHubNotConnectedError,
  GitHubRateLimitError,
  GitHubRepoConflictError,
  GitHubSecretScanError,
  GitHubTokenExpiredError,
  GitHubWebhookSignatureError,
} from '../utils/github-errors.js';
import { UnauthorizedError, NotFoundError } from '@vessel/shared';

// Skip binary blobs and bulky build/VCS artefacts before sending blobs to GitHub.
// Mirrors snapshotArtifact's container-side excludes (.git, node_modules) plus
// front-end build outputs that bloat zips but add no value in source history.
const PUSH_EXCLUDE_PREFIXES = ['.git/', 'node_modules/', '.next/', '.next-verify/', 'dist/', 'build/'];
const PUSH_FILE_SIZE_CAP_BYTES = 1_048_576; // 1 MiB — GitHub blob practical ceiling
const PUSH_TOTAL_FILE_CAP = 2000;

/** Asserts that the userId is set by the auth preHandler — throws at runtime if the
 *  route was misconfigured and authenticate was not applied. */
function requireUserId(request: FastifyRequest): UserId {
  if (!request.userId) {
    throw new UnauthorizedError('Authentication required');
  }
  return request.userId;
}

// Map a typed GitHub error to an HTTP reply. Every body carries a stable
// machine `code` (and a top-level `message`) the client uses to discriminate
// TERMINAL failures (the user must act — finish install / reconnect) from
// transient ones it may safely retry. The legacy `error: <string>` field is
// kept for back-compat with any caller still reading it. Before this, all
// errors went out as a bare `{ error }` with no code, so the client treated
// every failure as transient — retrying terminal auth/install errors and,
// after a proxy-cut long push, surfacing a red "failed" over a push that had
// actually landed ("shows failed even if it succeeded").
function mapGitHubError(err: unknown, reply: FastifyReply): FastifyReply | null {
  if (err instanceof GitHubNotConnectedError) {
    // No installation → the user must finish the install/connect round-trip.
    return reply
      .status(422)
      .send({ error: err.message, message: err.message, code: 'install_incomplete' });
  }
  if (err instanceof GitHubTokenExpiredError) {
    return reply
      .status(401)
      .send({ error: err.message, message: err.message, code: 'oauth_expired' });
  }
  if (err instanceof GitHubRateLimitError) {
    return reply.status(429).send({
      error: err.message,
      message: err.message,
      code: 'rate_limited',
      resetAt: err.resetAt.toISOString(),
    });
  }
  if (err instanceof GitHubRepoConflictError) {
    return reply
      .status(409)
      .send({ error: err.message, message: err.message, code: 'repo_conflict' });
  }
  if (err instanceof GitHubWebhookSignatureError) {
    return reply
      .status(401)
      .send({ error: err.message, message: err.message, code: 'webhook_signature' });
  }
  if (err instanceof GitHubInstallStateError) {
    return reply
      .status(400)
      .send({ error: err.message, message: err.message, code: 'install_incomplete' });
  }
  if (err instanceof GitHubSecretScanError) {
    // TERMINAL — retrying pushes the same secret again. `locations` is
    // path:line only, never the matched value, so it is safe to return to the
    // repo's own owner.
    return reply.status(422).send({
      error: err.message,
      message: err.message,
      code: err.failedClosed ? 'secret_scan_unavailable' : 'secret_detected',
      locations: err.locations,
    });
  }
  return null;
}

/**
 * Machine code only (no reply side-effects) — mirrors mapGitHubError's
 * classification so the two never drift, but always resolves to a string
 * (falling back to 'unknown') for the browser-navigation redirect handlers
 * below, which must never leave the user on a bare JSON body mid-navigation.
 */
function githubErrorCode(err: unknown): string {
  if (err instanceof GitHubNotConnectedError) return 'install_incomplete';
  if (err instanceof GitHubTokenExpiredError) return 'oauth_expired';
  if (err instanceof GitHubRateLimitError) return 'rate_limited';
  if (err instanceof GitHubRepoConflictError) return 'repo_conflict';
  if (err instanceof GitHubWebhookSignatureError) return 'webhook_signature';
  if (err instanceof GitHubInstallStateError) return 'install_incomplete';
  if (err instanceof GitHubSecretScanError) {
    return err.failedClosed ? 'secret_scan_unavailable' : 'secret_detected';
  }
  return 'unknown';
}

/** Redirect a browser-navigation OAuth failure to the frontend's failure card
 *  instead of sending it raw JSON it has no way to act on. */
function redirectGitHubError(
  err: unknown,
  reply: FastifyReply,
  frontendUrl: string,
  path: string,
): FastifyReply {
  // Both callers (/callback, /setup) are browser navigations that only ever
  // see `?error=unknown` — log here, the one chokepoint both route through,
  // so the real cause isn't lost.
  reply.log.error({ err }, 'github_oauth_callback_error');
  return reply.redirect(`${frontendUrl}${path}?error=${encodeURIComponent(githubErrorCode(err))}`);
}

export async function githubRoutes(fastify: FastifyInstance): Promise<void> {
  const service = new GitHubService(fastify.db, fastify.redis, fastify.config, fastify.log);

  // GET /repos/list — repos the installation can access (partial-gen repo picker).
  fastify.get('/repos/list', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const repositories = await service.listUserRepos(requireUserId(request));
      return reply.send({ repositories });
    } catch (err) {
      const mapped = mapGitHubError(err, reply);
      if (mapped) return mapped;
      throw err;
    }
  });

  // GET /repos/:owner/:repo/branches — branch list for the picker's branch dropdown.
  fastify.get<{ Params: { owner: string; repo: string } }>(
    '/repos/:owner/:repo/branches',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const { owner, repo } = request.params;
      try {
        const branches = await service.listBranches(requireUserId(request), owner, repo);
        return reply.send({ branches });
      } catch (err) {
        const mapped = mapGitHubError(err, reply);
        if (mapped) return mapped;
        throw err;
      }
    },
  );

  // GET /connect — initiates GitHub OAuth flow, requires auth.
  // Returns { url } JSON so the frontend can call this with a Bearer token
  // (window.location.href cannot send auth headers) and then redirect the browser.
  // Optional ?projectId=<uuid> / ?session=<uuid> carry a return-trip target
  // through OAuth state (mirrors /install below) — an OAuth-only (re)connect,
  // e.g. token expiry mid-import, no longer dead-ends at /github/connected.
  fastify.get<{ Querystring: { projectId?: string; session?: string } }>(
    '/connect',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      try {
        const url = await service.initiateConnection(
          requireUserId(request),
          request.query.projectId,
          request.query.session,
        );
        return reply.send({ url });
      } catch (err) {
        return mapGitHubError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // GET /callback — GitHub redirects here after OAuth authorisation (no auth required).
  // When the App is configured with "Request user authorization (OAuth) during
  // installation", the Install & Authorize flow also returns here with code +
  // installation_id, so this endpoint serves both /connect and /install round-trips.
  fastify.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    '/callback',
    {},
    async (request, reply) => {
      const { code, state, error } = request.query;
      // GitHub sends `?error=access_denied` (no code/state) when the user
      // cancels on the authorize screen — a mid-navigation browser, not an
      // XHR caller, so this must land on the frontend's failure card, not JSON.
      if (error) {
        const deniedCode = error === 'access_denied' ? 'denied' : 'unknown';
        return reply.redirect(`${fastify.config.github.frontendUrl}/github/connected?error=${deniedCode}`);
      }
      try {
        const { returnProjectId, returnSessionId } = await service.handleCallback(code!, state!);
        // A partial-gen session takes priority — resume the import wizard.
        if (returnSessionId) {
          return reply.redirect(
            `${fastify.config.github.frontendUrl}/import?session=${encodeURIComponent(returnSessionId)}&gh=just-connected`,
          );
        }
        if (returnProjectId) {
          return reply.redirect(
            `${fastify.config.github.frontendUrl}/?projectId=${encodeURIComponent(returnProjectId)}&gh=just-connected`,
          );
        }
        return reply.redirect(`${fastify.config.github.frontendUrl}/github/connected`);
      } catch (err) {
        return redirectGitHubError(err, reply, fastify.config.github.frontendUrl, '/github/connected');
      }
    },
  );

  // GET /install — initiates GitHub App install flow, requires auth.
  // Issues a single-use state token bound to the authenticated user so that
  // the /setup callback can only link the resulting installation to that user.
  // Optional ?projectId=<uuid> carries through the install state so /setup
  // can redirect the browser back to that project view with a push trigger.
  // Optional ?session=<uuid> carries a partial-gen session so /setup resumes
  // the import wizard at that session after the App is installed.
  // Returns { url } JSON — same rationale as /connect above.
  fastify.get<{ Querystring: { projectId?: string; session?: string } }>(
    '/install',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      try {
        const url = await service.initiateAppInstall(
          requireUserId(request),
          request.query.projectId,
          request.query.session,
        );
        return reply.send({ url });
      } catch (err) {
        return mapGitHubError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // GET /setup — GitHub App installation redirect target.
  // Intentionally no preHandler: GitHub's redirect may not carry a session
  // cookie. The trust anchor is the `state` query param, NOT request.userId.
  // handleSetupRedirect refuses to upsert without a valid bound state.
  fastify.get<{ Querystring: { installation_id: string; setup_action: string; state?: string } }>(
    '/setup',
    {},
    async (request, reply) => {
      try {
        const { installation_id, setup_action, state } = request.query;
        const redirectUrl = await service.handleSetupRedirect(
          parseInt(installation_id, 10),
          setup_action,
          state,
        );
        return reply.redirect(redirectUrl);
      } catch (err) {
        return redirectGitHubError(err, reply, fastify.config.github.frontendUrl, '/github/connected');
      }
    },
  );

  // POST /webhook — webhook sub-scope with raw body parser for HMAC verification
  await fastify.register(async (webhookScope) => {
    webhookScope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_req, body, done) => {
        done(null, body);
      },
    );

    webhookScope.post('/webhook', {}, async (request, reply) => {
      try {
        const rawSig = request.headers['x-hub-signature-256'];
        const rawEvent = request.headers['x-github-event'];
        // Reject unsigned or header-less requests before reaching HMAC comparison
        if (!rawSig || !rawEvent || typeof rawSig !== 'string' || typeof rawEvent !== 'string') {
          return reply.status(400).send({ error: 'Missing required webhook headers' });
        }
        const signature: string = rawSig;
        const event: string = rawEvent;
        await service.handleWebhook(request.body, signature, event);
        return reply.status(200).send({ ok: true });
      } catch (err) {
        return mapGitHubError(err, reply) ?? (() => { throw err; })();
      }
    });
  });

  // POST /repos/create — creates a new GitHub repo, requires auth
  fastify.post<{ Body: CreateRepoBodyType }>(
    '/repos/create',
    { preHandler: [fastify.authenticate], schema: { body: CreateRepoBody } },
    async (request, reply) => {
      try {
        const options: CreateRepoOptions = { name: request.body.name };
        if (request.body.description !== undefined) options.description = request.body.description;
        if (request.body.isPrivate !== undefined) options.isPrivate = request.body.isPrivate;
        if (request.body.autoInit !== undefined) options.autoInit = request.body.autoInit;
        const repo = await service.createRepository(requireUserId(request), request.body.projectId, options);
        return reply.status(201).send(repo);
      } catch (err) {
        return mapGitHubError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // POST /push — pushes code to a linked repo, requires auth
  fastify.post<{ Body: PushCodeBodyType }>(
    '/push',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      try {
        const fileMap: FileMap = new Map(
          request.body.files.map((f) => {
            const entry: { content: string; encoding?: 'utf-8' | 'base64' } = { content: f.content };
            if (f.encoding !== undefined) entry.encoding = f.encoding;
            return [f.path, entry] as [string, { content: string; encoding?: 'utf-8' | 'base64' }];
          }),
        );
        const result = await service.pushCode(
          requireUserId(request),
          request.body.projectId,
          fileMap,
          request.body.commitMessage,
        );
        return reply.send(result);
      } catch (err) {
        return mapGitHubError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // GET /status — returns GitHub connection status, requires auth
  fastify.get('/status', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const status = await service.getStatus(requireUserId(request));
      return reply.send(status);
    } catch (err) {
      return mapGitHubError(err, reply) ?? (() => { throw err; })();
    }
  });

  // GET /repos/:projectId — returns the GitHub repo linked to a project, requires auth
  fastify.get<{ Params: { projectId: string } }>(
    '/repos/:projectId',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      try {
        requireUserId(request);
        const repoRecord = await new GitHubRepository(fastify.db).findRepoByProjectId(request.params.projectId);
        if (!repoRecord) return reply.send({ repoFullName: null, htmlUrl: null, defaultBranch: null });
        return reply.send({
          repoFullName: repoRecord.repoFullName,
          htmlUrl: `https://github.com/${repoRecord.repoFullName}`,
          defaultBranch: repoRecord.defaultBranch,
        });
      } catch (err) {
        return mapGitHubError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // POST /push-project/:projectId — retroactive "first push" for a project that
  // was generated before the user connected GitHub. Reads the latest container
  // file tree, reuses buildGitHubPayload (auto-creates the repo when needed),
  // and pushes everything as one commit. Requires auth + project ownership.
  fastify.post<{ Params: { projectId: string }; Body: { commitMessage?: string } | undefined }>(
    '/push-project/:projectId',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const userId = requireUserId(request);
      const { projectId } = request.params;

      // 1. Ownership check — refuse foreign projects without exposing existence.
      const projectsRepo = new ProjectsRepository(fastify.db);
      const project = await projectsRepo.findByIdForUser(projectId, userId);
      if (!project) {
        throw new NotFoundError('Project not found');
      }

      // 2. Concurrency guard. A double-tap on the chip mustn't fire two pushes —
      //    the second caller sees 409 and retries gracefully.
      const lockKey = `github:push:${projectId}`;
      const lockToken = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const acquired = await fastify.redis.set(lockKey, lockToken, 'EX', 60, 'NX');
      if (!acquired) {
        // A push for this project is already running (commonly THIS user's own
        // push on an earlier connection the proxy idle-timed-out, while the
        // server keeps committing). `push_in_progress` tells the client to wait
        // for that in-flight push to land rather than treat it as a failure or
        // fire a duplicate push.
        return reply.status(409).send({
          error: 'Push already in progress for this project',
          message: 'A push for this project is already in progress.',
          code: 'push_in_progress',
        });
      }

      try {
        // 3. Default commit message from the project's first user prompt so the
        //    initial commit reads like "feat: <what the user asked for>".
        let commitMessage = request.body?.commitMessage;
        if (!commitMessage) {
          const messages = await projectsRepo.findMessages(projectId);
          const firstUserMsg = messages.find((m) => m.role === 'user');
          const seed = firstUserMsg?.content ?? '';
          commitMessage = seed
            ? `Initial commit: ${formatCommitMessage(seed)}`
            : 'Initial commit from microdolphin';
        } else {
          commitMessage = formatCommitMessage(commitMessage);
        }

        // 4. Resolve repo (creates one if first push) + auth payload.
        const payload = await buildGitHubPayload(
          userId,
          projectId,
          commitMessage,
          { db: fastify.db, redis: fastify.redis, config: fastify.config, log: request.log },
        );
        if (!payload) {
          throw new GitHubNotConnectedError();
        }

        // 5. Snapshot live container files (excludes .git + node_modules already)
        //    and unpack into a FileMap for the Git Data API.
        let zipBuffer: Buffer;
        try {
          zipBuffer = await fastify.containerService.snapshotArtifact(projectId);
        } catch (err) {
          request.log.warn({ err, projectId }, 'github_push_project_snapshot_failed');
          return reply.status(503).send({
            error: 'Project files are not available right now. Try again once the preview is up.',
            message: 'Project files are not available right now. Try again once the preview is up.',
            code: 'snapshot_unavailable',
          });
        }

        const zip = new AdmZip(zipBuffer);
        const entries = zip.getEntries();
        const fileMap: FileMap = new Map();
        let totalFiles = 0;

        for (const entry of entries) {
          if (entry.isDirectory) continue;
          const path = entry.entryName.replace(/^\.\//, '');
          if (PUSH_EXCLUDE_PREFIXES.some((p) => path.startsWith(p))) continue;
          if (entry.header.size > PUSH_FILE_SIZE_CAP_BYTES) {
            request.log.warn(
              { projectId, path, size: entry.header.size },
              'github_push_project_skip_large_file',
            );
            continue;
          }
          if (totalFiles >= PUSH_TOTAL_FILE_CAP) {
            request.log.warn({ projectId, totalFiles }, 'github_push_project_file_cap_hit');
            break;
          }
          const raw = entry.getData();
          // Heuristic: if the buffer has any null bytes in the first 8 KiB,
          // treat as binary and base64-encode for GitHub.
          const sniff = raw.subarray(0, Math.min(raw.length, 8192));
          const isBinary = sniff.includes(0);
          fileMap.set(path, isBinary
            ? { content: raw.toString('base64'), encoding: 'base64' }
            : { content: raw.toString('utf-8'), encoding: 'utf-8' });
          totalFiles += 1;
        }

        if (fileMap.size === 0) {
          return reply.status(422).send({
            error: 'No files to push for this project',
            message: 'No files to push for this project.',
            code: 'no_files',
          });
        }

        // 6. Push via the existing Git Data API path.
        const result = await service.pushCode(userId, projectId, fileMap, commitMessage);

        // 7. Resolve the linked repo for a richer response.
        const linked = await new GitHubRepository(fastify.db).findRepoByProjectId(projectId);
        return reply.send({
          repoFullName: linked?.repoFullName ?? null,
          htmlUrl: linked ? `https://github.com/${linked.repoFullName}` : null,
          commitSha: result.sha,
          filesPushed: result.filesChanged,
          isFirstPush: payload.is_first_push,
        });
      } catch (err) {
        return mapGitHubError(err, reply) ?? (() => { throw err; })();
      } finally {
        // Release the lock only if we still own it — protects against TTL races.
        const current = await fastify.redis.get(lockKey);
        if (current === lockToken) {
          await fastify.redis.del(lockKey);
        }
      }
    },
  );

  // DELETE /disconnect — disconnects GitHub integration, requires auth
  fastify.delete('/disconnect', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      await service.disconnect(requireUserId(request));
      return reply.send({ message: 'GitHub disconnected successfully' });
    } catch (err) {
      return mapGitHubError(err, reply) ?? (() => { throw err; })();
    }
  });
}
