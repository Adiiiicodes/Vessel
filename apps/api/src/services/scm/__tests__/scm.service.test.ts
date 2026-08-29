// The push service: the order of the checks, the 409 body, the 503, and the
// helper that is deleted whatever happens. (T109.)

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Dockerode from 'dockerode';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';

interface Call {
  argv: string[];
  env?: string[];
  stdin?: string;
}

const calls: Call[] = [];
/** Scripted by the git SUBCOMMAND, so a test names only what it cares about. */
let scripted: Record<
  string,
  { stdout?: string; stderr?: string; exitCode?: number; truncated?: boolean }
> = {};

/** `rev-parse HEAD` and `rev-parse @{upstream}` are the same verb asking two
 *  different questions, so the upstream lookup gets its own key. */
function scriptKey(argv: string[]): string {
  if (argv.includes('@{upstream}')) return 'upstream';
  return subcommandOf(argv);
}

interface ExecOut {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
}

const defaultExec = async (_docker: unknown, _cid: string, opts: Call): Promise<ExecOut> => {
  calls.push(opts);
  const s = scripted[scriptKey(opts.argv)] ?? {};
  return {
    stdout: s.stdout ?? '',
    stderr: s.stderr ?? '',
    exitCode: s.exitCode ?? 0,
    // `execInWorkspace` sets this when stdout hit `maxOutputBytes`. Scriptable
    // here because the whole of T112's fix is what the push does about it.
    truncated: s.truncated ?? false,
  };
};

const execMock = vi.fn(defaultExec);

vi.mock('../container-exec.js', () => ({
  execInWorkspace: (d: unknown, c: string, o: Call) => execMock(d, c, o),
  DEFAULT_MAX_OUTPUT: 12 * 1024 * 1024,
}));

/** The git verb, past `timeout <n>` and every `-c key=value` / `-C dir`. */
function subcommandOf(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === '-c' || a === '-C') {
      i += 1;
      continue;
    }
    if (a === 'timeout' || a === 'git' || /^\d+$/.test(a)) continue;
    if (a === 'sh' || a === 'rm') return a;
    return a;
  }
  return '';
}

const { ScmService, ScmPushError, gitArgv, parsePorcelainPush, EMPTY_TREE } =
  await import('../scm.service.js');

const WORKSPACE = '33333333-3333-4333-8333-333333333333';
const USER = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'ghs_FAKEfakeFAKEfakeFAKEfakeFAKEfake0000';
const FAKE_PEM_HEADER = '-----BEGIN RSA PRIVATE KEY-----';

const configured = {
  github: { appId: '123456', privateKey: '-----BEGIN RSA PRIVATE KEY-----\nfake\n' },
} as never;
const unconfigured = { github: { appId: '', privateKey: '' } } as never;

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never;

type Service = InstanceType<typeof ScmService>;

