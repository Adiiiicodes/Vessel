// scm.service.ts (T109) — `git push` from a workspace container, with the
// credential supplied through an askpass helper and a secret scan in front of it.
//
// ── THE ORDER OF THE CHECKS IS THE DESIGN ────────────────────────────────────
//
//   1. the container is running        409  there is nothing to push from
//   2. HEAD exists                     409  a repository with no commits
//   3. THE SECRET SCAN                 409  SECRET_DETECTED — and NOTHING is pushed
//                                      409  SECRET_SCAN_TOO_LARGE — it could not
//                                           read the whole change-set
//   4. is there a GitHub App           503  GITHUB_NOT_CONFIGURED
//   5. which remote, which branch      409  NO_REMOTE
//   6. mint a token                    422  GITHUB_NOT_CONNECTED
//   7. askpass, push, delete           200
//
// THE SCAN RUNS BEFORE THE CREDENTIAL, and that ordering is load-bearing rather
// than incidental. On a deployment with no GitHub App every push ends at step 4,
// and if the scan sat after it the whole feature would be untestable here — the
// one thing that must work would be the one thing never exercised. It is also
// the right order on a configured deployment: minting a token for a push that a
// scan is about to block spends a GitHub API call and puts a live credential in
// this process's memory for no reason.
//
// The scan is also the LAST thing before the push in the sense that matters:
// nothing between step 3 and step 7 writes to the worktree, so there is no
// window in which a file could change after being cleared. (D10's own comment —
// "run IMMEDIATELY before `git push`, a later heal step can write a secret after
// an earlier scan passed" — is about the generation pipeline, which has such a
// step. This path has none.)
//
// ── WHAT IS SCANNED ──────────────────────────────────────────────────────────
//
// `git diff <base>..HEAD`, where base is the branch's upstream if it has one and
// git's empty tree if it does not. That is exactly the set of lines this push
// adds to the remote: a first push is the whole repository as additions, and a
// subsequent one is only what is new. Scanning the worktree instead would flag
// credentials already on the remote — which this push cannot un-send, and which
// would block the workspace permanently.
//
// ── ALL OF IT, OR NONE OF IT (T112) ─────────────────────────────────────────
//
// `execInWorkspace` stops accumulating stdout at 12 MiB and reports that it did.
// T109 logged that and let the push proceed, which was a deliberate choice
// against blocking a legitimate large push and was a hole with a name: a scan
// that read the first 12 MiB of a change-set has checked a PREFIX of it, and a
// prefix is not a verdict. Anyone who wanted past the scan could get there with
// a big enough diff, and — far more likely than anyone wanting to — a first push
// of a repository with a checked-in dataset silently stopped being scanned at
// all in the part nobody looked at.
//
// It refuses now, with `SECRET_SCAN_TOO_LARGE` and the two things that actually
// clear it: push in smaller commits, or stop committing the generated files.
// That is the same rule the unreadable-diff case has always followed — this
// edge's whole justification is that nothing leaves the machine unread.

import type Dockerode from 'dockerode';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import { GitHubService } from '../github/github.service.js';
import {
  isGitHubAppConfigured,
  resolveInstallationToken,
} from '../github/installation-token.js';
import {
  GitHubNotConfiguredError,
  GitHubNotConnectedError,
} from '../github/utils/github-errors.js';
import {
  execInWorkspace,
  DEFAULT_MAX_OUTPUT,
  type ExecResult,
  type WorkspaceExec,
} from './container-exec.js';
import { createAskpass, destroyAskpass } from './askpass.js';
import { scanPushDiff, type PushFinding } from './pre-push-scan.js';

/** The worktree inside every workspace container. */
export const WORKTREE = '/app';

/**
 * Git's empty tree object — the same forty hex digits in every repository ever
 * created, because it is the SHA-1 of an empty tree and nothing else.
 *
 * It is what makes a FIRST push and a subsequent one one code path:
 * `git diff <EMPTY_TREE> HEAD` is the whole repository rendered as additions, so
 * the scanner reads the same shape either way and there is no "first push"
 * branch to get wrong.
 */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** How long one in-container command may run before `timeout` kills it. The
 *  push is the long one: a first push of a repository over the sandbox's egress
 *  proxy is measured in tens of seconds. */
