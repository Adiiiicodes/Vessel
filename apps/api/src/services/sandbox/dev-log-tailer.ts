// Dev-server log tailer — the Logs tab's actual data source.
//
// ROOT CAUSE this replaces: ContainerService.streamLogs() follows the sandbox
// container's PID-1 stdout/stderr (tini → entrypoint.sh → Anton/Dax/IC). The
// generated app's dev server is launched separately (dev-server.sh, nohup'd
// AFTER codegen) and its output is redirected straight to a log FILE — it
// never reaches the container's own stdout/stderr. So the Logs tab, wired to
// the raw docker-stdout feed, was permanently empty for the one thing users
// actually want to watch.
//
// This module tails the log FILES instead, inside the project's running
// container, via `docker exec tail -F` (one exec per file so each line can be
// tagged with its source at the source):
//
//   web     <workDir>/.dev.log              — Next/Vite/static dev server
//   backend <workDir>/server/.backend.log   — companion Node backend
//   app     /app/mobile-app/.expo-web.log   — Expo web (dual projects only)
//
// `workDir` is `/app` for a single-engine project and `/app/website` for a
// dual web+mobile project (see pipeline.service.ts DUAL_LAYOUT_SUBDIRS /
// detectResumeLayout). Rather than importing that (private, and
// pipeline.service.ts is out of scope for this change), the candidate paths
// below are probed directly with `test -f` — "discover, don't assume": a
// plain website has no backend or mobile file, ever, and a fresh container
// may not have booted its dev server(s) yet when a client connects.
//
// `tail -F` (GNU coreutils — the sandbox-base image is node:20-slim/Debian)
// is exactly the right primitive for the two failure modes called out for
// this feature: it retries when the file doesn't exist yet (or is removed),
// and it re-opens by name on truncate/replace (a dev-server heal restart
// truncates its log with `>` before relaunching) — all without us having to
// poll or diff file state ourselves.

import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import { resolveSandboxContainer } from './container-launcher.js';

export type DevLogSource = 'web' | 'backend' | 'app';
export type DevLogLineType = 'log' | 'ready' | 'error';

export interface TaggedLogLine {
  type: DevLogLineType;
  /** Absent for infra-level messages not tied to a specific dev-server lane (e.g. "container not found"). */
  source?: DevLogSource;
  message: string;
  timestamp: number;
}

export type DevLogEvent =
  | { kind: 'line'; line: TaggedLogLine }
  | { kind: 'sources'; sources: DevLogSource[] };

interface LogCandidate {
  source: DevLogSource;
  path: string;
}

// Both layouts probed unconditionally — single (`/app`) and dual
// (`/app/website` + `/app/mobile-app`). At most one web/backend candidate
// will ever exist for a given project (the layouts are mutually exclusive),
// but nothing breaks if both happened to be present — they'd just both tail
// under the same 'web'/'backend' source tag.
const CANDIDATES: readonly LogCandidate[] = [
  { source: 'web', path: '/app/.dev.log' },
  { source: 'web', path: '/app/website/.dev.log' },
  { source: 'backend', path: '/app/server/.backend.log' },
  { source: 'backend', path: '/app/website/server/.backend.log' },
  { source: 'app', path: '/app/mobile-app/.expo-web.log' },
];

// Bounded tail on connect — enough recent context without replaying a
// megabyte scrollback for a long-running dev server.
const HISTORY_LINES = 300;
// A single emitted line is capped so one absurd write (e.g. a minified
// bundle dumped to stdout) can't blow up the WS frame or the FE's DOM.
const MAX_LINE_CHARS = 4000;
// Accumulated bytes-without-a-newline cap per tailed file. Caps memory in
// THIS process against a runaway/binary writer that never emits '\n'.
const MAX_PENDING_CHARS = 16 * 1024;
// Re-probe cadence for lanes that don't exist yet (dev server still booting,
// or a plain website that will never have a backend/mobile lane). Exported
// (read-only constant) so tests can drive fake timers by the real value
// instead of duplicating a magic number.
export const DISCOVERY_POLL_MS = 4000;
// ~10 minutes of polling for a lane that never shows up — well past every
// readiness timeout in pipeline.service.ts (120s/180s) — then give up quietly
// rather than exec-polling a dead-forever container.
const DISCOVERY_MAX_ATTEMPTS = 150;
// Ring-buffer cap on the merge queue: a slow consumer (WS backpressure) must
// not let a chatty source grow this process's memory without bound.
const MAX_QUEUE_SIZE = 5000;

