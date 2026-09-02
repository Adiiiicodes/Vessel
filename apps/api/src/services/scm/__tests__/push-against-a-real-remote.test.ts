// The push path, run for real against a bare repository over loopback HTTP.
//
// WHY THIS FILE EXISTS. T109 built `git push` with an askpass credential helper,
// a pre-push secret scan and a `--porcelain` parser, and NO PUSH HAS EVER
// REACHED A REMOTE. Every existing test scripts `execInWorkspace` and asserts on
// the argv it was handed, and this deployment answers `503
// GITHUB_NOT_CONFIGURED` before it gets that far — so the helper had never been
// written by a real `sh`, git had never asked anything for a credential,
// `--porcelain` had never printed a line this parser read, and the scan had
// never stood between a real diff and a real remote. All of that is unknown
// until a real git speaks to a real server, and none of it needs GitHub.
//
// WHAT IS REAL HERE, and it is nearly everything:
//
//   the git client      the system `git`, run by `spawn`, through the same argv
//                       `gitArgv` builds — `safe.directory`, `credential.helper=`,
//                       `core.pager=cat`, `-C <worktree>`
//   the remote          a `git init --bare` repository served by `git
//                       http-backend` over 127.0.0.1, which REQUIRES basic auth
//                       and answers 401 until it gets it
//   the credential      git meets the 401, runs `$GIT_ASKPASS` twice (the
//                       username prompt and the password prompt) and gets its
//                       answers from the helper this code wrote
//   the helper file     written to the real filesystem by the real
//                       `sh -c 'umask 077; cat > "$1" && chmod 700 "$1"'`, with
//                       the token arriving on stdin
//   the scan            `git diff <empty-tree>..HEAD` of an actual repository
//   the parser          the porcelain the real `git push` printed
//
// THE PORCELAIN THE PARSER ACTUALLY CONSUMED, captured from these two runs —
// the first push of the branch and the fast-forward on top of it:
//
//     To http://127.0.0.1:36759/repo.git
//     *\tHEAD:refs/heads/main\t[new branch]
//     Done
//
//     To http://127.0.0.1:36759/repo.git
//      \tHEAD:refs/heads/main\te1dcc5f..3af7c2e
//     Done
//
// Worth reading against `parsePorcelainPush`'s own doc comment, which shows the
// FROM side as `refs/heads/main`. Real git prints `HEAD` there, because `HEAD`
// is what the refspec asked for. The parser splits on the colon and keeps the
// right half, so it reads `refs/heads/main` either way — and the flag column is
// `*` on a new branch and a SPACE on a fast-forward, neither of which contains
// `+`, which is how `forced` comes back false for both.
//
// WHAT IS NOT. The token is a fake string; GitHub mints nothing, and
// `deps.github` returns it. The transport is `spawn` rather than `docker exec`,
// through `ScmDeps.exec` — see the comment there for why that seam cannot be a
// bypass, and `scm-seam-is-not-a-bypass.test.ts` for the assertions.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

import { ScmService, ScmPushError, WORKTREE, type ScmDeps } from '../scm.service.js';
import type { WorkspaceExec } from '../container-exec.js';
import type { AppConfig } from '../../../config/index.js';

/** Not a credential. The remote checks for this exact string and nothing else. */
const FAKE_INSTALLATION_TOKEN = 'ghs_notARealTokenJustAFixture000000000000';
const CONTAINER = 'ctr-under-test';
const WORKSPACE = '11111111-2222-3333-4444-555555555555';
const USER = '99999999-8888-7777-6666-555555555555';

let root: string;
let worktree: string;
let bare: string;
let server: Server;
let origin: string;
/** Every basic-auth attempt the remote saw. The proof the helper was consulted. */
let authAttempts: { username: string; passwordMatched: boolean }[] = [];

// ── the remote ───────────────────────────────────────────────────────────────

