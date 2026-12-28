import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { PassThrough } from 'node:stream';
import { EXEC_SCRUBBED_ENV_NAMES, scrubbedArgv, shellCmd } from './exec-env.js';
import { makeExec, type ExecDeps } from '../run/exec.js';
import { AGENT_SERVE_ARGV_MARKER, ContainerService } from './container.service.js';

const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;

describe('exec scrub', () => {
  it('keeps the sh -c shape with the unset prefix in front of the command', () => {
    const cmd = shellCmd('echo hi');
    expect(cmd.slice(0, 2)).toEqual(['sh', '-c']);
    expect(cmd[2]).toMatch(/^unset .*OPENROUTER_API_KEY.* 2>\/dev\/null; echo hi$/);
  });

  it.skipIf(!hasSh)('a command run through it sees none of the secrets and keeps everything else', () => {
    const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', KEEP_ME: 'kept' };
    for (const name of EXEC_SCRUBBED_ENV_NAMES) env[name] = 'planted-secret';
    const [sh, flag, script] = shellCmd('env');
    const out = spawnSync(sh!, [flag!, script!], { env, encoding: 'utf8' }).stdout;
    expect(out).toContain('KEEP_ME=kept');
    expect(out).not.toContain('planted-secret');
  });

  // The seam every pipeline exec goes through (dev servers, installs, gates):
  // scrubbing here is what keeps a user's `npm run dev` from inheriting the key.
  it('makeExec — the shared exec seam — runs its command scrubbed', async () => {
    const stream = { on: (ev: string, cb: () => void) => { if (ev === 'end') cb(); } };
    const exec = vi.fn().mockResolvedValue({ start: vi.fn().mockResolvedValue(stream) });
    const container = { exec, modem: { demuxStream: vi.fn() } };
    const docker = {
      listContainers: vi.fn().mockResolvedValue([]),
      getContainer: vi.fn().mockReturnValue(container),
    };
    const deps = { container: { getDockerRef: () => docker } } as unknown as ExecDeps;

    await makeExec(deps, 'c1', 'vessel')('npm run dev');

    expect(exec).toHaveBeenCalledWith(expect.objectContaining({ Cmd: shellCmd('npm run dev'), User: 'vessel' }));
  });

  it.skipIf(!hasSh)('the argv form (`env -u`) scrubs the same names, keeps an exec-supplied variable and runs the command unshelled', () => {
    const env: Record<string, string> = { PATH: process.env['PATH'] ?? '', GIT_ASKPASS: '/tmp/askpass' };
    for (const name of EXEC_SCRUBBED_ENV_NAMES) env[name] = 'planted-secret';
    const [bin, ...args] = scrubbedArgv(['env']);
    const out = spawnSync(bin!, args, { env, encoding: 'utf8' }).stdout;
    expect(out).toContain('GIT_ASKPASS=/tmp/askpass');
    expect(out).not.toContain('planted-secret');
    // argv stays argv: a branch name with shell metacharacters is one argument, never a command.
    expect(scrubbedArgv(['git', 'checkout', 'x; rm -rf /']).slice(-3)).toEqual(['git', 'checkout', 'x; rm -rf /']);
  });
});

// container.service.ts's own exec helpers run the user's dev script, clone an
// imported repo and boot its dev server. They were the execs the first scrub
// missed: each handed tenant code the provider key and the agent password.
describe('ContainerService execs', () => {
  interface ExecSpec { Cmd: string[]; User?: string }
  function makeService(): { svc: ContainerService; exec: Mock<[ExecSpec], Promise<unknown>>; cmds: () => string[][] } {
    const exec = vi.fn<[ExecSpec], Promise<unknown>>().mockImplementation(async () => ({
      start: async () => {
        const s = new PassThrough();
        s.end();
        return s;
      },
      inspect: async () => ({ ExitCode: 0 }),
    }));
    const container = { exec, modem: { demuxStream: (src: PassThrough) => src.resume() } };
    const docker = { listContainers: async () => [], getContainer: () => container } as never;
    const config = { docker: { containerTtlMinutes: 30, publishHostPorts: false, sandboxNetworkName: 'n' }, agent: { opencodePort: 4096 } } as never;
    const svc = new ContainerService(docker, {} as never, config, undefined, undefined);
    const cmds = (): string[][] => exec.mock.calls.map((c) => c[0].Cmd);
    return { svc, exec, cmds };
  }
  type Privates = {
    execInContainer(c: string, cmd: string): Promise<void>;
    execAsUser(c: string, u: string, cmd: string): Promise<void>;
  };

  it('execCapture, execCaptureAsUser, execInContainer, execAsUser and execDetached all run scrubbed', async () => {
    const { svc, exec, cmds } = makeService();
    const priv = svc as unknown as Privates;
    await svc.execCapture('c1', 'npm run dev');
    await svc.execCaptureAsUser('c1', 'vessel', 'git clone repo /app');
    await priv.execInContainer('c1', 'npm run dev');
    await priv.execAsUser('c1', 'vessel', 'rm -rf /app/x');
    await svc.execDetached('c1', 'npm run dev');
    expect(cmds()).toEqual([
      shellCmd('npm run dev'),
      shellCmd('git clone repo /app'),
      shellCmd('npm run dev'),
      shellCmd('rm -rf /app/x'),
      shellCmd('npm run dev'),
    ]);
    expect(exec.mock.calls[1]?.[0]).toMatchObject({ User: 'vessel' });
  });

  it('restartOpencode is the one exec left unscrubbed: it acts on the agent, which needs its key and password', async () => {
    vi.useFakeTimers();
    try {
      const { svc, cmds } = makeService();
      vi.spyOn(svc, 'getContainerEndpoints').mockResolvedValue({ host: '172.28.0.9', ports: { agent: 4096 } });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
      const done = svc.restartOpencode('c1');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await done).toBe(true);
      const [cmd] = cmds();
      expect(cmd?.slice(0, 2)).toEqual(['sh', '-c']);
      expect(cmd?.[2]).toContain(AGENT_SERVE_ARGV_MARKER);
      expect(cmd?.[2]).not.toContain('unset ');
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
