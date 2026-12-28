// Astra's own logger (no dependencies). One call, two sinks:
//  - stderr: a human-readable single line for `docker logs -f` (only with `--print-logs`);
//  - a JSONL file with the full structured fields for tooling (`scripts/astra-log.mjs`), rotated by size.
// Both sinks get the same redacted content, filtered by the same level. Nothing here throws: a broken sink disables itself once.
import { closeSync, fstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { shortId } from './format.js';
import { Redactor } from './redact.js';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
const RANK: Record<LogLevel, number> = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };

export function parseLevel(text: string | undefined, fallback: LogLevel = 'INFO'): LogLevel {
  const upper = text?.trim().toUpperCase();
  return upper === 'DEBUG' || upper === 'INFO' || upper === 'WARN' || upper === 'ERROR' ? upper : fallback;
}

export interface FileSinkOptions {
  /** `{date}` is replaced by the UTC day, so a long-lived container starts a new file at midnight */
  path: string;
  maxBytes?: number;
  /** rotated files kept as `<path>.1` ... `<path>.<keep>` */
  keep?: number;
}

export const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_KEEP = 3;

class FileSink {
  private fd: number | undefined;
  private current = '';
  private size = 0;
  failed = false;

  constructor(private readonly opts: FileSinkOptions & { now: () => number }) {}

  write(line: string): void {
    if (this.failed) return;
    try {
      const path = this.opts.path.replace('{date}', new Date(this.opts.now()).toISOString().slice(0, 10));
      const bytes = Buffer.byteLength(line) + 1;
      if (path !== this.current) this.open(path);
      const max = this.opts.maxBytes ?? DEFAULT_MAX_BYTES;
      if (this.size > 0 && this.size + bytes > max) this.rotate(path);
      writeSync(this.fd as number, `${line}\n`);
      this.size += bytes;
    } catch (error) {
      this.failed = true;
      process.stderr.write(`astra: log file disabled (${error instanceof Error ? error.message : String(error)})\n`);
    }
  }

  private open(path: string): void {
    this.close();
    mkdirSync(dirname(path), { recursive: true });
    this.fd = openSync(path, 'a');
    this.current = path;
    this.size = fstatSync(this.fd).size;
  }

  private rotate(path: string): void {
    this.close();
    const keep = Math.max(1, this.opts.keep ?? DEFAULT_KEEP);
    rmSync(`${path}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) {
      try {
        renameSync(`${path}.${i}`, `${path}.${i + 1}`);
      } catch {
        // that generation does not exist yet
      }
    }
    renameSync(path, `${path}.1`);
    this.open(path);
  }

  close(): void {
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
    this.current = '';
  }
}

export interface LoggerOptions {
  level?: LogLevel;
  /** human lines go here (default: nowhere); `process.stderr.write` in `serve --print-logs` */
  stderr?: ((line: string) => void) | undefined;
  file?: FileSinkOptions | undefined;
  /** environment whose secret-named values are masked (default `process.env`) */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export type Fields = Record<string, unknown>;

/** The scope tag of a line: `[ses_ab12 build#7 g:1a2b3c4d]`, a subagent adds `^ses_cd34` (its parent). Built from the standard fields. */
export function scopeOf(fields: Fields): string {
  const parts: string[] = [];
  const session = fields['sessionID'];
  if (typeof session === 'string') {
    let head = shortId(session);
    if (typeof fields['agent'] === 'string') head += ` ${fields['agent']}${typeof fields['step'] === 'number' ? `#${fields['step']}` : ''}`;
    parts.push(head);
  }
  if (typeof fields['parent'] === 'string') parts.push(`^${shortId(fields['parent'])}`);
  if (typeof fields['generationId'] === 'string') parts.push(`g:${fields['generationId'].slice(0, 8)}`);
  return parts.length ? `[${parts.join(' ')}] ` : '';
}

export class Logger {
  readonly level: LogLevel;
  /** the JSONL path template (`{date}` unexpanded), undefined without a file sink */
  readonly filePath: string | undefined;
  private readonly stderr: ((line: string) => void) | undefined;
  private readonly file: FileSink | undefined;
  private readonly redactor: Redactor;
  private readonly now: () => number;

  constructor(opts: LoggerOptions = {}) {
    this.level = opts.level ?? 'INFO';
    this.filePath = opts.file?.path;
    this.stderr = opts.stderr;
    this.now = opts.now ?? Date.now;
    this.redactor = new Redactor(opts.env);
    this.file = opts.file ? new FileSink({ ...opts.file, now: this.now }) : undefined;
  }

  /** Whether anything would be written at `level`; callers build expensive text only when true. */
  enabled(level: LogLevel): boolean {
    return (this.stderr !== undefined || this.file !== undefined) && RANK[level] >= RANK[this.level];
  }

  /** `event` is the dotted machine name (`llm.step`, `tool.call`); `text` the human sentence; `fields` the structured data of the JSONL record. */
  log(level: LogLevel, event: string, text: string, fields: Fields = {}): void {
    if (!this.enabled(level)) return;
    try {
      const at = this.now();
      const safe = this.redactor.value(fields) as Fields;
      const body = this.redactor.text(text);
      if (this.stderr) this.stderr(`${new Date(at).toISOString().slice(11, 23)} ${level.padEnd(5)} ${scopeOf(safe)}${body}\n`);
      this.file?.write(JSON.stringify({ ts: new Date(at).toISOString(), level: level.toLowerCase(), event, msg: body, ...safe }));
    } catch {
      // logging must never break the harness
    }
  }

  debug = (event: string, text: string, fields?: Fields): void => this.log('DEBUG', event, text, fields);
  info = (event: string, text: string, fields?: Fields): void => this.log('INFO', event, text, fields);
  warn = (event: string, text: string, fields?: Fields): void => this.log('WARN', event, text, fields);
  error = (event: string, text: string, fields?: Fields): void => this.log('ERROR', event, text, fields);

  /** An error's message always, its stack at DEBUG only (the field is built only then). */
  errorFields(error: unknown): Fields {
    const e = error instanceof Error ? error : new Error(String(error));
    return { error: e.message, ...(this.enabled('DEBUG') && e.stack ? { stack: e.stack } : {}) };
  }

  close(): void {
    this.file?.close();
  }
}

let current: Logger = new Logger();
/** The process-wide logger: silent by default (library code, tests), replaced by `astra serve`. */
export const getLog = (): Logger => current;
export const setLog = (logger: Logger): void => {
  current = logger;
};
