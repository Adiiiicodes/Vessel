import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, statSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { renderBashDescription } from './bash-description.js';
import { scanBashCommand, wholeFilesystemScan } from './bash-scan.js';
import type { ToolDeps } from './deps.js';
import { defineParams, defineTool, optPositiveInt, optStr, str } from './schema.js';
import type { ToolContext, ToolDefinition, ToolResult } from './types.js';

const MAX_METADATA_LENGTH = 30_000;
const KILL_GRACE_MS = 3000;

const DENIED_SHELLS = new Set(['fish', 'nu']);

/**
 * The environment a model-run command gets. The harness process holds the provider keys and the
 * platform's internal secrets (it needs them); the model's shell, and every build or dev server it
 * starts, must not: a prompt-injected or careless `env`, `npm run build` log or `.env` write would
 * carry them into the project, the logs or the download. Dropped: any name that looks like a secret
 * (API key, secret, token, password, credential, DSN, private/access key) and any value that is a
 * URL with embedded credentials (REDIS_URL, DATABASE_URL). Proxy variables are kept explicitly and
 * `*_PUBLIC_*` names are public by definition. Names that do not look secret (PATH, HOME, NODE_*,
 * ASTRA_*) pass through, so command output is unchanged unless it printed a secret.
 */
const SECRET_NAME = /(API_?KEY|SECRET|TOKEN|PASSW(OR)?D|CREDENTIAL|PRIVATE_?KEY|ACCESS_?KEY|AUTH_?KEY|DSN)/i;
const URL_WITH_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i;
const KEEP_NAME = /^((http|https|all|no)_proxy|egress_proxy|(next|expo|vite)_public_.*)$/i;

export function scrubbedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!KEEP_NAME.test(name) && (SECRET_NAME.test(name) || URL_WITH_CREDENTIALS.test(value))) continue;
    out[name] = value;
  }
  return out;
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const dirs = (env['PATH'] ?? env['Path'] ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

/** `$SHELL` when it is usable (not fish/nu), else bash on PATH, else /bin/sh. */
export function resolveShell(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const candidate = configured ?? env['SHELL'];
  if (candidate && !DENIED_SHELLS.has(path.basename(candidate).toLowerCase().replace(/\.exe$/, ''))) {
    if (path.isAbsolute(candidate) ? existsSync(candidate) : onPath(candidate, env)) {
      return path.isAbsolute(candidate) ? candidate : (onPath(candidate, env) ?? candidate);
    }
  }
  if (process.platform === 'darwin') return '/bin/zsh';
  return onPath('bash', env) ?? '/bin/sh';
}

const shellName = (shell: string): string => path.basename(shell).toLowerCase().replace(/\.exe$/, '');

/** Last MAX_METADATA_LENGTH chars, marked as cut. */
function preview(text: string): string {
  return text.length <= MAX_METADATA_LENGTH ? text : '...\n\n' + text.slice(-MAX_METADATA_LENGTH);
}

/** Keeps the last `maxLines` lines / `maxBytes` bytes (a single oversized last line is cut on a UTF-8 boundary). */
export function tailText(text: string, maxLines: number, maxBytes: number): { text: string; cut: boolean } {
  const lines = text.split('\n');
  if (lines.length <= maxLines && Buffer.byteLength(text, 'utf-8') <= maxBytes) return { text, cut: false };

  const out: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const line = lines[i] ?? '';
    const size = Buffer.byteLength(line, 'utf-8') + (out.length > 0 ? 1 : 0);
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(line, 'utf-8');
        let start = Math.max(0, buf.length - maxBytes);
        while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
        out.unshift(buf.subarray(start).toString('utf-8'));
      }
      break;
    }
    out.unshift(line);
    bytes += size;
  }
  return { text: out.join('\n'), cut: true };
}

/** SIGTERM the process group (taskkill /t on Windows), SIGKILL after the grace period. */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/f', '/t'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
    return;
  }
  const signal = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // already gone
      }
    }
  };
  signal('SIGTERM');
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signal('SIGKILL');
  }, KILL_GRACE_MS).unref();
}

