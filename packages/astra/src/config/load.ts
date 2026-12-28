// Config resolution: global user files, then the sealed ASTRA_CONFIG_CONTENT (merged last, so the host's
// rules win), normalised the way the old loader did. Project config is never loaded (the host disables it).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ENV_NAMES,
  GLOBAL_CONFIG_FILES,
  GLOBAL_CONFIG_WRITE_ORDER,
  type AstraEnv,
} from './env.js';
import { validateConfig } from './schema.js';
import { ConfigInvalidError, parseJsonc, substitute } from './text.js';
import type { ResolvedConfig } from './types.js';

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Deep merge of plain objects (arrays and scalars are replaced); destination key order is kept, new keys append. */
export function mergeDeep(target: Obj, source: Obj): Obj {
  const out: Obj = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const existing = out[key];
    out[key] = isObj(existing) && isObj(value) ? mergeDeep(existing, value) : value;
  }
  return out;
}

/** `instructions` concatenate with dedupe across sources; everything else follows `mergeDeep`. */
function mergeConfigs(target: Obj, source: Obj): Obj {
  const merged = mergeDeep(target, source);
  const a = target['instructions'];
  const b = source['instructions'];
  if (Array.isArray(a) && Array.isArray(b)) merged['instructions'] = [...new Set([...(a as string[]), ...(b as string[])])];
  return merged;
}

// The old schema decodes permission as a struct, so its known keys come out first in this fixed order and
// unknown keys follow in original order (observed on GET /config, 07 section 8). The order is the rule
// evaluation order, so it is reproduced exactly.
const PERMISSION_KEY_ORDER = [
  'read', 'edit', 'glob', 'grep', 'list', 'bash', 'task', 'external_directory', 'todowrite', 'question',
  'webfetch', 'websearch', 'lsp', 'doom_loop', 'skill',
];

/** Known keys first in schema order, the rest in original order. */
function orderKeys(obj: Obj, known: string[]): Obj {
  const ordered: Obj = {};
  for (const key of known) if (key in obj) ordered[key] = obj[key];
  for (const key of Object.keys(obj)) if (!(key in ordered)) ordered[key] = obj[key];
  return ordered;
}

function normalizePermission(value: unknown): Obj | undefined {
  const obj: Obj | undefined = typeof value === 'string' ? { '*': value } : isObj(value) ? value : undefined;
  return obj && orderKeys(obj, PERMISSION_KEY_ORDER);
}

/** Tool-name map (`tools: {write:false}`) to permission entries; write/edit/patch all mean `edit`. */
function toolsToPermission(tools: unknown): Obj {
  const perms: Obj = {};
  if (!isObj(tools)) return perms;
  for (const [tool, enabled] of Object.entries(tools)) {
    const action = enabled ? 'allow' : 'deny';
    perms[tool === 'write' || tool === 'edit' || tool === 'patch' ? 'edit' : tool] = action;
  }
  return perms;
}

const AGENT_KNOWN = new Set([
  'name', 'model', 'variant', 'prompt', 'description', 'temperature', 'top_p', 'mode', 'hidden', 'color',
  'steps', 'maxSteps', 'options', 'permission', 'disable', 'tools',
]);

function normalizeAgent(agent: Obj): Obj {
  const options: Obj = { ...(isObj(agent['options']) ? agent['options'] : {}) };
  for (const [key, value] of Object.entries(agent)) if (!AGENT_KNOWN.has(key)) options[key] = value;
  const permission: Obj = { ...toolsToPermission(agent['tools']), ...normalizePermission(agent['permission']) };
  const steps = agent['steps'] ?? agent['maxSteps'];
  return { ...agent, options, permission, ...(steps !== undefined ? { steps } : {}) };
}

function normalizeAgents(agents: unknown, known: string[]): Obj | undefined {
  if (!isObj(agents)) return undefined;
  const out: Obj = {};
  for (const [name, agent] of Object.entries(agents)) out[name] = isObj(agent) ? normalizeAgent(agent) : agent;
  return orderKeys(out, known);
}

/** Per-source normalisation (permission string form, agent tools/options/steps), applied before merging. */
function normalizeSource(data: Obj): Obj {
  const out: Obj = { ...data };
  const permission = normalizePermission(data['permission']);
  if (permission) out['permission'] = permission;
  const agent = normalizeAgents(data['agent'], ['plan', 'build', 'general', 'explore', 'title', 'summary', 'compaction']);
  if (agent) out['agent'] = agent;
  const mode = normalizeAgents(data['mode'], ['build', 'plan']);
  if (mode) out['mode'] = mode;
  return out;
}