const GIT_BACKSTOP_SECONDS = 45;
const PUSH_BACKSTOP_SECONDS = 150;

export interface PushRequest {
  workspaceId: string;
  /** Whose GitHub installation to push with, and whose authority is spent. */
  actingUserId: string;
  remote?: string;
  branch?: string;
}

export interface PushSuccess {
  workspaceId: string;
  remote: string;
  branch: string;
  /** The ref that moved on the remote, e.g. `refs/heads/main`. */
  remoteRef: string;
  sha: string;
  forced: boolean;
  /** Files the pre-push scan read. */
  scanned: number;
}

/**
 * Why the scan could not vouch for the change-set, when it could not.
 *
 * `diff_failed` — git would not produce the diff at all.
 * `diff_too_large` — it produced one bigger than this process reads.
 *
 * Neither is a finding, and neither is a pass.
 */
export type ScanGap = 'diff_failed' | 'diff_too_large';

/** Every refusal this service produces, as one shape the routes map to a status. */
export class ScmPushError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly findings?: PushFinding[],
  ) {
    super(message);
    this.name = 'ScmPushError';
  }
}

export interface ScmDeps {
  db: Pool;
  /** The installation-token cache lives here; `GitHubService` owns its TTL. */
  redis: Redis;
  docker: Dockerode;
  config: AppConfig;
  log: FastifyBaseLogger;
  /**
   * The token layer, injectable.
   *
   * NOT because the real one is hard to construct — it is four arguments — but
   * because the whole askpass lifecycle has to be TESTABLE on a deployment with
   * no GitHub App, which is every deployment this platform currently has. A test
   * that could only reach step 4 would leave steps 6 and 7 — the ones that
   * handle a live credential — permanently unexercised.
   */
  github?: Pick<GitHubService, 'getTokenForUser'>;
  /** The container to push from. Overridable for the same reason. */
  resolveContainer?: (workspaceId: string) => Promise<{ containerId: string } | null>;
  /**
   * WHERE THE COMMANDS RUN. Absent — which is every construction in this
   * repository outside a test — means `docker exec` into the workspace
   * container, exactly as before.
   *
   * WHY IT EXISTS. Nothing had ever pushed. T109 built this path against a
   * mocked exec and the deployment answers `GITHUB_NOT_CONFIGURED`, so the
   * askpass helper had never been written by a real shell, git had never been
   * asked for a credential, `--porcelain` had never printed a line this parser
   * read, and the scan had never stood between a real diff and a real remote.
   * With this seam the whole path runs against a bare repository over loopback
   * HTTP — real helper file, real git, real porcelain, real scan.
   *
   * WHY IT CANNOT BE A BYPASS, which is the only question worth asking about a
   * seam on a security path:
   *
   *   IT IS THE TRANSPORT, NOT THE POLICY. Every step of `push` — the HEAD
   *   check, `git diff`, the push itself — goes through this one function. A
   *   substitute exec does not sit BETWEEN the scan and the push; it IS both of
   *   them. Something that lied to the push would lie to the scan first, and a
   *   diff it fabricated is a diff the scanner still reads. There is no
   *   argument to `push`, no request body and no database row that reaches it.
   *
   *   IT IS CONSTRUCTOR-SCOPED. `scm.routes.ts` and `scm-internal.routes.ts`
   *   are the only two places that build a `ScmService`, and neither passes it,
   *   so on a running deployment this is always `docker exec`. Nothing at
   *   request time can set it, and `scm-seam-is-not-a-bypass.test.ts` asserts
   *   both of those properties against the source.
   */
  exec?: WorkspaceExec;
}

export class ScmService {
  private readonly github: Pick<GitHubService, 'getTokenForUser'>;
  private readonly exec: WorkspaceExec;