/** `git http-backend` as CGI, behind a basic-auth gate. */
function gitHttpServer(projectRoot: string, password: string): Server {
  return createServer((req, res) => {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Basic ')) {
      // THE 401 IS THE POINT. Without it git never prompts, and an askpass
      // helper that is never called proves nothing.
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="vessel-test"' });
      res.end('authentication required\n');
      return;
    }
    const [username = '', ...rest] = Buffer.from(header.slice(6), 'base64')
      .toString('utf8')
      .split(':');
    const supplied = rest.join(':');
    authAttempts.push({ username, passwordMatched: supplied === password });
    if (supplied !== password) {
      res.writeHead(403);
      res.end('bad credential\n');
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const child = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env['PATH'] ?? '',
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        REQUEST_METHOD: req.method ?? 'GET',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.replace(/^\?/, ''),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_USER: username,
        REMOTE_ADDR: '127.0.0.1',
        ...(req.headers['content-encoding']
          ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) }
          : {}),
      },
    });
    req.pipe(child.stdin);

    let head = Buffer.alloc(0);
    let sent = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (sent) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const sep = head.indexOf('\r\n\r\n') >= 0 ? '\r\n\r\n' : '\n\n';
      const at = head.indexOf(sep);
      if (at < 0) return;
      const lines = head.subarray(0, at).toString('utf8').split(/\r?\n/);
      const body = head.subarray(at + sep.length);
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of lines) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10) || 200;
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      sent = true;
      if (body.length > 0) res.write(body);
    });
    child.stdout.on('end', () => {
      if (!sent) res.writeHead(200);
      res.end();
    });
  });
}

// ── the transport seam ───────────────────────────────────────────────────────

/** Every argv the service ran, in order. */
const ran: { containerId: string; argv: string[]; env: string[] | undefined }[] = [];

/**
 * `docker exec` replaced by `spawn`, and nothing else replaced.
 *
 * The one translation is the container path: `gitArgv` hard-codes `/app`,
 * because in production `/app` IS the worktree (ADR-0002). Mapping it to the
 * temporary directory is the same mapping the volume mount performs, and it is
 * the only difference between this and the real thing.
 */
const localExec =
  (dir: string): WorkspaceExec =>
  (containerId, options) => {
    const argv = options.argv.map((a) =>
      a === WORKTREE
        ? dir
        : a === `safe.directory=${WORKTREE}`
          ? `safe.directory=${dir}`
          : a,
    );
    ran.push({ containerId, argv: options.argv, env: options.env });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: dir,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    };
    for (const entry of options.env ?? []) {
      const i = entry.indexOf('=');
      if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1);
    }
    return new Promise((resolve) => {
      const child = spawn(argv[0] as string, argv.slice(1), { env, cwd: dir });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
      child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
      if (options.stdin !== undefined) {
        child.stdin.write(options.stdin);
        child.stdin.end();
      }
      child.on('close', (code) =>
        resolve({ stdout, stderr, exitCode: code ?? -1, truncated: false }),
      );
    });
  };

// ── the service ──────────────────────────────────────────────────────────────

const logLines: { level: string; obj: unknown; msg: string }[] = [];
const log = {
  info: (obj: unknown, msg?: string) => logLines.push({ level: 'info', obj, msg: msg ?? '' }),
  warn: (obj: unknown, msg?: string) => logLines.push({ level: 'warn', obj, msg: msg ?? '' }),
  error: (obj: unknown, msg?: string) => logLines.push({ level: 'error', obj, msg: msg ?? '' }),
  debug: () => {},
};