function build(
  over: {
    config?: unknown;
    token?: () => Promise<string>;
    sourceRepo?: string | null;
    container?: { containerId: string } | null;
  } = {},
): Service {
  const db = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('source_repo')) {
        return { rows: [{ source_repo: over.sourceRepo ?? null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  } as unknown as Pool;

  return new ScmService({
    db,
    redis: {} as Redis,
    docker: {} as Dockerode,
    config: (over.config ?? configured) as never,
    log,
    github: { getTokenForUser: over.token ?? (async () => TOKEN) },
    resolveContainer: async () =>
      over.container === null ? null : (over.container ?? { containerId: 'ctr-1' }),
  });
}

/** The happy path's script: a HEAD, no upstream, a clean diff, a good push. */
function scriptCleanPush(diff = ''): void {
  scripted = {
    'rev-parse': { stdout: 'abc1234\n', exitCode: 0 },
    // No upstream: a workspace nobody has pushed yet, which is the normal case.
    upstream: { exitCode: 1 },
    diff: { stdout: diff, exitCode: diff ? 1 : 0 },
    'symbolic-ref': { stdout: 'main\n', exitCode: 0 },
    remote: { stdout: 'https://github.com/o/r.git\n', exitCode: 0 },
    push: {
      stdout: 'To https://github.com/o/r.git\n\trefs/heads/main:refs/heads/main\t0a1b2c3..4d5e6f7\nDone\n',
      exitCode: 0,
    },
  };
}

function newFileDiff(path: string, lines: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    '',
  ].join('\n');
}

beforeEach(() => {
  calls.length = 0;
  scripted = {};
  execMock.mockReset();
  execMock.mockImplementation(defaultExec);
});

// ─── the guards ──────────────────────────────────────────────────────────────

describe('before anything else', () => {
  it('refuses a workspace with no running container', async () => {
    const svc = build({ container: null });
    await expect(svc.push({ workspaceId: WORKSPACE, actingUserId: USER })).rejects.toMatchObject({
      status: 409,
      code: 'WORKSPACE_NOT_RUNNING',
    });
    expect(execMock).not.toHaveBeenCalled();
  });

  it('refuses a repository with no commits', async () => {
    scripted = { 'rev-parse': { exitCode: 128, stderr: 'fatal: Needed a single revision' } };
    await expect(build().push({ workspaceId: WORKSPACE, actingUserId: USER })).rejects.toMatchObject({
      status: 409,
      code: 'NOTHING_TO_PUSH',
    });
  });
});

// ─── the scan ────────────────────────────────────────────────────────────────

describe('the pre-push secret scan', () => {
  it('runs BEFORE any credential is minted, and blocks with file and line', async () => {
    const token = vi.fn(async () => TOKEN);
    scriptCleanPush(newFileDiff('src/keys.ts', ['const K = `', FAKE_PEM_HEADER, '`;']));

    const err = await build({ token })
      .push({ workspaceId: WORKSPACE, actingUserId: USER })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ScmPushError);
    const e = err as InstanceType<typeof ScmPushError>;
    expect(e.status).toBe(409);
    expect(e.code).toBe('SECRET_DETECTED');
    expect(e.findings).toHaveLength(1);
    expect(e.findings![0]).toMatchObject({ path: 'src/keys.ts', line: 2, rule: 'private_key' });

    // NOTHING WAS PUSHED, and no token was ever asked for.
    expect(token).not.toHaveBeenCalled();
    expect(calls.some((c) => c.argv.includes('push'))).toBe(false);
    // Nor was an askpass helper written.
    expect(calls.some((c) => c.stdin !== undefined)).toBe(false);
  });

  it('scans the upstream..HEAD range when there is an upstream', async () => {
    scriptCleanPush();
    scripted.upstream = { stdout: 'origin/main\n', exitCode: 0 };
    await build().push({ workspaceId: WORKSPACE, actingUserId: USER });

    const diff = calls.find((c) => c.argv.includes('diff'))!;
    // Exactly the commits this push adds to the remote — not the worktree, which
    // would flag a credential already on the remote and block for ever.
    expect(diff.argv).toContain('origin/main');
    expect(diff.argv).toContain('HEAD');
  });

  it('scans against git’s empty tree on a first push', async () => {
    // ONE CODE PATH FOR BOTH. `git diff <empty tree> HEAD` is the whole
    // repository rendered as additions, so there is no "first push" branch to
    // get wrong — and all of it IS about to leave the machine for the first time.
    scriptCleanPush();
    scripted.upstream = { exitCode: 1 };
    await build().push({ workspaceId: WORKSPACE, actingUserId: USER });

    const diff = calls.find((c) => c.argv.includes('diff'))!;
    expect(diff.argv).toContain(EMPTY_TREE);
  });

  // ── BOTH SIDES OF THE READ CAP (T112) ─────────────────────────────────────
  //
  // `execInWorkspace` stops accumulating stdout at 12 MiB and says so. T109
  // logged that and pushed anyway — "a deliberate choice against blocking a
  // legitimate large push", and a hole it named itself: a scan that read a
  // PREFIX of a change-set has not scanned it.

  it('refuses a diff it could only read part of', async () => {
    const token = vi.fn(async () => TOKEN);
    scriptCleanPush(newFileDiff('data/rows.csv', ['id,name', '1,ada']));
    scripted.diff = { ...scripted.diff, truncated: true };

    const err = await build({ token })
      .push({ workspaceId: WORKSPACE, actingUserId: USER })
      .catch((e: unknown) => e);

    const e = err as InstanceType<typeof ScmPushError>;
    expect(e.status).toBe(409);
    expect(e.code).toBe('SECRET_SCAN_TOO_LARGE');
    // The two things that actually clear it, in the message.
    expect(e.message).toMatch(/smaller commits/i);
    expect(e.message).toMatch(/generated files/i);
    expect(e.message).toMatch(/12 MiB/);

    // NOTHING WAS PUSHED, and no credential was minted — the same guarantee
    // SECRET_DETECTED carries, for the same reason.
    expect(token).not.toHaveBeenCalled();
    expect(calls.some((c) => c.argv.includes('push'))).toBe(false);
    expect(calls.some((c) => c.stdin !== undefined)).toBe(false);
  });

  it('pushes the same change-set when the diff was read in full', async () => {
    // THE OTHER SIDE OF THE CAP, byte for byte the same diff. The only
    // difference is the flag, which is the claim: it is the read that decides,
    // not anything about the content.
    scriptCleanPush(newFileDiff('data/rows.csv', ['id,name', '1,ada']));
    scripted.diff = { ...scripted.diff, truncated: false };

    const res = await build().push({ workspaceId: WORKSPACE, actingUserId: USER });

    expect(res).toMatchObject({ branch: 'main', sha: 'abc1234' });
    expect(calls.some((c) => c.argv.includes('push'))).toBe(true);
  });

  it('carries the findings it DID see, and still refuses on the cap', async () => {
    // The gap outranks the findings — a prefix is not a verdict — but the lines
    // it did read come with it, so a fix is one pass rather than two round
    // trips through a 12 MiB diff.
    scriptCleanPush(newFileDiff('src/keys.ts', ['const K = `', FAKE_PEM_HEADER, '`;']));
    scripted.diff = { ...scripted.diff, truncated: true };

    const err = await build()
      .push({ workspaceId: WORKSPACE, actingUserId: USER })
      .catch((e: unknown) => e);

    const e = err as InstanceType<typeof ScmPushError>;
    expect(e.code).toBe('SECRET_SCAN_TOO_LARGE');
    expect(e.findings).toHaveLength(1);
    expect(e.findings![0]).toMatchObject({ path: 'src/keys.ts', rule: 'private_key' });
  });

  it('fails CLOSED when the diff itself could not be produced', async () => {
    scripted = {
      'rev-parse': { stdout: 'abc1234\n', exitCode: 0 },
      diff: { exitCode: 128, stderr: 'fatal: bad object' },
    };
    await expect(build().push({ workspaceId: WORKSPACE, actingUserId: USER })).rejects.toMatchObject({
      status: 409,
      code: 'SECRET_SCAN_UNAVAILABLE',
    });
  });
});

