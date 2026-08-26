// Logs tab data source — dev-log-tailer.ts tails the generated app's dev-
// server log FILES (not the container's own stdout/stderr, which the dev
// server never writes to). These tests fake Dockerode/Container/Exec so no
// real Docker daemon is needed; the fake `container.modem.demuxStream` mirrors
// the real dockerode contract closely enough to exercise the actual line-
// buffering / classification / cleanup logic under test.

import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import { tailDevLogs, classify, DISCOVERY_POLL_MS, type DevLogEvent } from './dev-log-tailer.js';

/**
 * Stands in for the stream dockerode's `exec.start()` returns. `sinkReady`
 * resolves the instant the (fake) `container.modem.demuxStream` wires a sink
 * onto this stream — mock code awaits it instead of guessing a microtask/
 * macrotask hop count, so behavior is identical under real or fake timers.
 */
class FakeStream extends EventEmitter {
  sink: { write: (c: Buffer) => boolean } | undefined;
  private resolveSinkReady!: () => void;
  readonly sinkReady: Promise<void> = new Promise((resolve) => {
    this.resolveSinkReady = resolve;
  });
  destroy = vi.fn(() => {
    this.emit('close');
  });
  setSink(sink: { write: (c: Buffer) => boolean }): void {
    this.sink = sink;
    this.resolveSinkReady();
  }
}

interface FakeExecCall {
  cmd: string[];
}

interface FakeExecHandle {
  start: (opts?: unknown) => Promise<FakeStream>;
}

interface FakeContainer {
  modem: {
    demuxStream: (stream: FakeStream, sink: { write: (c: Buffer) => boolean }, err?: unknown) => void;
  };
  exec: (options: { Cmd: string[] }) => Promise<FakeExecHandle>;
}

interface FakeDockerHandle {
  listContainers: () => Promise<unknown[]>;
  getContainer: () => FakeContainer;
}

interface FakeDockerFixture {
  docker: FakeDockerHandle;
  container: FakeContainer;
  tailStreams: Map<string, FakeStream>;
  killCalls: FakeExecCall[];
  execCalls: FakeExecCall[];
}

/**
 * A fake Dockerode + Container pair.
 *  - `sh -c` execs containing `[ -f ` are treated as existence probes,
 *    answered from `existingPaths` (mutable — tests can add paths mid-run to
 *    simulate a dev server booting after the client connected).
 *  - `sh -c` execs containing `pkill -f` are treated as the tail-cleanup call.
 *  - `tail -F ...` execs return a long-lived FakeStream the test writes to
 *    directly via `tailStreams.get(path).sink.write(...)`.
 */
function makeFakeDocker(existingPaths: Set<string>): FakeDockerFixture {
  const tailStreams = new Map<string, FakeStream>();
  const killCalls: FakeExecCall[] = [];
  const execCalls: FakeExecCall[] = [];

  const container = {
    modem: {
      demuxStream: (stream: FakeStream, sink: { write: (c: Buffer) => boolean }) => {
        stream.setSink(sink);
      },
    },
    exec: async (options: { Cmd: string[] }) => {
      const cmd = options.Cmd;
      execCalls.push({ cmd });

      if (cmd[0] === 'tail') {
        const path = cmd[cmd.length - 1] ?? '';
        const stream = new FakeStream();
        tailStreams.set(path, stream);
        return { start: async () => stream };
      }

      // sh -c "<script>" — either the pkill cleanup or an existence probe.
      const script = cmd[2] ?? '';
      const stream = new FakeStream();
      if (script.includes('pkill -f')) {
        killCalls.push({ cmd });
        // killTails doesn't call demuxStream (no `sinkReady` signal to hook),
        // so wait for the caller's *first* `stream.on('end', ...)` via
        // EventEmitter's own 'newListener' hook, then emit on the next
        // microtask — deterministic regardless of how many awaits the caller
        // takes to get there (no fixed hop-count / setImmediate race).
        stream.once('newListener', (event: string) => {
          if (event === 'end') {
            queueMicrotask(() => stream.emit('end'));
          }
        });
        return { start: async () => stream };
      }
      const found = [...existingPaths].filter((p) => script.includes(`"${p}"`));
      return {
        start: async () => {
          // Wait for the caller to wire demuxStream (deterministic — no hop
          // counting) before "answering" the probe.
          void stream.sinkReady.then(() => {
            if (found.length) {
              stream.sink?.write(Buffer.from(`${found.map((p) => `FOUND:${p}`).join('\n')}\n`));
            }
            stream.emit('end');
          });
          return stream;
        },
      };
    },
  };

  const docker = {
    listContainers: async () => [],
    getContainer: () => container,
  };

  return { docker, container, tailStreams, killCalls, execCalls };
}

describe('classify', () => {
  it('flags error text', () => {
    expect(classify('TypeError: cannot read property of undefined')).toBe('error');
    expect(classify('Module not found: Error: Cannot resolve')).toBe('error');
  });

  it('flags readiness text', () => {
    expect(classify('✓ Ready in 842ms')).toBe('ready');
    expect(classify('Local:  http://localhost:3000')).toBe('ready');
  });

  it('defaults to log for plain output', () => {
    expect(classify('compiling...')).toBe('log');
    expect(classify('GET /api/health 200 in 4ms')).toBe('log');
  });
});

