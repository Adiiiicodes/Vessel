// Terminals. The Vessel hub opens the user's shells through the agent (one process already inside the container, no
// `docker exec` per keystroke); the generation-only harness had no terminal surface because unattended generation needs none.
//
// A pty needs a kernel call Node does not expose. Rather than a native addon (node-pty has to be compiled into the image
// for every Node bump), a 40-line Python helper holds the pty and this process talks to it over three pipes:
//   stdin  -> keystrokes     stdout <- output     fd 3 -> "cols rows\n" to resize
// ponytail: python3 must be in the image (sandbox/base/Dockerfile asserts it). Swap the helper for node-pty if that ever
// stops being true; `PtyManager` is the only thing that would change.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Writable } from 'node:stream';
import { scrubbedEnv } from '../tools/bash.js';

const HELPER = String.raw`
import os, pty, sys, select, struct, fcntl, termios, signal
cols, rows = int(sys.argv[1]), int(sys.argv[2])
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[3], sys.argv[3:])
def size(c, r):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
size(cols, rows)
signal.signal(signal.SIGTERM, lambda *_: os.kill(pid, signal.SIGHUP))
watch, ctl = [0, fd, 3], b''
while True:
    try:
        ready, _, _ = select.select(watch, [], [])
    except InterruptedError:
        continue
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b''
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if data:
            os.write(fd, data)
        else:
            watch.remove(0)
    if 3 in ready:
        data = os.read(3, 4096)
        if not data:
            watch.remove(3)
        ctl += data
        while b'\n' in ctl:
            line, ctl = ctl.split(b'\n', 1)
            try:
                c, r = line.split()
                size(int(c), int(r))
            except Exception:
                pass
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status) if os.waitstatus_to_exitcode(status) >= 0 else 128 - os.waitstatus_to_exitcode(status))
`;

/** Output kept for a viewer that attaches late or re-attaches. */
export const REPLAY_BYTES = 2 * 1024 * 1024;

export interface PtyInfo {
  id: string;
  title: string;
  command: string;
  cwd: string;
  status: 'running' | 'exited';
  pid: number;
}

export interface CreatePtyInput {
  command?: string;
  args?: string[];
  cwd?: string;
  title?: string;
  env?: Record<string, string>;
}

interface Session {
  info: PtyInfo;
  child: ChildProcess;
  control: Writable;
  /** retained output; `offset` is how many bytes were dropped off its front */
  buffer: Buffer;
  offset: number;
  viewers: Set<(chunk: Buffer) => void>;
  closers: Set<() => void>;
}

export interface PtyManagerOptions {
  /** where a pty starts when the caller names no cwd */
  directory: string;
  env?: NodeJS.ProcessEnv;
  python?: string;
  onExit(id: string, exitCode: number): void;
}

export class PtyManager {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly options: PtyManagerOptions) {}

  list(): PtyInfo[] {
    return [...this.sessions.values()].map((s) => s.info);
  }

  get(id: string): PtyInfo | undefined {
    return this.sessions.get(id)?.info;
  }

  create(input: CreatePtyInput): PtyInfo {
    const id = `pty_${randomBytes(8).toString('hex')}`;
    // /bin/bash, not $SHELL: the harness's own SHELL is whatever the image's entrypoint ran under, not a choice the user made.
    const command = input.command || '/bin/bash';
    const cwd = input.cwd || this.options.directory;
    const child = spawn(this.options.python ?? 'python3', ['-u', '-c', HELPER, '80', '24', command, ...(input.args ?? [])], {
      cwd,
      // Scrubbed HERE, for every caller: this process holds the provider key (or gateway token), EXA_API_KEY and
      // ASTRA_SERVER_PASSWORD, and a terminal is the one place a user types `env`. Inheriting them handed the tenant the
      // platform's keys and the password that drives this agent. Same filter as the model's own bash tool, so PATH, HOME
      // and the proxy variables survive.
      // NOT isolation, and do not document it as such: this cleans what the shell STARTS with. The shell is this
      // process's grandchild under the same uid, so `/proc/<this pid>/environ` still prints every name removed here.
      // That stays open until the secrets are out of the container or this process runs under its own uid.
      env: { ...scrubbedEnv(this.options.env ?? process.env), TERM: 'xterm-256color', ...input.env },
      stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    const session: Session = {
      info: { id, title: input.title || command, command, cwd, status: 'running', pid: child.pid ?? 0 },
      child,
      control: child.stdio[3] as Writable,
      buffer: Buffer.alloc(0),
      offset: 0,
      viewers: new Set(),
      closers: new Set(),
    };
    this.sessions.set(id, session);

    child.stdout?.on('data', (chunk: Buffer) => {
      session.buffer = Buffer.concat([session.buffer, chunk] as unknown as Uint8Array[]); // the pinned @types/node rejects Buffer[] here
      if (session.buffer.length > REPLAY_BYTES) {
        const drop = session.buffer.length - REPLAY_BYTES;
        session.buffer = session.buffer.subarray(drop);
        session.offset += drop;
      }
      for (const send of session.viewers) send(chunk);
    });
    // a write to a helper that has exited is not an error worth crashing for
    child.stdin?.on('error', () => undefined);
    session.control.on('error', () => undefined);

    let ended = false;
    const end = (code: number): void => {
      if (ended) return;
      ended = true;
      session.info.status = 'exited';
      this.sessions.delete(id);
      for (const close of session.closers) close();
      this.options.onExit(id, code);
    };
    child.on('error', () => end(127)); // python3 missing, or the cwd is gone
    child.on('close', (code, signal) => end(code ?? (signal ? 129 : 0)));
    return session.info;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    session.control.write(`${Math.max(1, Math.trunc(cols))} ${Math.max(1, Math.trunc(rows))}\n`);
    return true;
  }

  write(id: string, data: string | Buffer): boolean {
    const session = this.sessions.get(id);
    if (!session?.child.stdin?.writable) return false;
    session.child.stdin.write(data);
    return true;
  }

  /** SIGTERM to the helper, which hangs up the shell; false when there is no such pty. */
  remove(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    session.child.kill('SIGTERM');
    return true;
  }

  /**
   * Attach a viewer. `cursor` is the byte offset to replay from: -1 means "from now", absent means everything retained.
   * Returns the replay, the cursor after it, and a detach function; undefined when the pty is gone.
   */
  attach(id: string, cursor: number | undefined, onData: (chunk: Buffer) => void, onClose: () => void): { replay: Buffer; cursor: number; detach(): void } | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    const end = session.offset + session.buffer.length;
    const from = cursor === undefined ? session.offset : cursor < 0 ? end : Math.min(Math.max(cursor, session.offset), end);
    session.viewers.add(onData);
    session.closers.add(onClose);
    return {
      replay: session.buffer.subarray(from - session.offset),
      cursor: end,
      detach: () => {
        session.viewers.delete(onData);
        session.closers.delete(onClose);
      },
    };
  }

  dispose(): void {
    for (const session of this.sessions.values()) session.child.kill('SIGKILL');
    this.sessions.clear();
  }
}