// ─── the deployment's answer ─────────────────────────────────────────────────

describe('with no GitHub App', () => {
  it('answers 503 GITHUB_NOT_CONFIGURED — AFTER the scan has run and passed', async () => {
    scriptCleanPush();
    const svc = build({ config: unconfigured });

    const err = await svc.push({ workspaceId: WORKSPACE, actingUserId: USER }).catch((e: unknown) => e);
    const e = err as InstanceType<typeof ScmPushError>;
    expect(e.status).toBe(503);
    expect(e.code).toBe('GITHUB_NOT_CONFIGURED');
    // The message says the scan passed, so nobody reads this as their fault.
    expect(e.message).toMatch(/secret scan ran and passed/i);

    // THE SCAN STILL RAN. If it sat after this check, the one thing that must
    // work on this deployment would be the one thing never exercised.
    expect(calls.some((c) => c.argv.includes('diff'))).toBe(true);
    expect(calls.some((c) => c.argv.includes('push'))).toBe(false);
  });

  it('still blocks a secret, because the scan comes first', async () => {
    scriptCleanPush(newFileDiff('.env', ['AUTH_SECRET=r8Kq2ZpLm4Xn7Vb1Ty6Wd3Fh9Jc5Gs0']));
    await expect(
      build({ config: unconfigured }).push({ workspaceId: WORKSPACE, actingUserId: USER }),
    ).rejects.toMatchObject({ code: 'SECRET_DETECTED' });
  });

  it('reports the deployment’s ability without attempting a push', () => {
    expect(build({ config: unconfigured }).isGitHubConfigured()).toBe(false);
    expect(build().isGitHubConfigured()).toBe(true);
    expect(execMock).not.toHaveBeenCalled();
  });
});