describe('tailDevLogs', () => {
  it('discovers only the files that exist, drains history+live, tags source, bounds memory, and cleans up on abort', async () => {
    const { docker, tailStreams, killCalls } = makeFakeDocker(new Set(['/app/.dev.log']));
    const controller = new AbortController();
    const gen = tailDevLogs(docker as never, 'c1', controller.signal);

    // First event is the initial sources announcement — only 'web' exists.
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ kind: 'sources', sources: ['web'] });

    const webStream = tailStreams.get('/app/.dev.log');
    expect(webStream).toBeDefined();
    await webStream!.sinkReady;

    // A normal "ready" line.
    webStream!.sink!.write(Buffer.from('✓ Ready in 500ms\n'));
    // A single line far longer than the per-line cap — must be truncated, not
    // sent verbatim (DOM/WS-frame size bound).
    webStream!.sink!.write(Buffer.from(`${'x'.repeat(5000)}\n`));
    // A write with NO newline that blows past the pending-buffer cap — must be
    // force-flushed rather than growing this process's memory unbounded.
    webStream!.sink!.write(Buffer.from('y'.repeat(20_000)));

    const events: DevLogEvent[] = [];
    for (let i = 0; i < 3; i++) {
      const next = await gen.next();
      expect(next.done).toBe(false);
      events.push(next.value as DevLogEvent);
    }

    const lines = events
      .filter((e) => e.kind === 'line')
      .map((e) => (e as { kind: 'line'; line: { type: string; source?: string; message: string } }).line);
    expect(lines).toHaveLength(3);
    const [readyLine, truncatedLine, resetLine] = lines as [
      { type: string; source?: string; message: string },
      { type: string; source?: string; message: string },
      { type: string; source?: string; message: string },
    ];
    expect(readyLine).toMatchObject({ type: 'ready', source: 'web', message: '✓ Ready in 500ms' });
    expect(truncatedLine.type).toBe('log');
    expect(truncatedLine.source).toBe('web');
    expect(truncatedLine.message.length).toBeLessThan(4100);
    expect(truncatedLine.message.endsWith('…[truncated]')).toBe(true);
    expect(resetLine.message).toContain('buffer reset');

    // Abort — must destroy the container-side stream and best-effort pkill it,
    // without throwing, and the generator must terminate.
    controller.abort();
    const done = await gen.next();
    expect(done.done).toBe(true);

    expect(webStream!.destroy).toHaveBeenCalled();
    expect(killCalls.some((c) => c.cmd.some((a) => a.includes('/app/.dev.log')))).toBe(true);
  });

  it('never announces a source whose file never existed (plain website has no backend/app toggle)', async () => {
    const { docker } = makeFakeDocker(new Set(['/app/.dev.log']));
    const controller = new AbortController();
    const gen = tailDevLogs(docker as never, 'c1', controller.signal);

    const first = await gen.next();
    expect(first.value).toEqual({ kind: 'sources', sources: ['web'] });

    controller.abort();
    const done = await gen.next();
    expect(done.done).toBe(true);
  });

  it('discovers a lane that appears after connect (dev server still booting) via the poll loop', async () => {
    vi.useFakeTimers();
    try {
      const existingPaths = new Set(['/app/website/.dev.log']);
      const { docker, tailStreams } = makeFakeDocker(existingPaths);
      const controller = new AbortController();
      const gen = tailDevLogs(docker as never, 'c1', controller.signal);

      const first = await gen.next();
      expect(first.value).toEqual({ kind: 'sources', sources: ['web'] });

      // The mobile lane boots after the client connected.
      existingPaths.add('/app/mobile-app/.expo-web.log');

      const pending = gen.next();
      await vi.advanceTimersByTimeAsync(DISCOVERY_POLL_MS);
      const second = await pending;
      expect(second.done).toBe(false);
      const ev = second.value as DevLogEvent;
      expect(ev.kind).toBe('sources');
      expect(new Set((ev as { kind: 'sources'; sources: string[] }).sources)).toEqual(new Set(['web', 'app']));
      expect(tailStreams.has('/app/mobile-app/.expo-web.log')).toBe(true);

      controller.abort();
      const done = await gen.next();
      expect(done.done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('yields a single infra error line when the container cannot be resolved, then completes', async () => {
    const docker = {
      listContainers: async () => [],
      getContainer: () => {
        throw new Error('daemon unreachable');
      },
    };
    const controller = new AbortController();
    const gen = tailDevLogs(docker as never, 'c1', controller.signal);

    const first = await gen.next();
    expect(first.done).toBe(false);
    const event = first.value as { kind: string; line: { type: string; source?: string; message: string } };
    expect(event.kind).toBe('line');
    expect(event.line.type).toBe('error');
    expect(event.line.source).toBeUndefined();
    expect(event.line.message).toContain('Container not found');

    const done = await gen.next();
    expect(done.done).toBe(true);
  });
});
