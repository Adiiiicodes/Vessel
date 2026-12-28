// EVERY environment variable NAME the harness reads lives in this one file. The host (src/services/sandbox/container-launcher.ts)
// injects exactly these names; tests/unit/sandbox/container-launcher.test.ts pins that the two sides agree.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const ENV_NAMES = {
  /** SQLite store path. */
  db: 'ASTRA_DB',
  /** Sealed config JSON written by the host at container-create time. */
  configContent: 'ASTRA_CONFIG_CONTENT',
  /** `websearch` tool switch and key (read by the tools wave through `readEnv`). */
  enableExa: 'ASTRA_ENABLE_EXA',
  /** `1`/`true`: do not start the git-directory watcher (no `file.watcher.updated` events). */
  disableFileWatcher: 'ASTRA_DISABLE_FILEWATCHER',
  /** Phase 2 feature flags, overriding `experimental.astra` of the sealed config (src/phase2/features.ts). Unset = all off. */
  features: 'ASTRA_FEATURES',
  /** TEST ONLY: the clock of the system prompt's `Today's date` (see `fakeNow`). Unset = the real clock. */
  fakeNow: 'ASTRA_FAKE_NOW',
  exaApiKey: 'EXA_API_KEY',
  /** Phase 3 host broker (src/broker/): base URL of the host's `/internal/astra-broker` and the per-container bearer token. Unset = no broker tools. */
  brokerUrl: 'ASTRA_BROKER_URL',
  brokerToken: 'ASTRA_BROKER_TOKEN',
  /** Log verbosity (DEBUG|INFO|WARN|ERROR, default INFO), the JSONL log file (`off` disables; default `<db dir>/logs/astra-<date>.jsonl`), its rotation size in bytes and kept files (src/log/). */
  logLevel: 'ASTRA_LOG_LEVEL',
  logFile: 'ASTRA_LOG_FILE',
  logMaxBytes: 'ASTRA_LOG_MAX_BYTES',
  logKeep: 'ASTRA_LOG_KEEP',
  xdgConfigHome: 'XDG_CONFIG_HOME',
  home: 'HOME',
} as const;

// Behaviour the harness has by construction, so no flag exists for it: no model-catalog fetch, no updater, no project
// config loading. ASTRA_TOOL_EXECUTION_TIMEOUT_MS is injected by the host but not read here (dead, 01 D2).

/** Engine store location (00-PLAN decision): beside, not under, `.astra/` (which holds host files that ride the volume). */
export const DEFAULT_DB_PATH = '/app/.astra-engine/astra.db';

/** Directory name of the user config dir under XDG_CONFIG_HOME (`~/.config/astra`). */
export const GLOBAL_CONFIG_SUBDIR = 'astra';
/** Files probed in the global config dir, merged in this order; `PATCH /global/config` writes the first that exists. */
export const GLOBAL_CONFIG_FILES = ['config.json', 'astra.json', 'astra.jsonc'] as const;
export const GLOBAL_CONFIG_WRITE_ORDER = ['astra.jsonc', 'astra.json', 'config.json'] as const;

export interface AstraEnv {
  dbPath: string;
  configContent?: string;
  enableExa: boolean;
  exaApiKey?: string;
  globalConfigDir: string;
}

export function resolveDbPath(source: NodeJS.ProcessEnv = process.env): string {
  return source[ENV_NAMES.db] || DEFAULT_DB_PATH;
}

export function globalConfigDir(source: NodeJS.ProcessEnv = process.env): string {
  const base = source[ENV_NAMES.xdgConfigHome] || join(source[ENV_NAMES.home] || homedir(), '.config');
  return resolve(base, GLOBAL_CONFIG_SUBDIR);
}

export function readEnv(source: NodeJS.ProcessEnv = process.env): AstraEnv {
  const env: AstraEnv = {
    dbPath: resolveDbPath(source),
    enableExa: source[ENV_NAMES.enableExa] === 'true' || source[ENV_NAMES.enableExa] === '1',
    globalConfigDir: globalConfigDir(source),
  };
  const content = source[ENV_NAMES.configContent];
  if (content) env.configContent = content;
  const exaKey = source[ENV_NAMES.exaApiKey];
  if (exaKey) env.exaApiKey = exaKey;
  return env;
}

/**
 * Clock seam for the env block (`Today's date`), TEST ONLY. `ASTRA_FAKE_NOW` is an ISO instant (fixed clock) or `@<file>`: the file's
 * content (an ISO instant) is read on EVERY call, so a rig can move the date between two prompts by rewriting the file. A missing or
 * unparsable value falls back to the real clock. In-process tests pass `SessionRuntimeOptions.now` instead.
 */
export function fakeNow(source: NodeJS.ProcessEnv = process.env): (() => Date) | undefined {
  const value = source[ENV_NAMES.fakeNow]?.trim();
  if (!value) return undefined;
  return () => {
    let text = value;
    if (value.startsWith('@')) {
      try {
        text = readFileSync(value.slice(1), 'utf8').trim();
      } catch {
        return new Date();
      }
    }
    const at = new Date(text);
    return Number.isNaN(at.getTime()) ? new Date() : at;
  };
}
