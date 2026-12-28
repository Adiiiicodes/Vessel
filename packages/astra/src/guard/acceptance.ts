// P3-D host checks in the warm session: the brief-derived acceptance checklist (docs/astra-rebuild/18 C13, flag `verify.acceptance`)
// and the host's cheap deterministic gates run as commands (O7, flag `pipeline.gatesInSession`).
//
// TRANSPORT. Both are per-generation, but the sealed config is written when the container is created, before any brief exists. So the
// host appends ONE block to the first user message of the build turn:
//
//   <astra_host_checks>{"v":1,"acceptance":[...probes],"checks":[{"name","cmd","timeoutMs"}]}</astra_host_checks>
//
// and the stop hook (builtin/acceptance.ts) reads it back from the stored history. The model cannot edit its own history, so it cannot
// self-certify or weaken the list (a file in the workspace could be rewritten); the block is scoped to the turn it arrived in (only the
// LATEST non-synthetic user message counts, so a later refine or repair turn in the same session enforces nothing stale); and it needs
// no file permissions, cleanup or extra transport. The LAST block in the message wins: the host appends its block last, so a brief that
// happens to contain the tag cannot shadow it.
//
// PROBES are data, interpreted here with node:fs (no shell, so identical on every platform): file exists, route exists, forbidden text
// absent, forms submit somewhere. Anything the host cannot state as one of these is not a probe. `checks` are shell commands the host
// built from its own gate scripts; they run through the same runner as the verify checks and fail with a non-zero exit.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { MessageWithParts } from '../store/index.js';

export const HOST_CHECKS_TAG = 'astra_host_checks';

export type Probe =
  | { kind: 'file'; paths: string[]; label: string }
  | { kind: 'route'; route: string; /** `next` (default): only page/route files serve a URL; `expo`: any file under app/ (expo-router) */ style?: 'next' | 'expo'; label: string }
  | { kind: 'forbid'; pattern: string; flags?: string; dirs: string[]; label: string }
  /** the inverse of `forbid`: at least one source file under `dirs` must match (a capability the brief asked for is wired in) */
  | { kind: 'require'; pattern: string; flags?: string; dirs: string[]; label: string }
  | { kind: 'forms'; dirs: string[]; label: string };

export interface HostCheck {
  name: string;
  cmd: string;
  timeoutMs: number;
}