function finalize(merged: Obj, username: string): ResolvedConfig {
  const result: Obj = { ...merged };
  result['agent'] = result['agent'] ?? {};
  result['mode'] = result['mode'] ?? {};
  result['plugin'] = result['plugin'] ?? [];
  result['command'] = result['command'] ?? {};
  // Deprecated `mode` entries become primary agents.
  for (const [name, mode] of Object.entries(result['mode'] as Obj)) {
    result['agent'] = mergeDeep(result['agent'] as Obj, { [name]: { ...(mode as Obj), mode: 'primary' } });
  }
  // Deprecated top-level `tools` are lower priority than explicit permission.
  if (isObj(result['tools'])) result['permission'] = mergeDeep(toolsToPermission(result['tools']), (result['permission'] as Obj | undefined) ?? {});
  if (!result['username']) result['username'] = username;
  if (result['autoshare'] === true && !result['share']) result['share'] = 'auto';
  return result as ResolvedConfig;
}

function loadSource(text: string, dir: string, source: string, env: NodeJS.ProcessEnv): Obj {
  const parsed = parseJsonc(substitute(text, { dir, source, env }), source);
  return normalizeSource(validateConfig(parsed, source));
}

function globalFile(globalDir: string): string {
  for (const name of GLOBAL_CONFIG_WRITE_ORDER) {
    const candidate = join(globalDir, name);
    if (existsSync(candidate)) return candidate;
  }
  return join(globalDir, GLOBAL_CONFIG_WRITE_ORDER[0]);
}

function readIfExists(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

// The old harness (Bun) reports "unknown" for the container user (uid 1100, HOME set, passwd entry present) and
// never reads os.userInfo() successfully there; Node would answer "astra". GET /config must match, so it is a constant.
function username(): string {
  return 'unknown';
}

export class ConfigStore {
  private globalCache: Obj | undefined;
  private readonly cache = new Map<string, ResolvedConfig>();

  constructor(
    private readonly env: AstraEnv,
    private readonly processEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  /** User config files merged in order. A broken global file falls back to defaults (never blocks boot). */
  private loadGlobal(): Obj {
    if (this.globalCache) return this.globalCache;
    let merged: Obj = {};
    for (const name of GLOBAL_CONFIG_FILES) {
      const file = join(this.env.globalConfigDir, name);
      const text = readIfExists(file);
      if (!text) continue;
      try {
        merged = mergeConfigs(merged, loadSource(text, dirname(file), file, this.processEnv));
      } catch {
        // old behaviour: global load errors fall back to defaults
      }
    }
    this.globalCache = merged;
    return merged;
  }

  /** Resolved config for an instance directory. Throws `ConfigInvalidError` if the sealed config is invalid. */
  get(directory: string): ResolvedConfig {
    const hit = this.cache.get(directory);
    if (hit) return hit;
    let merged = this.loadGlobal();
    const sealed = this.env.configContent;
    if (sealed) merged = mergeConfigs(merged, loadSource(sealed, directory, ENV_NAMES.configContent, this.processEnv));
    const resolved = finalize(merged, username());
    this.cache.set(directory, resolved);
    return resolved;
  }

  invalidate(): void {
    this.globalCache = undefined;
    this.cache.clear();
  }

  /**
   * `PATCH /global/config`: deep-merge `patch` into the user config file and return the file's resulting content.
   * The file is rewritten as plain JSON (comments in a hand-edited .jsonc are not preserved).
   * `changed` is false when the merge produced identical text, so repeating a registration does not dispose instances.
   */
  updateGlobal(patch: Obj): { info: Obj; changed: boolean } {
    const file = globalFile(this.env.globalConfigDir);
    const before = readIfExists(file) ?? '{}';
    const existing = validateConfig(parseJsonc(before, file) ?? {}, file);
    const merged = mergeDeep(existing, patch);
    const serialized = JSON.stringify(merged, null, 2);
    const changed = serialized !== before;
    if (changed) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, serialized);
      this.invalidate();
    }
    return { info: merged, changed };
  }
}

export { ConfigInvalidError };