function service(): ScmService {
  const deps = {
    db: {} as ScmDeps['db'],
    redis: {} as ScmDeps['redis'],
    docker: {} as ScmDeps['docker'],
    // Non-empty appId + privateKey is all `isGitHubAppConfigured` reads. Neither
    // is used to sign anything: `github.getTokenForUser` below is the whole
    // token layer here.
    config: { github: { appId: '1', privateKey: 'not-a-key' } } as unknown as AppConfig,
    log: log as unknown as ScmDeps['log'],
    github: { getTokenForUser: async () => FAKE_INSTALLATION_TOKEN },
    resolveContainer: async () => ({ containerId: CONTAINER }),
    exec: localExec(worktree),
  } satisfies ScmDeps;
  return new ScmService(deps);
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function commit(name: string, body: string, message: string): void {
  writeFileSync(join(worktree, name), body);
  git(worktree, ['add', name]);
  git(worktree, ['commit', '-m', message]);
}

/** The askpass helpers this run created, from the argv the service issued. */
function askpassPaths(): string[] {
  const out: string[] = [];
  for (const call of ran) {
    for (const arg of call.argv) {
      if (arg.startsWith('/tmp/vessel-askpass-') && !out.includes(arg)) out.push(arg);
    }
  }
  return out;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'vessel-push-'));
  worktree = join(root, 'work');
  bare = join(root, 'remote');
  spawnSync('mkdir', ['-p', worktree, bare]);

  git(bare, ['init', '--bare', '--initial-branch=main', 'repo.git']);
  // Without this git refuses `receive-pack` over http and the push 403s.
  git(join(bare, 'repo.git'), ['config', 'http.receivepack', 'true']);

  git(worktree, ['init', '--initial-branch=main']);
  git(worktree, ['config', 'user.email', 'test@vessel.local']);
  git(worktree, ['config', 'user.name', 'Vessel Test']);

  server = gitHttpServer(bare, FAKE_INSTALLATION_TOKEN);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}/repo.git`;
  git(worktree, ['remote', 'add', 'origin', origin]);
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});

describe('a clean push, all the way to a real remote', () => {
  it('pushes, parses the porcelain, and leaves no helper behind', async () => {
    ran.length = 0;
    authAttempts = [];
    commit('index.html', '<h1>hello</h1>\n', 'first commit');
    const sha = git(worktree, ['rev-parse', 'HEAD']).trim();

    const res = await service().push({ workspaceId: WORKSPACE, actingUserId: USER });

    // ── the payload the hub turns into `vcs:pushed` ──────────────────────────
    // The broadcast itself is `apps/hub/internal/ws/vcs.go`'s; this is every
    // field of it that comes from here, and `remoteRef` + `forced` are the two
    // that exist only because the porcelain was parsed.
    expect(res).toEqual({
      workspaceId: WORKSPACE,
      remote: 'origin',
      branch: 'main',
      remoteRef: 'refs/heads/main',
      sha,
      forced: false,
      scanned: 1,
    });

    // ── the remote actually moved ────────────────────────────────────────────
    expect(git(join(bare, 'repo.git'), ['rev-parse', 'refs/heads/main']).trim()).toBe(sha);

    // ── the helper was really consulted ──────────────────────────────────────
    // Two prompts: git asks for the username, then the password. Both answers
    // came out of the helper file, and the password half matched.
    expect(authAttempts.length).toBeGreaterThan(0);
    expect(authAttempts.every((a) => a.username === 'x-access-token')).toBe(true);
    expect(authAttempts.some((a) => a.passwordMatched)).toBe(true);

    // ── and it is gone ───────────────────────────────────────────────────────
    const helpers = askpassPaths();
    expect(helpers).toHaveLength(1);
    expect(existsSync(helpers[0] as string)).toBe(false);
    // Nothing was left in the worktree either — the helper never lived there.
    expect(readdirSync(worktree).some((f) => f.startsWith('vessel-askpass'))).toBe(false);

    // ── the token was never an argument and never an env value ───────────────
    for (const call of ran) {
      for (const arg of call.argv) expect(arg).not.toContain(FAKE_INSTALLATION_TOKEN);
      for (const e of call.env ?? []) expect(e).not.toContain(FAKE_INSTALLATION_TOKEN);
    }
    expect(JSON.stringify(logLines)).not.toContain(FAKE_INSTALLATION_TOKEN);
  });

  it('a second push of a new commit is a fast-forward, not a force', async () => {
    ran.length = 0;
    commit('README.md', '# hello\n', 'second commit');
    const sha = git(worktree, ['rev-parse', 'HEAD']).trim();

    const res = await service().push({ workspaceId: WORKSPACE, actingUserId: USER });

    expect(res.forced).toBe(false);
    expect(res.remoteRef).toBe('refs/heads/main');
    expect(res.sha).toBe(sha);
    expect(git(join(bare, 'repo.git'), ['rev-parse', 'refs/heads/main']).trim()).toBe(sha);
  });
});

describe('a push carrying a credential', () => {
  it('is refused 409 SECRET_DETECTED and NOTHING reaches the remote', async () => {
    ran.length = 0;
    const before = git(join(bare, 'repo.git'), ['rev-parse', 'refs/heads/main']).trim();

    // `env_assignment`, the scanner's broadest pattern. Deliberately a shape a
    // real deployment would have: a committed `.env`.
    commit('.env', 'AWS_SECRET_ACCESS_KEY=hK3nQ8vT1pZ4rY7wB2cD5fG9jL0mN6sX8uA1eR4t\n', 'oops');

    const err = await service()
      .push({ workspaceId: WORKSPACE, actingUserId: USER })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ScmPushError);
    const e = err as ScmPushError;
    expect(e.status).toBe(409);
    expect(e.code).toBe('SECRET_DETECTED');
    expect(e.findings?.length).toBeGreaterThan(0);
    expect(e.findings?.[0]?.path).toBe('.env');

    // THE REMOTE DID NOT MOVE.
    expect(git(join(bare, 'repo.git'), ['rev-parse', 'refs/heads/main']).trim()).toBe(before);

    // AND NO CREDENTIAL WAS EVER MINTED. The scan is step 3 and the token is
    // step 6, so a blocked push never creates a helper at all — there is
    // nothing to leave behind.
    expect(askpassPaths()).toEqual([]);
    expect(ran.some((c) => c.argv.includes('push'))).toBe(false);

    // The refusal names the file and the line and quotes NEITHER the matched
    // value nor a preview of it into anything an operator's log aggregator sees.
    const blocked = logLines.filter((l) => l.msg === 'scm_push_blocked_by_secret_scan');
    expect(blocked.length).toBeGreaterThan(0);
    expect(JSON.stringify(blocked)).toContain('.env:1');
    expect(JSON.stringify(blocked)).not.toContain('hK3nQ8vT1pZ4rY7wB2cD5fG9jL0mN6sX8uA1eR4t');

    // Undo it so the suite's later assertions are about a clean tree.
    git(worktree, ['reset', '--hard', 'HEAD~1']);
  });
});

describe('the deployment answer stays truthful', () => {
  it('says pushConfigured=false and refuses 503 when there is no GitHub App', async () => {
    ran.length = 0;
    const noApp = new ScmService({
      db: {} as ScmDeps['db'],
      redis: {} as ScmDeps['redis'],
      docker: {} as ScmDeps['docker'],
      config: { github: { appId: '', privateKey: '' } } as unknown as AppConfig,
      log: log as unknown as ScmDeps['log'],
      github: { getTokenForUser: async () => FAKE_INSTALLATION_TOKEN },
      resolveContainer: async () => ({ containerId: CONTAINER }),
      exec: localExec(worktree),
    });

    expect(noApp.isGitHubConfigured()).toBe(false);

    const err = await noApp
      .push({ workspaceId: WORKSPACE, actingUserId: USER })
      .then(() => null)
      .catch((e: unknown) => e as ScmPushError);

    expect((err as ScmPushError).status).toBe(503);
    expect((err as ScmPushError).code).toBe('GITHUB_NOT_CONFIGURED');
    // The scan ran anyway — that ordering is the reason this path is testable
    // on a deployment that cannot push, and the message says so.
    expect((err as ScmPushError).message).toContain('secret scan ran and passed');
    expect(ran.some((c) => c.argv.includes('diff'))).toBe(true);
    expect(ran.some((c) => c.argv.includes('push'))).toBe(false);
  });
});
