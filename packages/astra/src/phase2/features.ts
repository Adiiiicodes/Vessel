// Phase 2 feature flags (09-phase2-design.md section 0 "Conventions"). One reader, one table of defaults, every flag off.
//
// Sources, later wins: the sealed config block `experimental.astra` (nested object, e.g. `{"telemetry":{"enabled":true}}`),
// then the env var `ASTRA_FEATURES` (ENV_NAMES.features): either a JSON object with the same shape, or a comma-separated
// list of dotted paths, `telemetry.enabled,telemetry.trace=/tmp/t.jsonl,sse.replayEvents=500` (a bare path means true).
// A key that is not in FEATURE_DEFAULTS, or whose value has the wrong type, is ignored and reported through `onIgnored`.
//
// The flags below are declared here once so that no later batch edits this file; each flag is only WIRED by the batch
// named in its comment. Modules that need their own config block (verify checks, routing policy, budget) read it from
// `Features.raw`, the untouched `experimental.astra` object, and parse it themselves.

export interface Features {
  telemetry: {
    /** emit `astra.step.telemetry` after every step (B0-S) */
    enabled: boolean;
    /** JSONL trace sink: a `.jsonl` file path, else a directory that gets `<sessionID>.jsonl`. Empty = no sink (B0-S) */
    trace: string;
  };
  /** B1-A prefix freeze */
  cacheStable: { freezeSystem: boolean; freezeTools: boolean; freezeDate: boolean; persistReminders: boolean; instructionDrift: string };
  /** B1-B compaction fork */
  compaction: { fork: boolean; forkMinOutput: number; pruneAtCompaction: boolean };
  /** B1-C stuck detector, B2-V verify gate; `autofix` (deterministic fixers before the model sees check errors) only acts inside the verify gate */
  guard: { stuck: boolean; verify: boolean; autofix: boolean; /** P3-A rejects a `write` that re-sends most of an existing large file (`experimental.astra.rewrite.minLines`, default 80) */ rewrite: boolean };
  /** B2-R routing */
  routing: { enabled: boolean };
  /** P3-D1 production subagent roster: the host declares reviewer/oracle/planner in the sealed config; this flag arms budgets, the concurrency cap and the persisted usage instruction */
  agents: { roster: boolean };
  /** B1-D SSE replay (0 = off) and scoped dispose */
  sse: { replayEvents: number; /** live-code: publish `astra.file.writing` (the decoded text of a file while the model streams its tool call); the host reads the same flag */ toolInputDeltas: boolean };
  dispose: { scoped: boolean };
  /** B1-C `invalid` echo cap (0 = today's behaviour), length escalation, bash timeouts (0 = no clamp) */
  invalid: { echoCapChars: number };
  truncation: { escalate: boolean };
  bash: { maxTimeoutMs: number; defaultTimeoutMs: number };
  /** B2-O OTel-shaped spans: `otel` builds them; `otlpEndpoint` (OTLP/HTTP JSON base URL) and `jsonl` (spans file, or a directory that gets `spans.jsonl`) are the sinks. X5 Kimi cache TTL */
  obs: { otel: boolean; otlpEndpoint: string; jsonl: string };
  cache: { kimiTtl: boolean };
  /** P3-A multi-op tools `read_many`, `multiedit`, `write_files` (frozen into the tool list from step 1) */
  tools: { multiOp: boolean; /** P3-B `websearch` + `webfetch` through the host broker; also needs ASTRA_BROKER_URL/TOKEN */ web: boolean; /** P3-B `docs_search` over the offline docs bundle baked into the image (`/opt/docs`) */ docs: boolean; /** P3-C `inspect_preview`: headless-browser text findings from the running preview */ inspectPreview: boolean; /** P3-C `find_image` through the host broker (needs a host image provider) */ findImage: boolean; /** doc 36: bash refuses a scan that starts at `/` and `inspect_preview` returns at once when no dev server listens. ON by default; the parity rig pins it off */ failFast: boolean; /** doc 42 "Build turn": bash's permission scan follows a `cd` inside one command (`cd /app/backend/src && ... ; cd ..` was scanned against the call's own directory and denied after a 52 s write). Off by default */ cdTrack: boolean };
  /** P3-C `vision_critique`: a host-side vision model critiques a preview screenshot, max 2 rounds per turn; also needs the broker and ASTRA_VISION_PROVIDER on the host */
  critic: { vision: boolean };
  /** P3-A one persisted batching nudge per session */
  prompt: { batchNudge: boolean };
  /** P3-D `acceptance`: the host's brief-derived checklist, checked at the stop point beside `guard.verify` (needs `guard.verify`) */
  verify: { acceptance: boolean };
  /** P3-D `gatesInSession`: the host's cheap deterministic gates run as commands at the stop point (needs `guard.verify`) */
  pipeline: {
    gatesInSession: boolean;
    /** P3-E host-only: overlap independent post-turn gates (the dual mobile build check beside the web gates) */
    overlapGates: boolean;
    /** P3-E host-only: dual web+mobile lanes build concurrently behind a frozen API contract */
    parallelLanes: boolean;
    /** host-only: an app with a backend builds in two lanes (DATA and SCREENS) behind a frozen contract; also adds the lane agents to the sealed config */
    appLanes: boolean;
    /** O2 host-only (docs/astra-rebuild/24): the host fans the build out to parallel workers per build type; needs `orchestration.plan`, `orchestration.fork` and the three `cacheStable` flags. One boolean per type because a list cannot survive the comma-list encoding */
    fanout: { web: boolean; mobile: boolean; dual: boolean; figma: boolean; workerCap: number; minUnits: number; minTokens: number };
    /** O2 host-only: log the end-to-end phase timeline (`gen.phase`) even without fan-out, so a single-agent control arm is timed the same way */
    phaseTiming: boolean;
  };
  /** P3-E host-only: an unanswered data-intent question resolves to ui_only instead of the recommended database */
  questions: { safeDefault: boolean };
  /** P3-D host-only flags (the host reads them from the same ASTRA_FEATURES); declared so the container does not report them as unknown */
  skills: { preselect: boolean };
  refine: { manifest: boolean };
  /** ADR-0068 generation security (host-side flags, src/services/security/config.ts): baseline overlay, SECURITY.md, scan mode (off|shadow|enforce), in-session check, runtime scenarios, report, publish block, owner privacy tools */
  security: { templates: boolean; rules: boolean; mode: string; jurisdiction: string; repairSeconds: number; sso: boolean; inSession: boolean; runtime: boolean; report: boolean; publishBlock: boolean; privacyTools: boolean };
  /**
   * O1 parallel orchestration harness primitives (docs/astra-rebuild/24). `plan` arms the `submit_plan` tool and `PUT /session/:id/workplan`;
   * `fork` arms `POST /session/:id/fork`, `/fork/run` and `/fork/join`. Both also need `cacheStable.freezeSystem`, `freezeTools` and
   * `persistReminders` (a fork that is not a byte extension of its parent bills the prefix cold), else they refuse to arm and say why.
   * `maxWorkers` caps concurrent workers (ceiling 6), `launchDelayMs` waits before the workers start, `minCacheHit` (0..1) is the first
   * worker's first-step prompt cache share below which the fan-out is marked degraded. Reasoning/effort is never a worker knob.
   */
  orchestration: { plan: boolean; fork: boolean; maxWorkers: number; launchDelayMs: number; minCacheHit: number };
  /** model-visible text: `legacy` (carried over, default) or `astra-v1` (clean-room rewrite, docs/astra-rebuild/15-prompt-rewrite.md) */
  prompts: { set: string };
  /** the untouched `experimental.astra` object (before the env overrides), for per-module blocks */
  raw: Record<string, unknown>;
}

