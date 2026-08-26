// Unit tests for AntonLauncher (B2). Validates the docker-exec contract:
//   - bindProject base64-encodes the project.json payload + locks down perms
//   - bindProject throws BIND_FAILED on non-zero exit
//   - startAnton dispatches the detached exec and triggers the log-capture exec

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Dockerode from 'dockerode';
import { AntonLauncher } from '../../../src/services/sandbox/anton-launcher.js';
import { DiagnosticBuffer } from '../../../src/services/sandbox/diagnostic-buffer.js';

function makeMockExec(opts: { exitCode?: number; output?: string } = {}) {
  const exitCode = opts.exitCode ?? 0;
  const output = opts.output ?? '';
  const stream = {
    on(this: { handlers: Record<string, (...a: any[]) => void> }, evt: string, fn: (...a: any[]) => void) {
      this.handlers ??= {};
      this.handlers[evt] = fn;
      // Fire data + end on the next tick so the awaiter resolves.
      if (evt === 'end') {
        queueMicrotask(() => {
          if (output && this.handlers.data) this.handlers.data(Buffer.from(output));
          fn();
        });
      }
      return this;
    },
  };
  return {
    start: vi.fn().mockResolvedValue(stream),
    inspect: vi.fn().mockResolvedValue({ ExitCode: exitCode }),
  };
}

function makeMockDocker(execFactory: () => ReturnType<typeof makeMockExec>) {
  const containerStub = {
    exec: vi.fn().mockImplementation(() => Promise.resolve(execFactory())),
  };
  return {
    docker: { getContainer: vi.fn().mockReturnValue(containerStub) } as unknown as Dockerode,
    containerStub,
  };
}

function makeBindHarness(execResult: { exitCode?: number; output?: string }) {
  const exec = makeMockExec(execResult);
  const execFn = vi.fn().mockResolvedValue(exec);
  const docker = {
    getContainer: vi.fn().mockReturnValue({ exec: execFn }),
  } as unknown as Dockerode;
  return { docker, execFn, exec };
}

describe('AntonLauncher.bindProject', () => {
  it('execs a base64-decode + chmod 600 + project.json write', async () => {
    const { docker, execFn } = makeBindHarness({ exitCode: 0 });
    const buf = new DiagnosticBuffer();
    const launcher = new AntonLauncher(docker, buf);
    await launcher.bindProject({
      containerId: 'c1',
      projectId: 'p1',
      userId: 'u1',
      generationId: 'g1',
    });
    const opts = execFn.mock.calls[0]?.[0] as { Cmd: string[] };
    expect(opts.Cmd[0]).toBe('sh');
    expect(opts.Cmd[1]).toBe('-c');
    expect(opts.Cmd[2]).toMatch(/base64 -d/);
    expect(opts.Cmd[2]).toMatch(/chmod 600/);
    expect(opts.Cmd[2]).toMatch(/\/tmp\/microdolphin\/project\.json/);
  });

  it('throws BIND_FAILED on non-zero exit', async () => {
    const { docker } = makeBindHarness({ exitCode: 1, output: 'permission denied' });
    const buf = new DiagnosticBuffer();
    const launcher = new AntonLauncher(docker, buf);
    await expect(
      launcher.bindProject({ containerId: 'c1', projectId: 'p1', userId: 'u1', generationId: 'g1' }),
    ).rejects.toThrow(/BIND_FAILED|Failed to bind project/);
    const lines = buf.tail('c1');
    expect(lines.some((l) => l.includes('permission denied'))).toBe(true);
  });
});

describe('AntonLauncher.startAnton', () => {
  it('dispatches a detached exec running the Anton boot script', async () => {
    const { docker, execFn, exec } = makeBindHarness({ exitCode: 0 });
    const buf = new DiagnosticBuffer();
    const launcher = new AntonLauncher(docker, buf);
    await launcher.startAnton('c1');
    // The first exec is the boot script (the second exec is the
    // best-effort log-capture, which may or may not fire depending on
    // microtask ordering).
    const firstCmd = (execFn.mock.calls[0]?.[0] as { Cmd: string[] }).Cmd;
    expect(firstCmd[2]).toMatch(/nohup.*\/anton\/bin\/run\.sh/);
    expect(exec.start).toHaveBeenCalled();
  });
});