// ─── the credential ──────────────────────────────────────────────────────────

describe('the askpass helper', () => {
  it('is written 0700 over stdin, used through GIT_ASKPASS, and deleted on SUCCESS', async () => {
    scriptCleanPush();
    const res = await build().push({ workspaceId: WORKSPACE, actingUserId: USER });

    expect(res).toMatchObject({
      remote: 'origin',
      branch: 'main',
      remoteRef: 'refs/heads/main',
      sha: 'abc1234',
    });

    const write = calls.find((c) => c.stdin !== undefined)!;
    expect(write.argv.join(' ')).toContain('umask 077');
    expect(write.stdin).toContain(TOKEN);
    for (const arg of write.argv) expect(arg).not.toContain(TOKEN);

    const push = calls.find((c) => c.argv.includes('push'))!;
    // THE TOKEN IS IN NEITHER THE ARGV NOR THE ENV.
    for (const arg of push.argv) expect(arg).not.toContain(TOKEN);
    for (const entry of push.env ?? []) expect(entry).not.toContain(TOKEN);
    expect(push.env).toEqual(
      expect.arrayContaining([expect.stringMatching(/^GIT_ASKPASS=\/tmp\/vessel-askpass-/), 'GIT_TERMINAL_PROMPT=0']),
    );
    // No credentialed URL anywhere in the command.
    expect(push.argv.join(' ')).not.toMatch(/https:\/\/[^\s]*:[^\s]*@/);

    const rm = calls.filter((c) => c.argv[0] === 'rm');
    expect(rm).toHaveLength(1);
    const helperPath = (push.env ?? []).find((e) => e.startsWith('GIT_ASKPASS='))!.split('=')[1];
    expect(rm[0]!.argv).toContain(helperPath);
  });

  it('is deleted on FAILURE too', async () => {
    scriptCleanPush();
    scripted.push = { exitCode: 1, stderr: 'remote: Permission to o/r.git denied to app.\n' };

    await expect(build().push({ workspaceId: WORKSPACE, actingUserId: USER })).rejects.toMatchObject({
      code: 'PUSH_REJECTED',
      // git's own sentence, which is the one the person pushing can act on.
      message: expect.stringContaining('Permission to o/r.git denied') as unknown as string,
    });

    // A helper left behind is a live GitHub token sitting in a filesystem.
    expect(calls.filter((c) => c.argv[0] === 'rm')).toHaveLength(1);
  });

  it('is deleted when the push THROWS rather than exiting non-zero', async () => {
    scriptCleanPush();
    let wrote = false;
    execMock.mockImplementation(async (_d: unknown, _c: string, o: Call) => {
      calls.push(o);
      if (o.stdin !== undefined) {
        wrote = true;
        return { stdout: '', stderr: '', exitCode: 0, truncated: false };
      }
      if (o.argv.includes('push')) throw new Error('the docker daemon went away');
      const s = scripted[scriptKey(o.argv)] ?? {};
      return { stdout: s.stdout ?? '', stderr: s.stderr ?? '', exitCode: s.exitCode ?? 0, truncated: false };
    });

    await expect(build().push({ workspaceId: WORKSPACE, actingUserId: USER })).rejects.toThrow(/daemon/);
    expect(wrote).toBe(true);
    expect(calls.filter((c) => c.argv[0] === 'rm')).toHaveLength(1);
  });

  it('answers 422 when the user has not installed the App', async () => {
    scriptCleanPush();
    const { GitHubNotConnectedError } = await import('../../github/utils/github-errors.js');
    const svc = build({
      token: async () => {
        throw new GitHubNotConnectedError();
      },
    });
    await expect(svc.push({ workspaceId: WORKSPACE, actingUserId: USER })).rejects.toMatchObject({
      status: 422,
      code: 'GITHUB_NOT_CONNECTED',
    });
    // No helper was written for a token that never arrived.
    expect(calls.some((c) => c.stdin !== undefined)).toBe(false);
  });
});