export interface HostChecks {
  acceptance: Probe[];
  checks: HostCheck[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

/** One probe from untrusted JSON, or undefined (malformed probes are dropped, never guessed at). */
export function parseProbe(value: unknown): Probe | undefined {
  if (!isRecord(value) || typeof value['label'] !== 'string') return undefined;
  const label = value['label'].slice(0, 200);
  switch (value['kind']) {
    case 'file': {
      const paths = strings(value['paths']).slice(0, 8);
      return paths.length > 0 ? { kind: 'file', paths, label } : undefined;
    }
    case 'route':
      return typeof value['route'] === 'string' && value['route'].startsWith('/') ? { kind: 'route', route: value['route'].slice(0, 120), ...(value['style'] === 'expo' ? { style: 'expo' as const } : {}), label } : undefined;
    case 'forbid':
    case 'require': {
      const dirs = strings(value['dirs']).slice(0, 8);
      if (typeof value['pattern'] !== 'string' || dirs.length === 0) return undefined;
      const flags = typeof value['flags'] === 'string' ? value['flags'].replace(/[^imsu]/g, '') : '';
      try {
        new RegExp(value['pattern'], flags);
      } catch {
        return undefined;
      }
      const kind = value['kind'] === 'require' ? 'require' : 'forbid';
      return { kind, pattern: value['pattern'], ...(flags ? { flags } : {}), dirs, label };
    }
    case 'forms': {
      const dirs = strings(value['dirs']).slice(0, 8);
      return dirs.length > 0 ? { kind: 'forms', dirs, label } : undefined;
    }
    default:
      return undefined;
  }
}

const MAX_CHECKS = 6;
const MAX_CHECK_MS = 20_000;

/** The block the host put in a user message; the last one wins. Undefined = none / not parseable. */
export function parseHostChecks(text: string): HostChecks | undefined {
  const open = `<${HOST_CHECKS_TAG}>`;
  const start = text.lastIndexOf(open);
  if (start < 0) return undefined;
  const end = text.indexOf(`</${HOST_CHECKS_TAG}>`, start);
  if (end < 0) return undefined;
  try {
    const value: unknown = JSON.parse(text.slice(start + open.length, end).trim());
    if (!isRecord(value) || value['v'] !== 1) return undefined;
    const acceptance = (Array.isArray(value['acceptance']) ? value['acceptance'] : []).map(parseProbe).filter((p): p is Probe => p !== undefined).slice(0, 24);
    const checks = (Array.isArray(value['checks']) ? value['checks'] : [])
      .flatMap((c): HostCheck[] => {
        if (!isRecord(c) || typeof c['name'] !== 'string' || typeof c['cmd'] !== 'string') return [];
        const ms = typeof c['timeoutMs'] === 'number' && Number.isFinite(c['timeoutMs']) && c['timeoutMs'] > 0 ? c['timeoutMs'] : MAX_CHECK_MS;
        return [{ name: c['name'].slice(0, 60), cmd: c['cmd'], timeoutMs: Math.min(ms, MAX_CHECK_MS) }];
      })
      .slice(0, MAX_CHECKS);
    return acceptance.length + checks.length > 0 ? { acceptance, checks } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The host's own "you were cut off, carry on" message (controller/session.ts TRUNCATION_CONTINUE_PROMPT). It is the same turn, sent as a
 * new user message, so the checks of the message before it still apply; any other later message is a new turn and enforces nothing
 * stale. Pinned against session.ts by the host test, so a rewording there fails a test instead of silently disarming this.
 */
export const TRUNCATION_CONTINUATION_MARKER = 'hit the output limit and was cut off';

/** What a block says for THIS turn: parsed from the latest real (non-synthetic) user message (looking past truncation continuations), or undefined. */
function ofThisTurn<T>(messages: readonly MessageWithParts[], parse: (text: string) => T | undefined): T | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.info.role !== 'user') continue;
    const texts = message.parts.filter((p) => p.type === 'text' && p.synthetic !== true).map((p) => (p as { text: string }).text);
    if (texts.length === 0) continue; // a synthetic hook message: look further back
    const text = texts.join('\n');
    const found = parse(text);
    if (found || !text.includes(TRUNCATION_CONTINUATION_MARKER)) return found;
  }
  return undefined;
}

/** The checks for THIS turn: the block in the latest real (non-synthetic) user message (looking past truncation continuations), or none. */
export function hostChecksOf(messages: readonly MessageWithParts[]): HostChecks | undefined {
  return ofThisTurn(messages, parseHostChecks);
}

// ---- the verify plan ------------------------------------------------------------------------------------------------------------
//
// A second, separate block, because the last `astra_host_checks` block in a message wins and a verify-only block would shadow the
// acceptance list a build turn carries. It narrows WHICH of the configured verify checks the stop gate runs this turn:
//
//   <astra_verify_plan>{"v":1,"only":["typecheck"]}</astra_verify_plan>
//
// The lean pipeline (doc 42) runs its own type check and page sweep after the turn, so the in-turn `build:verify` (a full `next build`,
// about 140 s) bought nothing. Scoped to its turn exactly like the host checks: a later turn with no block runs every check.
export const VERIFY_PLAN_TAG = 'astra_verify_plan';

export interface VerifyPlan {
  only: string[];
}

export function parseVerifyPlan(text: string): VerifyPlan | undefined {
  const open = `<${VERIFY_PLAN_TAG}>`;
  const start = text.lastIndexOf(open);
  if (start < 0) return undefined;
  const end = text.indexOf(`</${VERIFY_PLAN_TAG}>`, start);
  if (end < 0) return undefined;
  try {
    const value: unknown = JSON.parse(text.slice(start + open.length, end).trim());
    if (!isRecord(value) || value['v'] !== 1) return undefined;
    const only = strings(value['only']).map((name) => name.slice(0, 60)).slice(0, 8);
    return only.length > 0 ? { only } : undefined;
  } catch {
    return undefined;
  }
}

export function verifyPlanOf(messages: readonly MessageWithParts[]): VerifyPlan | undefined {
  return ofThisTurn(messages, parseVerifyPlan);
}

// ---- the interpreter -------------------------------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', '.next', '.next-verify', '.expo', '.git', 'dist', 'build', 'web-build', '.astra']);
const SOURCE = /\.(tsx?|jsx?|mjs|cjs|mdx?|json)$/;
const MAX_FILES = 2000;
const MAX_BYTES = 300_000;

function* walk(root: string, base: string, budget = { files: MAX_FILES }): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(path.join(root, base)).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name) || budget.files <= 0) continue;
    const rel = base ? `${base}/${name}` : name;
    let isDir: boolean;
    try {
      isDir = statSync(path.join(root, rel)).isDirectory();
    } catch {
      continue;
    }
    if (isDir) yield* walk(root, rel, budget);
    else {
      budget.files--;
      yield rel;
    }
  }
}

const exists = (cwd: string, rel: string): boolean => {
  try {
    statSync(path.join(cwd, rel));
    return true;
  } catch {
    return false;
  }
};
const readText = (cwd: string, rel: string): string => {
  try {
    return readFileSync(path.join(cwd, rel), 'utf8').slice(0, MAX_BYTES);
  } catch {
    return '';
  }
};

