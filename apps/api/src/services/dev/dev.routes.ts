// DEVELOPMENT-ONLY routes. Registered by app.ts only when NODE_ENV !== 'production'.
//
// WHY THESE EXIST (T045). The substrate — warm pool, workspace volume, template
// staging, dev-server boot, preview proxy — had never been exercised end to end.
// Every piece had unit tests and none of them proved a request reaches a running
// dev server. These routes do exactly that, and deliberately nothing more: they
// drive the SAME code paths as a generation, minus the model.
//
// They are unauthenticated (see PUBLIC_ROUTES in plugins/route-guard.ts), which
// is why they must never exist in production. app.ts is the single gate.
//
// T081 added ONE thing: an optional `ownerUserId` on the create body. The route
// still defaults to the fixed dev user, so every existing caller is unchanged.
// It exists because a two-browser collaboration test needs the workspace owned
// by a user that can LOG IN: `projects.user_id` is what every owner gate reads
// (`GET /projects/:id`, `/sandbox/preview-token/:id`, resume, stop, delete), and
// DEV_USER_ID is a row with no password behind it. The alternative was to
// UPDATE `projects.user_id` in psql after the fact — which is what T088 had to
// do, and which needs database credentials to run a test that otherwise needs
// none.
//
// T105 MOVED THE CREATE'S BODY OUT OF HERE. `POST /workspaces` is now a real,
// authenticated product route, and it does the same three things this one did:
// insert the row + its thread, claim a container, stage a template and boot it.
// Keeping two implementations of that would guarantee they drift — this route
// staged `web-blank` and nothing else, and would have kept doing so while the
// product grew five more templates — so the create below is a thin adapter over
// `WorkspaceService`.
//
// WHAT DID NOT CHANGE, because a live end-to-end suite depends on every one of
// them: the path, the 200 (not 201), the response field names, the fixed dev
// owner, and the fact that no Bearer is required. What did: `template` now
// accepts any of the six in the catalogue.

import { neonConfigured } from '../workspace/template-catalog.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { signPreviewToken } from '../../utils/preview-token.util.js';
import {
  WorkspaceCreateError,
  WorkspaceService,
} from '../workspace/workspace.service.js';

/**
 * A stable local identity to own dev workspaces. `projects.user_id` is NOT NULL
 * and references `users`, so a project needs a user; a fixed uuid keeps repeated
 * runs from littering the table.
 */
const DEV_USER_ID = '00000000-0000-4000-8000-000000000001';

/**
 * A uuid, and only a uuid. `ownerUserId` reaches a query as a bound parameter
 * so this is not an injection guard; it is what turns "a user id that is not a
 * uuid" into a 400 instead of a Postgres `invalid input syntax for type uuid`
 * raised from inside the INSERT, which the caller would see as a 500.
 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CreateBody {
  template?: string;
  title?: string;
  /**
   * Who owns the workspace. Defaults to DEV_USER_ID, which is what every
   * caller before T081 got. Naming a real registered user is what lets a
   * browser log in and open it — see the header.
   */
  ownerUserId?: string;
}

