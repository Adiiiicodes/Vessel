// `execInWorkspace` runs git in /app, where a tenant-written `.git/config`
// (an alias, a hook, core.fsmonitor) is arbitrary code. It must not inherit the
// container's secrets, and it must not be able to hang a request forever.
import { PassThrough } from 'node:stream';
import type Dockerode from 'dockerode';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { execInWorkspace } from '../container-exec.js';
import { EXEC_SCRUBBED_ENV_NAMES, scrubbedArgv } from '../../sandbox/exec-env.js';

interface ExecSpec { Cmd: string[]; Env?: string[]; User?: string; WorkingDir?: string }

function fakeDocker(stream: PassThrough, exitCode = 0): { docker: Dockerode; exec: Mock<[ExecSpec], Promise<unknown>> } {
  const exec = vi.fn<[ExecSpec], Promise<unknown>>().mockResolvedValue({
    start: vi.fn().mockResolvedValue(stream),
    inspect: vi.fn().mockResolvedValue({ ExitCode: exitCode }),
  });
  const container = {
    exec,
    modem: { demuxStream: (src: PassThrough, out: NodeJS.WritableStream) => src.on('data', (d: Buffer) => out.write(d)) },
  };
  const docker = { listContainers: async () => [], getContainer: () => container } as unknown as Dockerode;
  return { docker, exec };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('execInWorkspace', () => {
  it('unsets every secret with `env -u`, keeps argv as argv, and keeps the askpass Env', async () => {
    const stream = new PassThrough();
    const { docker, exec } = fakeDocker(stream, 1);
    const result = execInWorkspace(docker, 'c1', {
      argv: ['git', 'checkout', 'x; rm -rf /'],
      env: ['GIT_ASKPASS=/tmp/askpass'],
      cwd: '/app',
    });
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    stream.end('diff');
    expect(await result).toEqual({ stdout: 'diff', stderr: '', exitCode: 1, truncated: false });

    const opts = exec.mock.calls[0]?.[0] ?? { Cmd: [] };
    expect(opts.Cmd).toEqual(scrubbedArgv(['git', 'checkout', 'x; rm -rf /']));
    expect(opts.Cmd[0]).toBe('env');
    for (const name of EXEC_SCRUBBED_ENV_NAMES) expect(opts.Cmd).toContain(name);
    expect(opts).toMatchObject({ Env: ['GIT_ASKPASS=/tmp/askpass'], User: 'vessel', WorkingDir: '/app' });
  });

  it('gives up on a git that never finishes instead of holding the request forever', async () => {
    vi.useFakeTimers();
    const stream = new PassThrough();
    const { docker } = fakeDocker(stream);
    const result = execInWorkspace(docker, 'c1', { argv: ['git', 'push'], timeoutMs: 50 });
    const check = expect(result).rejects.toThrow('did not finish within 50ms');
    await vi.advanceTimersByTimeAsync(51);
    await check;
    expect(stream.destroyed).toBe(true);
  });

  it('still reports truncation past maxOutputBytes rather than failing', async () => {
    const stream = new PassThrough();
    const { docker, exec } = fakeDocker(stream);
    const result = execInWorkspace(docker, 'c1', { argv: ['git', 'diff'], maxOutputBytes: 3 });
    await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    stream.end('123456');
    expect(await result).toMatchObject({ stdout: '123', truncated: true });
  });
});