/**
 * `app/(shop)/pricing/page.tsx` -> `/pricing`, `app/page.tsx` -> `/` (Next: only `page` and `route` files serve a URL, so `app/layout.tsx`
 * and `app/about.tsx` are not routes). Expo router (`style: 'expo'`): `app/about.tsx` -> `/about`, `app/(tabs)/index.tsx` -> `/`; `_layout`
 * and `+not-found` are not routes.
 */
export function routeOfFile(file: string, style: 'next' | 'expo' = 'next'): string | undefined {
  const m = /^(?:src\/)?app\/(.*)\.(?:tsx?|jsx?)$/.exec(file);
  if (!m) return undefined;
  const parts = m[1]!.split('/').filter((s) => s !== '' && !(s.startsWith('(') && s.endsWith(')')));
  const last = parts[parts.length - 1] ?? '';
  if (style === 'next') {
    if (last !== 'page' && last !== 'route') return undefined;
    parts.pop();
  } else if (last.startsWith('_') || last.startsWith('+')) return undefined;
  else if (last === 'index') parts.pop();
  return `/${parts.join('/')}`;
}

// positive evidence that a submit goes somewhere, and signals that it only pretends to
const SUBMITS = /\bfetch\(|\baxios\b|\.post\(|\.insert\(|\bmutate(Async)?\(|['"]use server['"]|\buseActionState\b|\buseFormState\b|\bformAction\b|\baction=\{|\baction=["']|from ['"][^'"]*actions?['"]|localStorage\.setItem|AsyncStorage\.setItem|createLocalCollection|\/api\/|\bsupabase\b|\bsendBeacon\(|\bonSubmit\s*[,}]|\bprops\.onSubmit\b/;
const PRETENDS = /\bconsole\.log\(|\bsetTimeout\(|\balert\(/;

/** A form file that submits nowhere: no handler at all, or only pretend signals (log, timer, alert) and no evidence of a real call. */
export function formProblem(source: string): string | undefined {
  if (!/<form\b/.test(source)) return undefined;
  const handled = /\bonSubmit\s*=|\baction\s*=/.test(source);
  if (!handled) return 'has a <form> with no onSubmit or action';
  if (!SUBMITS.test(source) && PRETENDS.test(source)) return 'submits to a console.log/timer/alert instead of a real request';
  return undefined;
}

export async function runProbe(probe: Probe, cwd: string): Promise<string | undefined> {
  switch (probe.kind) {
    case 'file':
      return probe.paths.some((p) => exists(cwd, p)) ? undefined : `${probe.label} (none of ${probe.paths.join(', ')} exists)`;
    case 'route': {
      const want = probe.route.replace(/\/+$/, '') || '/';
      for (const dir of ['app', 'src/app']) for (const file of walk(cwd, dir)) if (routeOfFile(file, probe.style) === want) return undefined;
      return `${probe.label} (no page or route file serves ${want})`;
    }
    case 'forbid': {
      const re = new RegExp(probe.pattern, probe.flags);
      const hits: string[] = [];
      for (const dir of probe.dirs) {
        for (const file of walk(cwd, dir)) {
          if (!SOURCE.test(file) || hits.length >= 3) continue;
          if (re.test(readText(cwd, file))) hits.push(file);
        }
      }
      return hits.length > 0 ? `${probe.label} (found in ${hits.join(', ')})` : undefined;
    }
    case 'require': {
      const re = new RegExp(probe.pattern, probe.flags);
      for (const dir of probe.dirs) for (const file of walk(cwd, dir)) if (SOURCE.test(file) && re.test(readText(cwd, file))) return undefined;
      return `${probe.label} (no file under ${probe.dirs.join(', ')} does it yet)`;
    }
    case 'forms': {
      const bad: string[] = [];
      for (const dir of probe.dirs) {
        for (const file of walk(cwd, dir)) {
          if (!/\.(tsx|jsx)$/.test(file) || file.includes('components/ui/') || bad.length >= 3) continue;
          const problem = formProblem(readText(cwd, file));
          if (problem) bad.push(`${file} ${problem}`);
        }
      }
      return bad.length > 0 ? `${probe.label}: ${bad.join('; ')}` : undefined;
    }
  }
}

/** The unmet items, in probe order. A probe that throws is skipped (a broken probe must not hold the turn hostage). */
export async function runProbes(probes: readonly Probe[], cwd: string): Promise<string[]> {
  const unmet: string[] = [];
  for (const probe of probes) {
    try {
      const result = await runProbe(probe, cwd);
      if (result) unmet.push(result);
    } catch {
      /* skipped */
    }
  }
  return unmet;
}
