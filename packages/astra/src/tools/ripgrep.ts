import { spawn } from 'node:child_process';

const ERROR_BYTES = 8 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;

export class RipgrepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Ripgrep.Error';
  }
}

export class InvalidPatternError extends RipgrepError {
  constructor(
    readonly pattern: string,
    message: string,
  ) {
    super(message);
    this.name = 'Ripgrep.InvalidPatternError';
  }
}

export interface GrepMatch {
  /** path relative to the search cwd, "/" separated */
  path: string;
  line: number;
  /** the matched line as rg reports it (a line terminator is kept when the file has one), capped at 2000 chars */
  text: string;
}

const isInvalidPattern = (stderr: string): boolean =>
  stderr.includes('regex parse error') || stderr.includes('error parsing regex');

const cleanPath = (p: string): string =>
  p
    .replace(/^(?:\.[\\/])+/u, '')
    .replace(/^[\\/]+/u, '')
    .replaceAll('\\', '/');

/**
 * Runs rg, feeding each stdout line to `parse` (undefined rows are dropped). Stops after `limit + 1` rows: the
 * extra row only proves the output was truncated. Exit codes 0, 1 (no match) and 2 (partial errors) are all
 * successes, anything else is a failure carrying stderr.
 */
async function runRg<A>(input: {
  rg: string;
  cwd: string;
  args: string[];
  limit: number;
  signal?: AbortSignal | undefined;
  pattern?: string;
  parse(line: string): A | undefined;
}): Promise<A[]> {
  if (input.signal?.aborted) throw new RipgrepError('ripgrep execution aborted');
  return new Promise<A[]>((resolve, reject) => {
    const child = spawn(input.rg, input.args, { cwd: input.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const rows: A[] = [];
    let stderr = '';
    let buffer = '';
    let done = false;
    let truncated = false;

    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      input.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => {
      child.kill();
      finish(() => reject(new RipgrepError('ripgrep execution aborted')));
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    const take = (line: string): void => {
      if (line.length === 0 || truncated) return;
      try {
        const row = input.parse(line);
        if (row === undefined) return;
        rows.push(row);
        if (rows.length > input.limit) {
          truncated = true;
          child.kill();
          finish(() => resolve(rows.slice(0, input.limit)));
        }
      } catch (error) {
        child.kill();
        finish(() => reject(error instanceof Error ? error : new RipgrepError(String(error))));
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.search(/\r?\n/)) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + (buffer[index] === '\r' ? 2 : 1));
        take(line);
        if (done) return;
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < ERROR_BYTES) stderr += chunk;
    });
    child.once('error', (error) => finish(() => reject(new RipgrepError(`ripgrep execution failed: ${error.message}`))));
    child.once('close', (code) => {
      if (buffer.length > 0) take(buffer);
      finish(() => {
        if (input.pattern && code === 2 && isInvalidPattern(stderr)) {
          reject(new InvalidPatternError(input.pattern, stderr.trim()));
        } else if (code !== 0 && code !== 1 && code !== 2) {
          reject(new RipgrepError(stderr.trim() || `ripgrep failed with code ${code}`));
        } else {
          resolve(code === 1 ? [] : rows);
        }
      });
    });
  });
}

/** Files matching a glob (`rg --files`), relative to cwd. Limit-aware: returns at most `limit`. */
export async function ripgrepGlob(input: {
  rg: string;
  cwd: string;
  pattern: string;
  limit: number;
  hidden?: boolean;
  follow?: boolean;
  signal?: AbortSignal | undefined;
}): Promise<string[]> {
  try {
    return await runRg<string>({
      rg: input.rg,
      cwd: input.cwd,
      limit: input.limit,
      signal: input.signal,
      args: [
        '--no-config',
        '--files',
        ...(input.hidden ? ['--hidden'] : []),
        ...(input.follow ? ['--follow'] : []),
        `--glob=${input.pattern}`,
        '--glob=!**/.git/**',
        '.',
      ],
      parse: cleanPath,
    });
  } catch (error) {
    if (error instanceof InvalidPatternError) throw new RipgrepError(error.message);
    throw error;
  }
}

/** Same as ripgrepGlob but `*` means "everything" (used to sample a skill directory). */
export async function ripgrepFind(input: {
  rg: string;
  cwd: string;
  pattern: string;
  limit: number;
  hidden?: boolean;
  follow?: boolean;
  signal?: AbortSignal | undefined;
}): Promise<string[]> {
  try {
    return await runRg<string>({
      rg: input.rg,
      cwd: input.cwd,
      limit: input.limit,
      signal: input.signal,
      args: [
        '--no-config',
        '--files',
        ...(input.hidden ? ['--hidden'] : []),
        ...(input.follow ? ['--follow'] : []),
        ...(input.pattern === '*' ? [] : [`--glob=${input.pattern}`]),
        '--glob=!**/.git/**',
        '.',
      ],
      parse: cleanPath,
    });
  } catch (error) {
    if (error instanceof InvalidPatternError) throw new RipgrepError(error.message);
    throw error;
  }
}

interface RawMatch {
  type: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
  };
}

export async function ripgrepGrep(input: {
  rg: string;
  cwd: string;
  pattern: string;
  file?: string;
  include?: string | undefined;
  limit: number;
  signal?: AbortSignal | undefined;
}): Promise<GrepMatch[]> {
  return runRg<GrepMatch>({
    rg: input.rg,
    cwd: input.cwd,
    limit: input.limit,
    signal: input.signal,
    pattern: input.pattern,
    args: [
      '--no-config',
      '--json',
      '--hidden',
      '--no-messages',
      ...(input.include ? [`--glob=${input.include}`] : []),
      '--glob=!**/.git/**',
      '--',
      input.pattern,
      input.file ?? '.',
    ],
    parse(line) {
      if (Buffer.byteLength(line, 'utf8') > MAX_RECORD_BYTES) {
        throw new RipgrepError(`Ripgrep JSON record exceeded ${MAX_RECORD_BYTES} bytes`);
      }
      let json: RawMatch;
      try {
        json = JSON.parse(line) as RawMatch;
      } catch {
        throw new RipgrepError('Invalid ripgrep JSON output');
      }
      if (typeof json !== 'object' || json === null || json.type !== 'match') return undefined;
      const data = json.data;
      const text = data?.lines?.text;
      const file = data?.path?.text;
      if (typeof text !== 'string' || typeof file !== 'string' || typeof data?.line_number !== 'number') {
        throw new RipgrepError('Invalid ripgrep match output');
      }
      return {
        path: cleanPath(file),
        line: data.line_number,
        text: text.length > 2000 ? text.slice(0, 2000) + '...' : text,
      };
    },
  });
}
