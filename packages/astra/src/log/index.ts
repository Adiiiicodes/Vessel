// Process-wide logger handle. Library code and tests run with the silent default; `astra serve` installs the real one.
import { dirname, join } from 'node:path';
import { Logger, parseLevel, DEFAULT_KEEP, DEFAULT_MAX_BYTES, type LogLevel } from './logger.js';

export * from './logger.js';
export { Redactor, redactText, MASK } from './redact.js';
export * from './format.js';
export { attachLogging, parseCorrelation, type LogObserver, type Correlation } from './observe.js';
export { startupSummary } from './startup.js';

/** Env names of the log knobs (also listed in config/env.ts ENV_NAMES). `off`/`0`/`none` as the file disables it. */
export const LOG_ENV = { level: 'ASTRA_LOG_LEVEL', file: 'ASTRA_LOG_FILE', maxBytes: 'ASTRA_LOG_MAX_BYTES', keep: 'ASTRA_LOG_KEEP' } as const;

/** The logger of `astra serve`: human lines on stderr when `printLogs`, the JSONL file unless disabled. */
export function createServeLogger(input: { printLogs: boolean; level?: string | undefined; dbPath: string; env?: NodeJS.ProcessEnv }): Logger {
  const env = input.env ?? process.env;
  const level: LogLevel = parseLevel(input.level ?? env[LOG_ENV.level]);
  const fileSetting = env[LOG_ENV.file]?.trim();
  const off = fileSetting !== undefined && ['off', '0', 'none', 'false'].includes(fileSetting.toLowerCase());
  const path = fileSetting && !off ? fileSetting : join(dirname(input.dbPath), 'logs', 'astra-{date}.jsonl');
  const maxBytes = Number(env[LOG_ENV.maxBytes]);
  const keep = Number(env[LOG_ENV.keep]);
  return new Logger({
    level,
    env,
    stderr: input.printLogs ? (line) => void process.stderr.write(line) : undefined,
    file: off ? undefined : { path, maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES, keep: Number.isFinite(keep) && keep > 0 ? keep : DEFAULT_KEEP },
  });
}