type Defaults = Omit<Features, 'raw'>;

export const FEATURE_DEFAULTS: Defaults = {
  telemetry: { enabled: false, trace: '' },
  cacheStable: { freezeSystem: false, freezeTools: false, freezeDate: false, persistReminders: false, instructionDrift: 'reminder' },
  compaction: { fork: false, forkMinOutput: 4000, pruneAtCompaction: false },
  guard: { stuck: false, verify: false, autofix: false, rewrite: false },
  routing: { enabled: false },
  agents: { roster: false },
  sse: { replayEvents: 0, toolInputDeltas: false },
  dispose: { scoped: false },
  invalid: { echoCapChars: 0 },
  truncation: { escalate: false },
  bash: { maxTimeoutMs: 0, defaultTimeoutMs: 120_000 },
  obs: { otel: false, otlpEndpoint: '', jsonl: '' },
  cache: { kimiTtl: false },
  prompts: { set: 'legacy' },
  orchestration: { plan: false, fork: false, maxWorkers: 3, launchDelayMs: 0, minCacheHit: 0.6 },
  tools: { multiOp: false, web: false, docs: false, inspectPreview: false, findImage: false, failFast: true, cdTrack: false },
  critic: { vision: false },
  prompt: { batchNudge: false },
  verify: { acceptance: false },
  pipeline: { gatesInSession: false, overlapGates: false, parallelLanes: false, appLanes: false, fanout: { web: false, mobile: false, dual: false, figma: false, workerCap: 4, minUnits: 2, minTokens: 10000 }, phaseTiming: false },
  questions: { safeDefault: false },
  skills: { preselect: false },
  refine: { manifest: false },
  // ADR-0068 default ON for customers (owner decision 2026-10-20); the host reads the same defaults in src/services/security/config.ts. inSession has no consumer and stays off; sso is ON too since the owner's settings reach the app (src/services/security/sso-apply.ts).
  security: { templates: true, rules: true, mode: 'enforce', jurisdiction: 'india', repairSeconds: 300, sso: true, inSession: false, runtime: true, report: true, publishBlock: true, privacyTools: true },
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Env text to a nested override object; a leaf is coerced by the type of its default. */
export function parseFeatureEnv(text: string | undefined): Record<string, unknown> {
  const trimmed = text?.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  const out: Record<string, unknown> = {};
  for (const entry of trimmed.split(',')) {
    const [path, ...rest] = entry.trim().split('=');
    if (!path) continue;
    const value = rest.length ? rest.join('=') : 'true';
    const keys = path.split('.');
    let target = out;
    for (const key of keys.slice(0, -1)) target = (target[key] = isRecord(target[key]) ? target[key] : {}) as Record<string, unknown>;
    target[keys[keys.length - 1] as string] = value;
  }
  return out;
}

function coerce(value: unknown, like: unknown): unknown {
  if (typeof like === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string' && ['true', '1', 'on'].includes(value.toLowerCase())) return true;
    if (typeof value === 'string' && ['false', '0', 'off', ''].includes(value.toLowerCase())) return false;
    return undefined;
  }
  if (typeof like === 'number') {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
  }
  return typeof value === 'string' ? value : undefined;
}

function overlay(target: Record<string, unknown>, source: unknown, path: string, onIgnored?: (path: string) => void): void {
  if (!isRecord(source)) return;
  for (const [key, value] of Object.entries(source)) {
    const here = path ? `${path}.${key}` : key;
    if (!(key in target)) {
      onIgnored?.(here);
      continue;
    }
    const current = target[key];
    if (isRecord(current)) {
      if (isRecord(value)) overlay(current, value, here, onIgnored);
      else onIgnored?.(here);
      continue;
    }
    const next = coerce(value, current);
    if (next === undefined) onIgnored?.(here);
    else target[key] = next;
  }
}

/** All flags for one directory instance. `experimental` is the sealed config's `experimental` value (opaque there). */
export function resolveFeatures(input: { experimental?: unknown; envValue?: string | undefined; onIgnored?: (path: string) => void }): Features {
  const merged = structuredClone(FEATURE_DEFAULTS) as unknown as Record<string, unknown>;
  const block = isRecord(input.experimental) && isRecord(input.experimental['astra']) ? input.experimental['astra'] : {};
  // the config block also carries per-module blocks (verify, routing policy, budget) that modules parse from `raw`, so only the env reports typos
  overlay(merged, block, '');
  overlay(merged, parseFeatureEnv(input.envValue), '', input.onIgnored);
  return { ...(merged as unknown as Defaults), raw: block };
}

/** Why `orchestration.plan` / `.fork` cannot arm with these flags (empty = armed). One resolver so a dead combination is refused loudly, not half-armed. */
export function orchestrationBlockers(features: Features, need: 'plan' | 'fork'): string[] {
  const out: string[] = [];
  if (!features.orchestration[need]) out.push(`orchestration.${need} is off`);
  if (need === 'fork' && !features.orchestration.plan) out.push('orchestration.fork needs orchestration.plan');
  for (const flag of ['freezeSystem', 'freezeTools', 'persistReminders'] as const) {
    if (!features.cacheStable[flag]) out.push(`orchestration needs cacheStable.${flag}`);
  }
  return out;
}
