// One `docker exec`, bounded end to end (ported from v2's bounded-exec).
//
// WHY. Every exec helper here awaited `stream.on('end')` with nothing racing it.
// A Docker daemon that stops answering, a container paused mid-exec, or a
// command that simply never exits (a `git clone` against a host that accepts the
// connection and then says nothing) held that await forever — and with it the
// resume, the clone or the request that was waiting on it, until a process
// restart. The bound has to cover the SETUP calls too (resolve / create / start):
// those are Docker API requests and hang the same way the stream does.
//
// WHAT CANCEL DOES AND DOES NOT DO. Timeout or abort destroys the attached
// stream, so this process stops holding a socket and a buffer for it. It does
// NOT kill the process inside the container — Docker has no exec-kill — so a
// caller that needs the command dead must kill it by name.
//
// Errors never carry the command: callers pass tokenised clone URLs through here.

import type Docker from 'dockerode';
import type { Readable } from 'node:stream';

export interface BoundedExecSpec {
  /** The exec's argv, already scrubbed by the caller (exec-env.ts). */
  cmd: string[];
  user?: string | undefined;
  cwd?: string | undefined;
  env?: string[] | undefined;
  /** Written to the process's stdin, which is then closed. */
  stdin?: string | undefined;
  /** Cap on captured stdout+stderr bytes (`reject`) or stdout bytes (`truncate`). */
  maxOutputBytes?: number;
  /**
   * `reject` (default): past the cap the exec fails — a source file or manifest
   * must never come back silently cut short. `truncate`: keep draining, drop
   * the excess stdout, and say so in `truncated` (a diff nobody wants in memory).
   */
  onOverflow?: 'reject' | 'truncate';
}

export interface ExecWaitOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
}

export interface BoundedExecResult {
  stdout: string;
  stderr: string;
  /** Null when Docker reports none (the exec was never observed to exit). */
  exitCode: number | null;
  truncated: boolean;
}

/** 15 minutes: longer than the slowest legitimate exec (a cold dependency install), shorter than forever. */
export const DEFAULT_EXEC_TIMEOUT_MS = 900_000;
/** 16 MiB: every capture here is a listing, a manifest, a log tail or a diff. */
export const DEFAULT_EXEC_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export async function boundedExec(
  resolve: () => Promise<Docker.Container>,
  spec: BoundedExecSpec,
  options: ExecWaitOptions = {},
): Promise<BoundedExecResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const max = spec.maxOutputBytes ?? DEFAULT_EXEC_MAX_OUTPUT_BYTES;
  const truncate = spec.onOverflow === 'truncate';
  const withStdin = spec.stdin !== undefined;
  let stream: Readable | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const stop = (): void => {
    stopped = true;
    stream?.destroy();
  };
  const guard = (): void => {
    if (stopped || options.signal?.aborted) throw new Error('Sandbox command cancelled');
  };
  try {
    return await Promise.race([
      new Promise<never>((_resolve, reject) => {
        abort = () => {
          stop();
          reject(new Error('Sandbox command cancelled'));
        };
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) {
          abort();
          return;
        }
        timer = setTimeout(() => {
          stop();
          reject(new Error(`Sandbox command did not finish within ${timeoutMs}ms`));
        }, timeoutMs);
      }),
      (async () => {
        guard();
        const container = await resolve();
        guard();
        const exec = await container.exec({
          Cmd: spec.cmd,
          AttachStdout: true,
          AttachStderr: true,
          AttachStdin: withStdin,
          ...(spec.user ? { User: spec.user } : {}),
          ...(spec.cwd ? { WorkingDir: spec.cwd } : {}),
          ...(spec.env && spec.env.length > 0 ? { Env: spec.env } : {}),
        });
        guard();
        // Hijack only for stdin: a plain attach is an HTTP response, and only a
        // hijacked socket can be written to.
        stream = (await exec.start({ hijack: withStdin, stdin: withStdin })) as Readable;
        // A late Docker response must not leak an attached stream after cancellation.
        if (stopped || options.signal?.aborted) {
          stream.destroy();
          guard();
        }
        const live = stream;
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let bytes = 0;
        let truncated = false;
        await new Promise<void>((done, reject) => {
          const sink = (chunks: Buffer[], capped: boolean): NodeJS.WritableStream =>
            ({
              write: (chunk: Buffer) => {
                if (!capped) {
                  chunks.push(chunk);
                  return true;
                }
                const room = max - bytes;
                bytes += chunk.length;
                if (chunk.length <= room) {
                  chunks.push(chunk);
                  return true;
                }
                if (!truncate) {
                  reject(new Error(`Sandbox command output exceeded the ${max} byte capture limit`));
                  stop();
                  return false;
                }
                // Still DRAINED: the exec does not finish until the stream ends.
                truncated = true;
                if (room > 0) chunks.push(chunk.subarray(0, room));
                return true;
              },
            }) as unknown as NodeJS.WritableStream;
          // dockerode types `Container.modem` as `any`; at runtime it is a Modem.
          const modem = container.modem as {
            demuxStream(s: NodeJS.ReadableStream, o: NodeJS.WritableStream, e: NodeJS.WritableStream): void;
          };
          live.once('end', () => done());
          // A container that dies mid-exec ends the stream with an error or a bare
          // close. Returning the partial output as success is how half a file gets
          // treated as the whole one.
          live.once('error', () => reject(new Error('Sandbox command stream failed')));
          live.once('close', () => reject(new Error('Sandbox command stream closed before completion')));
          // In `truncate` mode only stdout is capped, as the SCM edge always did.
          modem.demuxStream(live, sink(out, true), sink(err, !truncate));
          if (withStdin) {
            // WRITTEN AND THEN ENDED: a reader of stdin (`cat`) blocks until it closes.
            const writable = live as unknown as NodeJS.WritableStream;
            writable.write(spec.stdin as string);
            writable.end();
          }
        });
        guard();
        const info = await exec.inspect();
        return {
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          exitCode: info.ExitCode ?? null,
          truncated,
        };
      })(),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) options.signal?.removeEventListener('abort', abort);
    stop();
  }
}