// ─── where to push ───────────────────────────────────────────────────────────

describe('the target', () => {
  it('falls back to the workspace’s source repository when there is no remote', async () => {
    scriptCleanPush();
    scripted.remote = { exitCode: 2, stderr: "error: No such remote 'origin'" };

    const res = await build({ sourceRepo: 'shadcn-ui/next-template' }).push({
      workspaceId: WORKSPACE,
      actingUserId: USER,
    });
    expect(res.remote).toBe('https://github.com/shadcn-ui/next-template.git');

    // Nothing was written into .git/config: a `git remote add` would persist a
    // remote the user did not ask for, in a repository that is theirs.
    expect(calls.some((c) => c.argv.includes('remote') && c.argv.includes('add'))).toBe(false);
  });

  it('refuses when there is neither a remote nor a source repository', async () => {
    scriptCleanPush();
    scripted.remote = { exitCode: 2 };
    await expect(
      build({ sourceRepo: null }).push({ workspaceId: WORKSPACE, actingUserId: USER }),
    ).rejects.toMatchObject({ status: 409, code: 'NO_REMOTE' });
  });

  it('refuses a branch name git would read as an option', async () => {
    scriptCleanPush();
    await expect(
      build().push({ workspaceId: WORKSPACE, actingUserId: USER, branch: '--force' }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_BRANCH' });
  });

  it('refuses a detached HEAD rather than guessing a branch', async () => {
    scriptCleanPush();
    scripted['symbolic-ref'] = { exitCode: 1 };
    await expect(build().push({ workspaceId: WORKSPACE, actingUserId: USER })).rejects.toMatchObject({
      status: 409,
      code: 'DETACHED_HEAD',
    });
  });
});

// ─── the git prefix and the porcelain reader ─────────────────────────────────

describe('gitArgv', () => {
  it('carries the guards and disables every credential store', () => {
    const argv = gitArgv(['push']);
    expect(argv).toEqual(expect.arrayContaining(['-c', 'safe.directory=/app', '-C', '/app']));
    // A helper configured in the USER's own repository would otherwise be
    // consulted before — and could cache — this push's token.
    expect(argv.join(' ')).toContain('credential.helper=');
    expect(argv).not.toContain('sh');
  });
});

describe('parsePorcelainPush', () => {
  it('reads the ref that moved', () => {
    const out = [
      'To https://github.com/o/r.git',
      '\trefs/heads/main:refs/heads/main\t0a1b2c3..4d5e6f7',
      'Done',
    ].join('\n');
    expect(parsePorcelainPush(out)).toEqual({ remoteRef: 'refs/heads/main', forced: false });
  });

  it('reports a forced update, which can lose somebody’s commits', () => {
    const out = '+\trefs/heads/main:refs/heads/main\t0a1b2c3...4d5e6f7 (forced update)\n';
    expect(parsePorcelainPush(out).forced).toBe(true);
  });

  it('survives output it does not recognise', () => {
    expect(parsePorcelainPush('')).toEqual({ forced: false });
    expect(parsePorcelainPush('To github.com\nDone\n')).toEqual({ forced: false });
  });
});