interface Chunk {
  text: string;
  size: number;
}

async function run(
  deps: ToolDeps,
  input: { shell: string; command: string; cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxTimeout: number },
  ctx: ToolContext,
): Promise<ToolResult> {
  const limits = deps.truncator.limits;
  const keep = limits.maxBytes * 2;
  let full = '';
  let last = '';
  const list: Chunk[] = [];
  let used = 0;
  let file = '';
  let sink: WriteStream | undefined;
  let cut = false;
  let finished = false;
  let expired = false;
  let aborted = false;

  await ctx.metadata({ metadata: { output: '' } });

  const child = spawn(input.shell, ['-c', input.command], {
    cwd: input.cwd,
    env: input.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });

  let closed = false;
  child.once('close', () => {
    closed = true;
  });

  // stdout and stderr arrive interleaved in arrival order, decoded incrementally so multi-byte characters survive
  let pending: Promise<void> = Promise.resolve();
  const handleChunk = async (chunk: string): Promise<void> => {
    if (finished) return;
    const size = Buffer.byteLength(chunk, 'utf-8');
    list.push({ text: chunk, size });
    used += size;
    while (used > keep && list.length > 1) {
      const item = list.shift();
      if (!item) break;
      used -= item.size;
      cut = true;
    }
    last = preview(last + chunk);

    if (file) {
      sink?.write(chunk);
    } else {
      full += chunk;
      if (Buffer.byteLength(full, 'utf-8') > limits.maxBytes) {
        file = await deps.truncator.write(full);
        cut = true;
        sink = createWriteStream(file, { flags: 'a' });
        full = '';
        await ctx.metadata({ metadata: { output: last } });
        return;
      }
    }
    await ctx.metadata({ metadata: { output: last } });
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      pending = pending.then(() => handleChunk(chunk)).catch(() => undefined);
    });
  }

  const outcome = await new Promise<{ kind: 'exit' | 'abort' | 'timeout' | 'error'; code: number | null; error?: Error }>(
    (resolve) => {
      let settled = false;
      const finish = (value: { kind: 'exit' | 'abort' | 'timeout' | 'error'; code: number | null; error?: Error }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.abort.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onAbort = (): void => finish({ kind: 'abort', code: null });
      // the timeout races at timeout + 100ms so a command finishing right at the limit still reports its exit code
      const timer = setTimeout(() => finish({ kind: 'timeout', code: null }), input.timeout + 100);
      child.once('error', (error) => finish({ kind: 'error', code: null, error }));
      child.once('exit', (code) => finish({ kind: 'exit', code }));
      if (ctx.abort.aborted) onAbort();
      else ctx.abort.addEventListener('abort', onAbort, { once: true });
    },
  );

  if (outcome.kind === 'abort' || outcome.kind === 'timeout') {
    if (outcome.kind === 'abort') aborted = true;
    else expired = true;
    killTree(child);
  }

  // let trailing output flush; a daemonised grandchild can keep the pipes open forever, so cap the wait
  if (!closed) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, outcome.kind === 'exit' ? 100 : KILL_GRACE_MS + 500);
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  await pending;
  // From here on late output (a daemonised grandchild keeps the pipes open) is drained and dropped: no part updates,
  // no new tool-output files.
  finished = true;
  if (sink) {
    const stream = sink;
    sink = undefined;
    await new Promise<void>((resolve) => stream.end(() => resolve()));
  }
  if (outcome.kind === 'error') throw outcome.error ?? new Error('Failed to start the shell');

  const meta: string[] = [];
  if (expired) {
    meta.push(
      input.maxTimeout > 0 && input.timeout >= input.maxTimeout
        ? `shell tool terminated command after exceeding timeout ${input.timeout} ms, the longest a command may run. Run long processes in the background with their output redirected to a file, then poll that file.`
        : `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
    );
  }
  if (aborted) meta.push('User aborted the command');
  const raw = list.map((item) => item.text).join('');
  const end = tailText(raw, limits.maxLines, limits.maxBytes);
  if (end.cut) cut = true;
  if (!file && end.cut) file = await deps.truncator.write(raw);

  let output = end.text;
  if (!output) output = '(no output)';
  if (cut && file) output = `...output truncated...\n\nFull output saved to: ${file}\n\n` + output;
  if (meta.length > 0) output += '\n\n<shell_metadata>\n' + meta.join('\n') + '\n</shell_metadata>';

  return {
    title: input.command,
    metadata: {
      output: last || preview(output),
      exit: outcome.kind === 'exit' ? outcome.code : null,
      truncated: cut,
      ...(cut && file ? { outputPath: file } : {}),
    },
    output,
  };
}

/**
 * The answer to a whole-filesystem scan (flag `tools.failFast`, doc 36 section 4): immediate, and it names where things are, which
 * is all the scan was going to tell the model after minutes of walking /proc, node_modules and the template store.
 */
function refuseRootScan(command: string, walker: string, directory: string): ToolResult {
  const known = [
    `the project is ${directory} (list it with ls, search it with grep or find ${directory} -not -path '*/node_modules/*')`,
    ...(existsSync('/opt/resources')
      ? [
          '/opt/resources holds the read-only templates (/opt/resources/templates/<template>), the skills (/opt/resources/skills/<skill>/SKILL.md and its references/) and the offline docs',
          'the backend.verify.json format is /opt/resources/skills/drizzle-neon/references/backend-verification.md; the file itself goes in the project root (/app, or /app/website for a web + app build)',
        ]
      : []),
  ];
  const output =
    `Not run: \`${walker}\` starting at / walks the whole filesystem (system directories, node_modules, every template) and takes minutes. ` +
    `Search a specific directory instead. Where things are: ${known.join('; ')}.`;
  return { title: command, metadata: { output, exit: 2, truncated: false, guarded: true }, output };
}

const params = defineParams<{ command: string; timeout?: number; workdir?: string }>({
  command: str('The command to execute'),
  timeout: optPositiveInt('Optional timeout in milliseconds'),
  workdir: optStr(
    "The working directory to run the command in. Defaults to the current directory. Use this instead of 'cd' commands.",
  ),
});

export function createBashTool(deps: ToolDeps): ToolDefinition {
  const shell = resolveShell(deps.shell, deps.env);
  const description = renderBashDescription({
    platform: process.platform,
    shell: shellName(shell),
    tmpDir: deps.paths.tmpDir,
    limits: deps.truncator.limits,
    defaultTimeoutMs: deps.bashDefaultTimeoutMs,
  });

  return defineTool({
    id: 'bash',
    description,
    params,
    async execute(args, ctx) {
      const cwd = args.workdir ? path.resolve(ctx.directory, args.workdir) : ctx.directory;
      const maxTimeout = deps.bashMaxTimeoutMs ?? 0;
      const requested = args.timeout ?? deps.bashDefaultTimeoutMs;
      const timeout = maxTimeout > 0 ? Math.min(requested, maxTimeout) : requested;

      if (deps.failFast) {
        const walker = await wholeFilesystemScan(args.command);
        if (walker) return refuseRootScan(args.command, walker, ctx.directory);
      }

      const scan = await scanBashCommand(args.command, { cwd, directory: ctx.directory, worktree: ctx.worktree, ...(deps.trackCd ? { trackCd: true } : {}) });

      if (scan.dirs.size > 0) {
        const directories = Array.from(scan.dirs);
        const globs = directories.map((dir) => path.join(dir, '*'));
        await ctx.ask({
          permission: 'external_directory',
          patterns: globs,
          always: globs,
          metadata: { command: args.command, directories, patterns: globs },
        });
      }
      if (scan.patterns.size > 0) {
        await ctx.ask({
          permission: 'bash',
          patterns: Array.from(scan.patterns),
          always: Array.from(scan.always),
          metadata: { command: args.command },
        });
      }

      return run(deps, { shell, command: args.command, cwd, env: scrubbedEnv(deps.env), timeout, maxTimeout }, ctx);
    },
  });
}
