// The askpass helper's lifecycle. (T109.)
//
// THE PROPERTY UNDER TEST IS A NEGATIVE: the token is never an argument and
// never an environment value. That is not something a reader can check by
// looking at the code once, because it stays true only as long as nobody adds a
// convenience — so it is asserted against the exact calls the module makes.

import { describe, it, expect, vi, beforeEach } from 'vitest';

interface ExecOpts {
  argv: string[];
  env?: string[];
  stdin?: string;
}
interface ExecOut {
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
}

const execMock = vi.fn<[unknown, string, ExecOpts], Promise<ExecOut>>();
vi.mock('../container-exec.js', () => ({
  execInWorkspace: (d: unknown, c: string, o: ExecOpts): Promise<ExecOut> => execMock(d, c, o),
  DEFAULT_MAX_OUTPUT: 12 * 1024 * 1024,
}));

const {
  createAskpass,
  destroyAskpass,
  askpassScript,
  writeHelperArgv,
  removeHelperArgv,
  ASKPASS_USERNAME,
} = await import('../askpass.js');

const TOKEN = 'ghs_FAKEfakeFAKEfakeFAKEfakeFAKEfake0000';
// The transport is now passed in rather than built from a Docker handle, so
// the fake IS the seam. `null` stands where the old Dockerode argument was so
// the assertions below still read the options off `calls[n][2]`.
const exec = (c: string, o: ExecOpts): Promise<ExecOut> => execMock(null, c, o);

beforeEach(() => {
  execMock.mockReset();
  execMock.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0, truncated: false });
});

describe('the helper script', () => {
  it('answers the username prompt with x-access-token and everything else with the token', () => {
    const script = askpassScript(TOKEN);
    expect(script).toContain(ASKPASS_USERNAME);
    expect(script).toContain(TOKEN);
    // git passes the PROMPT as $1 and reads the answer off stdout.
    expect(script).toMatch(/case "\$1" in/);
    expect(script.startsWith('#!/bin/sh')).toBe(true);
  });

  it('is created 0700 by umask, not by a later chmod alone', () => {
    // A `chmod` after the redirect leaves a window — however short — in which a
    // GitHub token is world-readable inside the container.
    const argv = writeHelperArgv('/tmp/vessel-askpass-abc');
    expect(argv.join(' ')).toContain('umask 077');
    expect(argv.join(' ')).toContain('chmod 700');
    // The path is `$1`, not interpolated into the script text.
    expect(argv).toContain('/tmp/vessel-askpass-abc');
    expect(argv[2]).not.toContain('/tmp/vessel-askpass-abc');
  });

  it('lives in /tmp and not in the worktree being pushed', () => {
    const argv = writeHelperArgv('/tmp/vessel-askpass-abc');
    expect(argv.some((a) => a.startsWith('/app'))).toBe(false);
  });
});

describe('createAskpass', () => {
  it('sends the token on STDIN and never in argv', async () => {
    const handle = await createAskpass(exec, 'ctr-1', TOKEN);

    expect(execMock).toHaveBeenCalledTimes(1);
    const call = execMock.mock.calls[0]![2];

    expect(call.stdin).toContain(TOKEN);
    for (const arg of call.argv) {
      expect(arg).not.toContain(TOKEN);
    }
    expect(handle.path).toMatch(/^\/tmp\/vessel-askpass-[0-9a-f]{24}$/);
  });

  it('builds an env that names the helper and carries no credential', async () => {
    const handle = await createAskpass(exec, 'ctr-1', TOKEN);

    expect(handle.env).toContain(`GIT_ASKPASS=${handle.path}`);
    // Without this, a push whose helper answered nothing HANGS on a tty prompt
    // until the exec times out, instead of failing in a second.
    expect(handle.env).toContain('GIT_TERMINAL_PROMPT=0');
    for (const entry of handle.env) {
      expect(entry).not.toContain(TOKEN);
    }
  });

  it('mints a fresh nonce per push', async () => {
    // Two people pushing one workspace at the same moment would otherwise share
    // a file: the second write replaces the first's token mid-push, and the
    // first's finally deletes the second's helper out from under a live push.
    const a = await createAskpass(exec, 'ctr-1', TOKEN);
    const b = await createAskpass(exec, 'ctr-1', TOKEN);
    expect(a.path).not.toBe(b.path);
  });

  it('throws when the helper could not be written', async () => {
    execMock.mockResolvedValue({ stdout: '', stderr: 'no space left', exitCode: 1, truncated: false });
    await expect(createAskpass(exec, 'ctr-1', TOKEN)).rejects.toThrow(/askpass/i);
  });
});

describe('destroyAskpass', () => {
  it('removes the file by its path', async () => {
    const handle = { path: '/tmp/vessel-askpass-abc', env: [] };
    const res = await destroyAskpass(exec, 'ctr-1', handle);

    expect(res.removed).toBe(true);
    const call = execMock.mock.calls[0]![2];
    expect(call.argv).toEqual(removeHelperArgv('/tmp/vessel-askpass-abc'));
  });

  it('never throws, because it is called from a finally', async () => {
    // An exception here would replace the REAL error — the reason the push
    // failed — with "could not delete a temporary file".
    execMock.mockRejectedValue(new Error('the daemon went away'));
    const res = await destroyAskpass(exec, 'ctr-1', { path: '/tmp/x', env: [] });
    expect(res.removed).toBe(false);
    expect(res.error).toBeInstanceOf(Error);
  });
});