  constructor(private readonly deps: ScmDeps) {
    this.github =
      deps.github ?? new GitHubService(deps.db, deps.redis, deps.config, deps.log);
    this.exec =
      deps.exec ??
      ((containerId, options) => execInWorkspace(deps.docker, containerId, options));
  }

  /** The deployment's answer, for a precondition endpoint that must not push to
   *  find out. */
  isGitHubConfigured(): boolean {
    return isGitHubAppConfigured(this.deps.config);
  }

  async push(req: PushRequest): Promise<PushSuccess> {
    const { log } = this.deps;

    // ── 1. THE CONTAINER ────────────────────────────────────────────────────
    const container = await this.container(req.workspaceId);
    if (!container) {
      throw new ScmPushError(
        409,
        'WORKSPACE_NOT_RUNNING',
        'This workspace has no running container to push from. Open it and try again.',
      );
    }
    const cid = container.containerId;

    // ── 2. IS THERE ANYTHING TO PUSH ────────────────────────────────────────
    const head = await this.git(cid, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (head.exitCode !== 0) {
      throw new ScmPushError(
        409,
        'NOTHING_TO_PUSH',
        'This repository has no commits yet. Commit something first.',
      );
    }
    const sha = head.stdout.trim();

    // ── 3. THE SECRET SCAN — BEFORE ANY CREDENTIAL EXISTS ───────────────────
    const scan = await this.scan(cid);
    if (scan.blocked) {
      log.warn(
        {
          op: 'scm_push_blocked',
          workspaceId: req.workspaceId,
          userId: req.actingUserId,
          findings: scan.findings.length,
          failedClosed: scan.failedClosed,
          gap: scan.gap,
          // The LOCATIONS only. Never a preview, never a value: this line lands
          // in an operator's log aggregator, which is not a place to put a
          // credential that was blocked precisely so it would not travel.
          locations: scan.findings.slice(0, 20).map((f) => `${f.path}:${f.line}`),
        },
        'scm_push_blocked_by_secret_scan',
      );
      // THE GAP OUTRANKS THE FINDINGS, and it carries them anyway. A diff the
      // scan could not read in full is a change-set it cannot vouch for
      // whatever it found in the part it did read — so the refusal names the
      // cap, and the findings ride along so a fix can be one pass rather than
      // two round trips.
      if (scan.gap === 'diff_too_large') {
        throw new ScmPushError(
          409,
          'SECRET_SCAN_TOO_LARGE',
          `The push was blocked: the change-set between the upstream and HEAD is larger ` +
            `than the ${Math.floor(DEFAULT_MAX_OUTPUT / (1024 * 1024))} MiB the pre-push ` +
            'secret scan can read, so part of it was never checked. NOTHING was pushed. ' +
            'Push in smaller commits, or exclude generated files — a build output or a ' +
            'checked-in dataset is the usual cause — and commit the removal.',
          scan.findings.length > 0 ? scan.findings : undefined,
        );
      }
      if (scan.failedClosed) {
        throw new ScmPushError(
          409,
          'SECRET_SCAN_UNAVAILABLE',
          'The pre-push secret scan could not complete, so nothing was pushed.',
        );
      }
      throw new ScmPushError(
        409,
        'SECRET_DETECTED',
        `The push was blocked: ${scan.findings.length} line${scan.findings.length === 1 ? '' : 's'} ` +
          'in the commits being pushed look like a credential. NOTHING was pushed. ' +
          'Remove them, commit the removal, and push again — retrying without a change ' +
          'will produce this same answer.',
        scan.findings,
      );
    }

    // ── 4. CAN THIS DEPLOYMENT PUSH AT ALL ──────────────────────────────────
    //
    // ASKED OF THE SERVICE, not of an env file, and asked AFTER the scan so the
    // scan is exercised on a deployment that cannot push. The message says the
    // scan already passed, because "your push was rejected" reads as "you did
    // something wrong" and this is nobody's fault but the operator's.
    if (!this.isGitHubConfigured()) {
      throw new ScmPushError(
        503,
        'GITHUB_NOT_CONFIGURED',
        'Pushing is not configured on this deployment: there is no GitHub App to ' +
          'authenticate with. The pre-push secret scan ran and passed; everything else ' +
          'about this workspace is unaffected.',
      );
    }

    // ── 5. WHERE TO ───────────────────────────────────────────────────────────
    const target = await this.target(cid, req);

    // ── 6. THE TOKEN ────────────────────────────────────────────────────────
    let token: string;
    try {
      token = await resolveInstallationToken({
        config: this.deps.config,
        github: this.github,
        userId: req.actingUserId,
      });
    } catch (err) {
      if (err instanceof GitHubNotConfiguredError) {
        throw new ScmPushError(503, 'GITHUB_NOT_CONFIGURED', err.message);
      }
      if (err instanceof GitHubNotConnectedError) {
        throw new ScmPushError(
          422,
          'GITHUB_NOT_CONNECTED',
          'Connect your GitHub account first — GET /github/connect returns the install URL.',
        );
      }
      throw new ScmPushError(
        502,
        'GITHUB_TOKEN_FAILED',
        'GitHub would not issue a token for this push.',
      );
    }

    // ── 7. THE PUSH ─────────────────────────────────────────────────────────
    const askpass = await createAskpass(this.exec, cid, token);
    // The local no longer holds it: everything past this point reads the helper.
    token = '';
    try {
      const res = await this.exec(cid, {
        argv: [
          'timeout',
          String(PUSH_BACKSTOP_SECONDS),
          ...gitArgv([
            'push',
            '--porcelain',
            target.remote,
            `HEAD:refs/heads/${target.branch}`,
          ]),
        ],
        env: askpass.env,
      });

      if (res.exitCode !== 0) {
        // git's own first useful line. `remote: Permission to o/r denied` and
        // `! [rejected] main -> main (fetch first)` are sentences the person
        // pushing can act on, and no paraphrase of them is better. The token was
        // never in the command, so nothing here can carry it.
        throw new ScmPushError(
          res.exitCode === 124 ? 504 : 502,
          res.exitCode === 124 ? 'PUSH_TIMED_OUT' : 'PUSH_REJECTED',
          firstUsefulLine(res.stderr) || firstUsefulLine(res.stdout) ||
            `git push exited ${res.exitCode}`,
        );
      }

      const parsed = parsePorcelainPush(res.stdout);
      log.info(
        {
          op: 'scm_pushed',
          workspaceId: req.workspaceId,
          userId: req.actingUserId,
          remote: target.remote,
          branch: target.branch,
          sha,
          scannedFiles: scan.files,
          scannedLines: scan.lines,
        },
        'scm_push_ok',
      );
      return {
        workspaceId: req.workspaceId,
        remote: target.remote,
        branch: target.branch,
        remoteRef: parsed.remoteRef ?? `refs/heads/${target.branch}`,
        sha,
        forced: parsed.forced,
        scanned: scan.files,
      };
    } finally {
      // ALWAYS, on every exit from the block above — the success, the throw, and
      // an exception from inside dockerode alike. A helper left behind is a live
      // GitHub token sitting in a filesystem.
      const removal = await destroyAskpass(this.exec, cid, askpass);
      if (!removal.removed) {
        // LOUD. This is the one failure on this path that leaves something
        // dangerous behind, and it must not be a debug line.
        log.error(
          { op: 'scm_askpass_orphaned', workspaceId: req.workspaceId, path: askpass.path,
            err: removal.error },
          'THE PUSH CREDENTIAL HELPER COULD NOT BE DELETED — a GitHub token is on ' +
            'this container until it is stopped',
        );
      }
    }
  }

  // ── The pieces ────────────────────────────────────────────────────────────

  private async container(workspaceId: string): Promise<{ containerId: string } | null> {
    if (this.deps.resolveContainer) return this.deps.resolveContainer(workspaceId);
    const { rows } = await this.deps.db.query<{ container_id: string; status: string }>(
      `SELECT container_id, status FROM project_containers WHERE project_id = $1::uuid`,
      [workspaceId],
    );
    const row = rows[0];
    if (!row || row.status !== 'running' || !row.container_id) return null;
    return { containerId: row.container_id };
  }

  /**
   * Run the pre-push scan.
   *
   * The base is `@{upstream}` when the branch has one, and the empty tree when
   * it does not. `rev-parse --verify -q @{upstream}` answers the question in one
   * command and exits non-zero rather than printing an error when there is no
   * upstream, which is the normal case for a workspace nobody has pushed yet.
   *
   * `gap` is the scan saying it could not vouch for the change-set, and WHY. It
   * is separate from `blocked` because the two need different words in front of
   * a person: "these three lines look like credentials" is a list to act on, and
   * "I could not read all of this" is not a finding at all.
   */
  private async scan(
    containerId: string,
  ): Promise<ReturnType<typeof scanPushDiff> & { files: number; gap: ScanGap | null }> {
    const upstream = await this.git(containerId, ['rev-parse', '--verify', '-q', '@{upstream}']);
    const base = upstream.exitCode === 0 && upstream.stdout.trim() ? upstream.stdout.trim() : EMPTY_TREE;

    const diff = await this.git(
      containerId,
      // `--no-textconv` so a repository with a `.gitattributes` textconv filter
      // cannot decide what the scanner reads. `--no-color` because ANSI escapes
      // inside a matched line would break both the patterns and the preview.
      ['diff', '--no-color', '--no-ext-diff', '--no-textconv', base, 'HEAD'],
    );
    if (diff.exitCode !== 0 && diff.exitCode !== 1) {
      // FAIL CLOSED. A diff that could not be produced is a change-set that was
      // not read, and pushing it would be pushing something unscanned.
      return {
        blocked: true,
        findings: [],
        files: 0,
        lines: 0,
        failedClosed: true,
        truncated: false,
        gap: 'diff_failed',
      };
    }

    const result = scanPushDiff(diff.stdout);

    // FAIL CLOSED, FOR THE SAME REASON, ONE STEP FURTHER ALONG. The diff was
    // produced and only its first 12 MiB reached this process; the rest was
    // drained and dropped. Everything past the cap is unread, so the honest
    // answer is a refusal rather than a log line nobody reads and a push that
    // went out anyway. It is `blocked` as well as `gap`ped, so a caller that
    // only knows about `blocked` — the shape this returned before — cannot let
    // it through by omission.
    if (diff.truncated) {
      this.deps.log.warn(
        { op: 'scm_push_scan_over_cap', capBytes: DEFAULT_MAX_OUTPUT, findings: result.findings.length },
        'the pre-push diff hit the output cap; the push is refused rather than partly scanned',
      );
      return { ...result, blocked: true, gap: 'diff_too_large' };
    }

    return { ...result, gap: null };
  }

  /**
   * Which remote and which branch.
   *
   * THE REMOTE MAY BE A URL. `git push <url> HEAD:refs/heads/x` is as valid as
   * `git push origin …`, and it is how a workspace with no configured remote
   * pushes to the repository it was imported from — `workspaces.source_repo`
   * holds `owner/repo` and the URL is built from it. Nothing is written into
   * `.git/config`: a `git remote add` would persist a remote the user did not
   * ask for, into a repository that is theirs.
   */
  private async target(
    containerId: string,
    req: PushRequest,
  ): Promise<{ remote: string; branch: string }> {
    const branch = req.branch?.trim() || (await this.currentBranch(containerId));
    if (!branch) {
      throw new ScmPushError(
        409,
        'DETACHED_HEAD',
        'This workspace is on a detached HEAD. Switch to a branch before pushing.',
      );
    }
    if (!/^[A-Za-z0-9._\-/]{1,255}$/.test(branch) || branch.includes('..') || branch.startsWith('-')) {
      throw new ScmPushError(400, 'INVALID_BRANCH', 'That is not a valid branch name.');
    }

    const requested = req.remote?.trim();
    if (requested) {
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(requested)) {
        throw new ScmPushError(400, 'INVALID_REMOTE', 'That is not a valid remote name.');
      }
      return { remote: requested, branch };
    }

    const origin = await this.git(containerId, ['remote', 'get-url', 'origin']);
    if (origin.exitCode === 0 && origin.stdout.trim()) {
      return { remote: 'origin', branch };
    }

    const { rows } = await this.deps.db.query<{ source_repo: string | null }>(
      `SELECT source_repo FROM workspaces WHERE id = $1::uuid`,
      [req.workspaceId],
    );
    const repo = rows[0]?.source_repo?.trim();
    if (repo && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
      return { remote: `https://github.com/${repo}.git`, branch };
    }

    throw new ScmPushError(
      409,
      'NO_REMOTE',
      'This workspace has no git remote and no source repository, so there is nowhere ' +
        'to push it. Add a remote inside the workspace, or import it from GitHub.',
    );
  }