export async function devRoutes(fastify: FastifyInstance): Promise<void> {
  const workspaces = new WorkspaceService({
    db: fastify.db,
    redis: fastify.redis,
    log: fastify.log,
    pipeline: fastify.sandboxPipeline,
    // Mirrors NeonClient.provisionForApp: without a key and a project or org, it hands back a stub DSN.
    databaseAvailable:
      neonConfigured(fastify.config?.neon),
  });

  fastify.post(
    '/workspaces',
    async (request: FastifyRequest<{ Body: CreateBody }>, reply) => {
      const startedAt = Date.now();
      const body = request.body ?? {};

      // Still `web-blank` by default: that is what every caller written before
      // T105 sends, and the e2e fixture sends it explicitly. The difference is
      // that the other five are no longer refused — the template vocabulary is
      // the catalogue's now, and `WorkspaceService` is what enforces it.
      const template = body.template ?? 'web-blank';

      const ownerUserId = body.ownerUserId ?? DEV_USER_ID;
      if (!UUID_RE.test(ownerUserId)) {
        return reply.code(400).send({
          error: 'invalid_owner_user_id',
          message: '`ownerUserId` must be a uuid naming an existing users row.',
        });
      }

      if (ownerUserId === DEV_USER_ID) {
        await fastify.db.query(
          `INSERT INTO users (id, email, name, handle, provider, email_verified)
           VALUES ($1, 'dev@vessel.local', 'Dev', 'dev', 'email', true)
           ON CONFLICT (id) DO NOTHING`,
          [DEV_USER_ID],
        );
      } else {
        // A named owner is NOT created. `projects.user_id` references `users`,
        // so an unknown id would fail the foreign key half a second later with
        // a 500; answering 400 here says which field was wrong. Registering the
        // user is the caller's job and `POST /auth/register` is public.
        const { rows: owner } = await fastify.db.query<{ id: string }>(
          `SELECT id FROM users WHERE id = $1`,
          [ownerUserId],
        );
        if (owner.length === 0) {
          return reply.code(400).send({
            error: 'unknown_owner_user_id',
            message:
              '`ownerUserId` names no users row. Register the user first — ' +
              'POST /auth/register is public.',
          });
        }
      }

      try {
        const created = await workspaces.create({
          userId: ownerUserId,
          kind: 'template',
          template,
          name: body.title ?? 'dev workspace',
        });

        const suffix = fastify.config.preview.hostSuffix;
        // The WEB lane is `private`, so the proxy demands a preview token. Mint
        // one with the SAME signer the generation routes use, rather than
        // unsetting the secret to make the gate fail open — the point of an
        // end-to-end test is to go through the controls, not around them.
        // Returned as a ready-to-use URL because a `?preview_token=` query param
        // is the path a real client takes when the cookie is cross-site.
        const secret = fastify.config.docker.previewTokenSecret;
        const expiresAt = Date.now() + 60 * 60 * 1000;
        const projectId = created.workspace.id;
        const previewToken = secret
          ? signPreviewToken(projectId, ownerUserId, expiresAt, secret)
          : null;
        const base = suffix
          ? `https://${created.previewPort}-${projectId}${suffix}/`
          : null;
        return reply.send({
          workspaceId: projectId,
          ownerUserId,
          // Additive (T105): which template actually landed in /app, and the
          // thread the workspace was created with. Both were knowable only from
          // the logs before.
          template: created.workspace.template,
          threadId: created.thread.id,
          containerId: created.containerId,
          containerIp: created.containerIp,
          previewPort: created.previewPort,
          // The lane grammar: `<port-or-name>-<projectId>` in ONE DNS label.
          previewUrl: base,
          // The gate is real: `previewUrl` alone returns 401.
          previewUrlWithToken:
            base && previewToken ? `${base}?preview_token=${previewToken}` : base,
          previewToken,
          timings: {
            claimMs: created.timings.claimMs,
            stageMs: created.timings.stageMs,
            bootMs: created.timings.bootMs,
            totalMs: Date.now() - startedAt,
          },
        });
      } catch (err) {
        if (err instanceof WorkspaceCreateError) {
          request.log.error(
            { err, template, workspaceId: err.workspaceId ?? null },
            'dev_workspace_provision_failed',
          );
          return reply.code(err.statusCode).send({
            // A boot failure keeps the code the pre-T105 route used, so a caller
            // that switched on it still works; the validation failures are new
            // codes for cases that used to be one `unsupported_template`.
            error: err.code,
            ...(err.workspaceId ? { workspaceId: err.workspaceId } : {}),
            message: err.message,
          });
        }
        request.log.error({ err }, 'dev_workspace_provision_failed');
        return reply.code(500).send({
          error: 'provision_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  // ── Sleep and wake (T046) ────────────────────────────────────────────────
  //
  // The three states a workspace can be in, each reachable on its own so the
  // transitions can be measured rather than argued about. Stop leaves the
  // container `exited`; resume starts THAT container back up; delete is the only
  // thing that removes it.

  fastify.post(
    '/workspaces/:id/stop',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const startedAt = Date.now();
      await fastify.containerService.stopProjectContainer(request.params.id);
      return reply.send({ workspaceId: request.params.id, stoppedInMs: Date.now() - startedAt });
    },
  );

  fastify.post(
    '/workspaces/:id/resume',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const projectId = request.params.id;
      const startedAt = Date.now();
      try {
        const r = await fastify.resumeService.resume(projectId);
        const suffix = fastify.config.preview.hostSuffix;
        const secret = fastify.config.docker.previewTokenSecret;
        const base = suffix ? `https://${r.previewPort}-${projectId}${suffix}/` : null;
        const token = secret
          ? signPreviewToken(projectId, DEV_USER_ID, Date.now() + 60 * 60 * 1000, secret)
          : null;
        return reply.send({
          workspaceId: projectId,
          previewPort: r.previewPort,
          alreadyRunning: r.alreadyRunning,
          previewUrlWithToken: base && token ? `${base}?preview_token=${token}` : base,
          // The number this task exists to produce.
          wakeMs: Date.now() - startedAt,
        });
      } catch (err) {
        request.log.error({ err, projectId }, 'dev_workspace_resume_failed');
        return reply.code(500).send({
          error: 'resume_failed',
          workspaceId: projectId,
          wakeMs: Date.now() - startedAt,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  fastify.delete(
    '/workspaces/:id',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      // The ONLY path that removes the container — and, since this is a
      // workspace DELETE rather than a cancel, its `vsl-ws-<id>` volume too.
      // Without `removeVolume` the container went and the volume stayed on disk
      // forever; T115 caught it in the docker-proxy access log, where the API
      // never issued a `DELETE /volumes/…` at all, and `scripts/docker-clean.sh`
      // has a stanza for orphaned `vsl-ws-*` volumes only because of this.
      await fastify.containerService.deleteProjectContainer(request.params.id, {
        removeVolume: true,
      });
      return reply.send({ workspaceId: request.params.id, deleted: true });
    },
  );
}