const ERROR_RE = /error|exception|fatal|failed to compile|unhandledrejection|traceback \(most recent call last\)/i;
const READY_RE = /ready in |compiled successfully|listening on|started server|local:\s*https?:\/\//i;

/** Exported for direct unit testing; also used internally by tailOneFile. */
export function classify(message: string): DevLogLineType {
  if (ERROR_RE.test(message)) return 'error';
  if (READY_RE.test(message)) return 'ready';
  return 'log';
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Minimal push/pull async queue — merges N per-file tail streams into one ordered feed. */
class AsyncQueue<T> {
  private readonly buffer: T[] = [];
  private resolvers: Array<(v: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const resolve = this.resolvers.shift();
    if (resolve) {
      resolve({ value: item, done: false });
      return;
    }
    this.buffer.push(item);
    if (this.buffer.length > MAX_QUEUE_SIZE) {
      this.buffer.splice(0, this.buffer.length - MAX_QUEUE_SIZE);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.resolvers.length) {
      this.resolvers.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  private next(): Promise<IteratorResult<T>> {
    if (this.buffer.length) return Promise.resolve({ value: this.buffer.shift() as T, done: false });
    if (this.closed) return Promise.resolve({ value: undefined as unknown as T, done: true });
    return new Promise((resolve) => this.resolvers.push(resolve));
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.next() };
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function demux(container: Dockerode.Container): {
  demuxStream: (s: NodeJS.ReadableStream, out: NodeJS.WritableStream, err: NodeJS.WritableStream) => void;
} {
  // dockerode's Container.modem is typed `any` — see container.service.ts for
  // the same cast pattern used against the real runtime API.
  return container.modem as {
    demuxStream: (s: NodeJS.ReadableStream, out: NodeJS.WritableStream, err: NodeJS.WritableStream) => void;
  };
}

/** One-shot exec that captures stdout as a string (used for existence probes). */
async function execCapture(container: Dockerode.Container, cmd: string[]): Promise<string> {
  const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: false });
  const stream = await exec.start({ hijack: false, stdin: false });
  const chunks: Buffer[] = [];
  const sink = {
    write: (c: Buffer) => {
      chunks.push(c);
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  const drain = { write: () => true } as unknown as NodeJS.WritableStream;
  demux(container).demuxStream(stream, sink, drain);
  await new Promise<void>((resolve) => {
    stream.on('end', resolve);
    stream.on('close', resolve);
    stream.on('error', () => resolve());
  });
  return Buffer.concat(chunks).toString('utf8');
}

async function probeExisting(
  container: Dockerode.Container,
  candidates: readonly LogCandidate[],
): Promise<Set<string>> {
  const found = new Set<string>();
  if (!candidates.length) return found;
  const script = `${candidates.map((c) => `[ -f "${c.path}" ] && echo "FOUND:${c.path}"`).join('; ')}; true`;
  const out = await execCapture(container, ['sh', '-c', script]);
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (t.startsWith('FOUND:')) found.add(t.slice('FOUND:'.length));
  }
  return found;
}

function killPatternFor(path: string): string {
  return `tail -F -n ${HISTORY_LINES} ${path}`;
}

/** Best-effort: stop the container-side `tail -F` processes so repeated connect/disconnect cycles don't accumulate orphaned tails. */
async function killTails(container: Dockerode.Container, patterns: string[]): Promise<void> {
  if (!patterns.length) return;
  try {
    const script = `${patterns.map((p) => `pkill -f '${p}' 2>/dev/null`).join('; ')}; true`;
    const exec = await container.exec({ Cmd: ['sh', '-c', script], AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({ hijack: true, stdin: false });
    await new Promise<void>((resolve) => {
      stream.on('end', resolve);
      stream.on('close', resolve);
      stream.on('error', () => resolve());
    });
  } catch {
    // Best-effort cleanup — a leaked sleeping poll process is cheap and the
    // container is recycled on TTL/stop regardless.
  }
}

/** Tails a single file via `docker exec tail -F`, pushing tagged lines onto the shared queue until `signal` aborts or the exec stream ends. */
async function tailOneFile(
  container: Dockerode.Container,
  candidate: LogCandidate,
  queue: AsyncQueue<DevLogEvent>,
  signal: AbortSignal,
  log?: FastifyBaseLogger,
): Promise<void> {
  if (signal.aborted) return;

  let exec: Dockerode.Exec;
  try {
    exec = await container.exec({
      // -F = --follow=name --retry: survives the file not existing yet AND a
      // dev-server-restart truncate/recreate without us re-execing.
      Cmd: ['tail', '-F', '-n', String(HISTORY_LINES), candidate.path],
      AttachStdout: true,
      AttachStderr: false,
    });
  } catch (err) {
    log?.warn({ err, path: candidate.path }, 'dev_log_tail_exec_create_failed');
    return;
  }
  if (signal.aborted) return;

  let stream: NodeJS.ReadableStream & { destroy?: () => void };
  try {
    stream = (await exec.start({ hijack: true, stdin: false })) as unknown as NodeJS.ReadableStream & {
      destroy?: () => void;
    };
  } catch (err) {
    log?.warn({ err, path: candidate.path }, 'dev_log_tail_exec_start_failed');
    return;
  }

  const onAbort = (): void => {
    try {
      stream.destroy?.();
    } catch {
      // best-effort
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });

  let pending = '';
  const flushLine = (raw: string): void => {
    const trimmed = raw.replace(/\r$/, '');
    if (!trimmed) return;
    const message =
      trimmed.length > MAX_LINE_CHARS ? `${trimmed.slice(0, MAX_LINE_CHARS)}…[truncated]` : trimmed;
    queue.push({
      kind: 'line',
      line: { type: classify(message), source: candidate.source, message, timestamp: Date.now() },
    });
  };

  const sink = {
    write: (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      if (pending.length > MAX_PENDING_CHARS) {
        // No newline for an unreasonable stretch — flush what we have as one
        // marked line and reset, so a runaway/binary write can't grow this
        // buffer without bound. Keep the preview well under MAX_LINE_CHARS so
        // flushLine's own truncation (below) never fires here and clips the
        // "buffer reset" marker off the end.
        flushLine(`${pending.slice(0, 300)}…[line too long — buffer reset after ${pending.length} chars without a newline]`);
        pending = '';
      }
      let idx = pending.indexOf('\n');
      while (idx !== -1) {
        flushLine(pending.slice(0, idx));
        pending = pending.slice(idx + 1);
        idx = pending.indexOf('\n');
      }
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  const drain = { write: () => true } as unknown as NodeJS.WritableStream;
  demux(container).demuxStream(stream, sink, drain);

  await new Promise<void>((resolve) => {
    stream.on('end', resolve);
    stream.on('close', resolve);
    stream.on('error', (err: Error) => {
      log?.warn({ err, path: candidate.path }, 'dev_log_tail_stream_error');
      resolve();
    });
  });
  signal.removeEventListener('abort', onAbort);
}

/** Re-probes candidates that weren't found yet, starting a tail (and announcing the new source) the moment one appears. */
async function pollForNewSources(
  container: Dockerode.Container,
  initiallyMissing: LogCandidate[],
  discoveredSources: Set<DevLogSource>,
  queue: AsyncQueue<DevLogEvent>,
  startTailing: (c: LogCandidate) => void,
  signal: AbortSignal,
  log?: FastifyBaseLogger,
): Promise<void> {
  let remaining = initiallyMissing.filter((c) => !discoveredSources.has(c.source));
  let attempts = 0;
  while (remaining.length && attempts < DISCOVERY_MAX_ATTEMPTS && !signal.aborted) {
    await sleep(DISCOVERY_POLL_MS, signal);
    if (signal.aborted) return;
    attempts++;

    let found: Set<string>;
    try {
      found = await probeExisting(container, remaining);
    } catch (err) {
      log?.warn({ err }, 'dev_log_discovery_probe_failed');
      continue;
    }
    if (!found.size) continue;

    let changed = false;
    const stillMissing: LogCandidate[] = [];
    for (const c of remaining) {
      if (found.has(c.path)) {
        if (!discoveredSources.has(c.source)) {
          discoveredSources.add(c.source);
          changed = true;
        }
        startTailing(c);
      } else {
        stillMissing.push(c);
      }
    }
    remaining = stillMissing.filter((c) => !discoveredSources.has(c.source));
    if (changed) {
      queue.push({ kind: 'sources', sources: [...discoveredSources] });
    }
  }
}

/**
 * Tail every discoverable dev-server log file for a project's container and
 * yield tagged, merged events: a `sources` announcement whenever the set of
 * available lanes grows, and `line` for every log line (bounded history
 * first, then live). Runs until `signal` aborts (caller wires this to the WS
 * close/error handlers) — the generator otherwise never completes on its own,
 * matching the old streamLogs() contract it replaces.
 */
export async function* tailDevLogs(
  docker: Dockerode,
  containerId: string,
  signal: AbortSignal,
  log?: FastifyBaseLogger,
): AsyncGenerator<DevLogEvent> {
  let container: Dockerode.Container;
  try {
    container = await resolveSandboxContainer(docker, containerId);
  } catch (err) {
    yield {
      kind: 'line',
      line: { type: 'error', message: `Container not found: ${errMsg(err)}`, timestamp: Date.now() },
    };
    return;
  }
  if (signal.aborted) return;

  const queue = new AsyncQueue<DevLogEvent>();
  const discoveredSources = new Set<DevLogSource>();
  const activeKillPatterns: string[] = [];
  const tailTasks: Promise<void>[] = [];

  const startTailing = (candidate: LogCandidate): void => {
    activeKillPatterns.push(killPatternFor(candidate.path));
    tailTasks.push(
      tailOneFile(container, candidate, queue, signal, log).catch((err: unknown) => {
        log?.warn({ err, path: candidate.path }, 'dev_log_tail_failed');
      }),
    );
  };

  let initialFound: Set<string>;
  try {
    initialFound = await probeExisting(container, CANDIDATES);
  } catch (err) {
    log?.warn({ err, containerId }, 'dev_log_initial_probe_failed');
    initialFound = new Set();
  }

  const missing: LogCandidate[] = [];
  for (const c of CANDIDATES) {
    if (initialFound.has(c.path)) {
      discoveredSources.add(c.source);
      startTailing(c);
    } else {
      missing.push(c);
    }
  }
  if (discoveredSources.size) {
    queue.push({ kind: 'sources', sources: [...discoveredSources] });
  }

  const pollerDone = pollForNewSources(
    container,
    missing,
    discoveredSources,
    queue,
    startTailing,
    signal,
    log,
  );

  const onAbort = (): void => queue.close();
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    for await (const event of queue) {
      yield event;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    await pollerDone.catch(() => {});
    await Promise.allSettled(tailTasks);
    await killTails(container, activeKillPatterns);
  }
}