  private async currentBranch(containerId: string): Promise<string> {
    const res = await this.git(containerId, ['symbolic-ref', '--short', '-q', 'HEAD']);
    return res.exitCode === 0 ? res.stdout.trim() : '';
  }

  /** One read-only git command, with the same guards the hub's git commands use. */
  private git(containerId: string, args: string[]): Promise<ExecResult> {
    return this.exec(containerId, {
      argv: ['timeout', String(GIT_BACKSTOP_SECONDS), ...gitArgv(args)],
    });
  }
}

/**
 * The shared git prefix. The same three guards `apps/hub/internal/vcs` applies,
 * spelled the same way, because a workspace whose `safe.directory` is honoured
 * by one service and not the other is a workspace where half the features work.
 */
export function gitArgv(args: string[]): string[] {
  return [
    'git',
    '-c',
    `safe.directory=${WORKTREE}`,
    '-c',
    'core.pager=cat',
    // No credential store, ever. `GIT_CONFIG_NOSYSTEM` covers /etc; this covers
    // a helper the user configured in their own repository, which would
    // otherwise be consulted before — and could cache — this push's token.
    '-c',
    'credential.helper=',
    '-C',
    WORKTREE,
    ...args,
  ];
}

/**
 * Read `git push --porcelain`'s machine output.
 *
 *   To https://github.com/o/r.git
 *   =\trefs/heads/main:refs/heads/main\t[up to date]
 *   \trefs/heads/main:refs/heads/main\t0a1b2c3..4d5e6f7
 *   Done
 *
 * A tab-separated `<flag><from>:<to>\t<summary>` per ref. `--porcelain` exists
 * so this does not have to parse the human output, which is prose that has
 * changed shape across git versions and is localised.
 *
 * `+` in the flag column is a forced update — worth reporting, because a client
 * that showed a force-push the same as a fast-forward would be hiding the one
 * that can lose somebody's commits.
 */
export function parsePorcelainPush(stdout: string): { remoteRef?: string; forced: boolean } {
  for (const raw of stdout.split('\n')) {
    if (!raw || raw.startsWith('To ') || raw.startsWith('Done')) continue;
    const parts = raw.split('\t');
    if (parts.length < 2) continue;
    const refs = parts[1] ?? '';
    const to = refs.split(':')[1];
    if (!to) continue;
    return { remoteRef: to, forced: (parts[0] ?? '').includes('+') };
  }
  return { forced: false };
}

/** git's first line that is not progress noise. */
function firstUsefulLine(text: string): string {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^remote:\s*/, '').trim();
    if (!line) continue;
    if (line.startsWith('Enumerating') || line.startsWith('Counting') ||
        line.startsWith('Compressing') || line.startsWith('Writing') ||
        line.startsWith('Total ') || line.startsWith('To ')) {
      continue;
    }
    return line.slice(0, 400);
  }
  return '';
}
