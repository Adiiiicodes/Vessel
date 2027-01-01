// Three defects that compile, build and render — and that a model writes often.
//
//   nested-form             a <form> lexically inside another <form>. The
//                           browser drops the inner tag, so submitting the
//                           inner operation submits the OUTER one (a real
//                           case: a stock adjustment overwrote the whole
//                           product), and React reports a hydration error.
//   unguarded-action-result `const r = await save(v); if (!r.ok) …` with
//                           nothing proving `r` is an object. The production
//                           failure behind it: a Server Action fell through one
//                           path and resolved undefined. The page built,
//                           rendered and passed the smoke probe; the first
//                           real submit crashed.
//   unicode-escape          a literal `·` in JSX text or a JSX attribute
//                           string, where no escape is decoded: the page shows
//                           the six characters.
//
// None of them is visible to `tsc` or to a page request, so they are read from
// the source: ONE exec, a small Node program inside the container, nothing
// copied to the host. It is deliberately narrow and deterministic — a false
// positive spends a repair on working code.
//
// THE PARSER IS THE WORKSPACE'S OWN `typescript`. Nesting cannot be read with a
// regex (a form in a callback, behind a portal component, in a prop is not
// nested), and this service does not ship `typescript` at runtime. So the two
// JSX checks need `<workDir>/node_modules/typescript`; without it they report
// `skipped` with that reason, while the await/.ok scan — a regex — still runs.
// That module is tenant-controlled, which is fine for what it is used for: it
// runs as the workspace user inside the tenant's container, like their own
// `npm run typecheck`, and its output is parsed here as bounded, validated JSON.

import {
  failed,
  passed,
  skipped,
  truncate,
  type Finding,
  type Gate,
  type GateContext,
  type GateResult,
  type GateStatus,
} from './gate.js';
import type { VerificationRecipe } from '../stack-detector.js';

export type SourceCheckId = 'nested-form' | 'unguarded-action-result' | 'unicode-escape';
export const SOURCE_CHECK_IDS: readonly SourceCheckId[] = [
  'nested-form',
  'unguarded-action-result',
  'unicode-escape',
];

const MARKER = '@@VESSEL_SOURCE_CHECKS@@';

/** Findings kept per check. Naming a dozen sites is enough to act on. */
const MAX_PER_CHECK = 12;

/**
 * The scan. Dependency-free CommonJS, shipped base64 so no quoting survives the
 * shell. Bounded by file count, file size and its own wall clock; anything it
 * could not read sets `inconclusive` rather than guessing.
 */
const SCAN_SOURCE = String.raw`
const fs = require('fs'), path = require('path');
const root = process.argv[1];
const IGNORED = new Set(['node_modules', '.git', '.next', '.next-verify', '.astra-engine', '.astra', '.opencode', 'dist', 'build', 'coverage', '.expo']);
const MAX_FILES = 1500, MAX_FILE_BYTES = 393216, MAX_PER_CHECK = ${MAX_PER_CHECK}, DEADLINE = Date.now() + 20000;
const out = { ast: false, inconclusive: false, files: 0, nestedForm: [], actionResult: [], unicodeEscape: [] };
let ts = null;
try { ts = require(path.join(root, 'node_modules', 'typescript')); out.ast = typeof ts.createSourceFile === 'function'; } catch (e) {}
if (!out.ast) ts = null;
const push = (list, item) => { if (list.length < MAX_PER_CHECK) list.push(item); };

// Is the awaited call one that resolves to a Response (whose .ok needs no guard)?
function fetchResponse(text, offset) {
  const expression = text.slice(offset);
  const call = /^\s*((?:[A-Za-z_$][\w$]*\s*\.\s*)*)([A-Za-z_$][\w$]*)\s*\(/.exec(expression);
  if (!call) return false;
  const owner = call[1].replace(/[\s.]/g, ''), name = call[2];
  const bare = name === 'fetch' && !owner;
  // A fetch WRAPPER (apiFetch, authFetch, api.fetch, fetchWithAuth) hands back fetch's Response. Reporting those sent the model
  // rewriting working code on every turn. A name that only STARTS with fetch (fetchUser) is a data function and stays checked.
  if (!bare && !/^(?:globalThis|window|self)$/.test(owner) && !/fetch$/i.test(name) && !/^fetchWith/.test(name)) return false;
  // A user-defined or imported fetch can itself be a Server Action; only the unshadowed browser global has Response semantics.
  if (bare && /\b(?:const|let|var|function|class)\s+fetch\b|\bimport\s+(?:fetch\b|[^;\n]*\{[^}]*\bfetch\b)|\bfunction\s*\w*\s*\([^)]*\bfetch\b|\([^)]*\bfetch\b[^)]*\)\s*=>|\bfetch\s*=>/.test(text)) return false;
  let depth = 1, quote = null, escaped = false, index = call[0].length;
  for (; index < expression.length && depth; index++) {
    const char = expression[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === '\x60') quote = char;
    else if (char === '(') depth++;
    else if (char === ')') depth--;
  }
  if (depth) return false;
  // .then/.catch/.json can turn the Response into an unchecked object.
  return !/^\s*(?:\.|\?|&&|\|\|)/.test(expression.slice(index));
}

// A regex and not the parser on purpose: the await and the dereference sit on different lines, and this must run without typescript.
function actionResults(file, text) {
  const awaited = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*await\b/g;
  let match;
  while ((match = awaited.exec(text))) {
    const name = match[1];
    if (fetchResponse(text, awaited.lastIndex)) continue;
    const escaped = name.replace(/[$]/g, '\\$&');
    let tail = text.slice(awaited.lastIndex, awaited.lastIndex + 1200);
    // The name declared again is another variable: without this cut, a result that never reads .ok was reported
    // because the NEXT function reused the name for a native fetch.
    const again = new RegExp('\\b(?:const|let|var)\\s+' + escaped + '(?![\\w$])').exec(tail);
    if (again) tail = tail.slice(0, again.index);
    // Used as a Response: whatever produced it, this is not an action result.
    if (new RegExp('\\b' + escaped + '\\.(?:(?:json|text|blob|arrayBuffer|formData)\\s*\\(|status\\b|statusText\\b|headers\\b)').test(tail)) continue;
    const direct = new RegExp('(?:!|\\b)' + escaped + '\\.ok\\b').exec(tail);
    if (!direct) continue;
    const before = tail.slice(0, direct.index);
    const guarded =
      new RegExp('!' + escaped + '\\b').test(before) ||
      new RegExp(escaped + '\\s*==?=\\s*null').test(before) ||
      new RegExp('\\b(?:isActionResult|readActionResult)\\s*\\(\\s*' + escaped + '\\s*\\)').test(before) ||
      new RegExp('typeof\\s+' + escaped + '\\s*===?\\s*[\\\"\\\']object[\\\"\\\']').test(before) ||
      new RegExp(escaped + '\\?\\.ok\\b').test(tail);
    if (guarded) continue;
    push(out.actionResult, { file, line: text.slice(0, awaited.lastIndex + direct.index).split('\n').length, variable: name });
  }
}

function visibleEscape(raw) {
  const re = /\\u([0-9a-fA-F]{4})/g;
  let m;
  while ((m = re.exec(raw))) {
    const c = parseInt(m[1], 16);
    // Control characters and the two line separators are left alone, as the autofix leaves them.
    if (c >= 0xa0 && c !== 0x2028 && c !== 0x2029) return { text: m[0], index: m.index };
  }
  return null;
}

function jsxChecks(file, text, kind) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  if (source.parseDiagnostics && source.parseDiagnostics.length) { out.inconclusive = true; return; }
  const lineOf = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const tag = (n) => ts.isJsxElement(n) ? n.openingElement.tagName : ts.isJsxSelfClosingElement(n) ? n.tagName : null;
  const isForm = (n) => { const t = tag(n); return !!t && ts.isIdentifier(t) && t.text === 'form'; };
  const visit = (node) => {
    if (isForm(node)) {
      for (let parent = node.parent; parent; parent = parent.parent) {
        // Conservative: a form in a callback, a call argument or a prop is rendered somewhere this cannot see,
        // and a component in between (a Dialog) can portal its children out of the outer form.
        if (ts.isFunctionLike(parent) || ts.isCallExpression(parent) || ts.isJsxAttribute(parent)) break;
        const name = tag(parent);
        if (name && !(ts.isIdentifier(name) && /^[a-z]/.test(name.text))) break;
        if (isForm(parent)) { push(out.nestedForm, { file, line: lineOf(node.getStart(source)), outerLine: lineOf(parent.getStart(source)) }); break; }
      }
    }
    let target = null;
    if (ts.isJsxText(node)) target = node;
    else if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) target = node.initializer;
    if (target) {
      const hit = visibleEscape(target.getText(source));
      if (hit) push(out.unicodeEscape, { file, line: lineOf(target.getStart(source) + hit.index), escape: hit.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch (e) { out.inconclusive = true; return; }
  for (const entry of entries) {
    if (IGNORED.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walk(full); continue; }
    if (!entry.isFile() || !/\.(?:tsx|jsx|js)$/.test(entry.name) || /\.(?:test|spec|stories|config|min)\.[jt]sx?$/.test(entry.name)) continue;
    if (out.files >= MAX_FILES || Date.now() > DEADLINE) { out.inconclusive = true; return; }
    let text;
    try {
      if (fs.statSync(full).size > MAX_FILE_BYTES) { out.inconclusive = true; continue; }
      text = fs.readFileSync(full, 'utf8');
    } catch (e) { out.inconclusive = true; continue; }
    out.files++;
    const file = path.relative(root, full).split(path.sep).join('/');
    if (/\.[jt]sx$/.test(entry.name)) actionResults(file, text);
    // Parsing is the expensive half: only a file that can contain either defect is parsed.
    if (ts && (text.indexOf('<form') >= 0 || text.indexOf('\\u') >= 0)) {
      try { jsxChecks(file, text, entry.name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JSX); } catch (e) { out.inconclusive = true; }
    }
  }
}
try { if (fs.lstatSync(root).isSymbolicLink()) out.inconclusive = true; else walk(root); } catch (e) { out.inconclusive = true; }
console.log(${JSON.stringify(MARKER)} + JSON.stringify(out));
`;

/** One exec: scan `workDir`'s source and print one marked JSON line. Read-only. */
export function sourceChecksCommand(workDir: string): string {
  const encoded = Buffer.from(SCAN_SOURCE, 'utf8').toString('base64');
  return `node -e "eval(Buffer.from('${encoded}','base64').toString())" '${workDir.replace(/'/g, `'\\''`)}'`;
}

export interface SourceScan {
  /** The workspace's `typescript` loaded, so the two JSX checks ran. */
  ast: boolean;
  /** Something could not be read or parsed: the absence of a finding is weaker than usual. */
  inconclusive: boolean;
  files: number;
  nestedForm: Array<{ file: string; line: number; outerLine: number }>;
  actionResult: Array<{ file: string; line: number; variable: string }>;
  unicodeEscape: Array<{ file: string; line: number; escape: string }>;
}

const safeFile = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 300 && !v.startsWith('/') && !/[\\:\n]/.test(v) && !v.split('/').includes('..');
const lineNo = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

/**
 * Read the scan's one line. `null` when it is absent or malformed — the scan
 * did not run, which is a skip and never a manufactured pass or finding.
 *
 * The line is written by a process inside the tenant's container, so every
 * field is checked before it is trusted with a place in a prompt.
 */
export function parseSourceScan(raw: string): SourceScan | null {
  const line = raw.split('\n').find((l) => l.startsWith(MARKER));
  if (!line) return null;
  try {
    const p = JSON.parse(line.slice(MARKER.length)) as Record<string, unknown>;
    const rows = (key: string): Array<Record<string, unknown>> => {
      const v = p[key];
      if (!Array.isArray(v)) throw new Error('not a list');
      return (v as Array<Record<string, unknown>>)
        .filter((r) => r !== null && typeof r === 'object' && safeFile(r['file']) && lineNo(r['line']))
        .slice(0, MAX_PER_CHECK);
    };
    return {
      ast: p['ast'] === true,
      inconclusive: p['inconclusive'] === true,
      files: Number(p['files']) || 0,
      nestedForm: rows('nestedForm')
        .filter((r) => lineNo(r['outerLine']))
        .map((r) => ({ file: r['file'] as string, line: r['line'] as number, outerLine: r['outerLine'] as number })),
      actionResult: rows('actionResult')
        .filter((r) => typeof r['variable'] === 'string' && /^[A-Za-z_$][\w$]{0,60}$/.test(r['variable']))
        .map((r) => ({ file: r['file'] as string, line: r['line'] as number, variable: r['variable'] as string })),
      unicodeEscape: rows('unicodeEscape')
        .filter((r) => typeof r['escape'] === 'string' && /^\\u[0-9a-fA-F]{4}$/.test(r['escape']))
        .map((r) => ({ file: r['file'] as string, line: r['line'] as number, escape: r['escape'] as string })),
    };
  } catch {
    return null;
  }
}

const finding = (file: string, line: number, text: string): Finding => {
  const message = truncate(text);
  return { gate: 'lint', file, line, message, raw: `${file}:${line} ${message}` };
};

/** The scan as findings, per check. Pure. The wording tells the model what NOT to do, which is where these repairs go wrong. */
export function sourceFindings(scan: SourceScan): Record<SourceCheckId, Finding[]> {
  return {
    'nested-form': scan.nestedForm.map((f) =>
      finding(
        f.file,
        f.line,
        `This <form> is nested inside the <form> at line ${f.outerLine}. The browser drops the inner tag, so ` +
          'submitting the inner operation submits the outer one. Make them sibling forms or use explicit ' +
          'non-submit buttons. Keep every existing operation — do not delete one to silence this.',
      ),
    ),
    'unguarded-action-result': scan.actionResult.map((f) =>
      finding(
        f.file,
        f.line,
        `${f.variable}.ok is read without checking the awaited Server Action/API result is an object; one path ` +
          'that returns undefined crashes the first real submit. Make every non-redirect path of the producer ' +
          'return { ok: true } or { ok: false, error }, and treat a missing result here as an error before ' +
          'reading .ok. Optional chaining alone is not the fix.',
      ),
    ),
    'unicode-escape': scan.unicodeEscape.map((f) =>
      finding(
        f.file,
        f.line,
        `The literal escape ${f.escape} is in JSX text or a JSX attribute string, where escapes are not decoded: ` +
          'the page shows those six characters. Write the character itself.',
      ),
    ),
  };
}

export interface SourceCheckOutcome {
  status: GateStatus;
  findings: Finding[];
  /** Set on `skipped`. */
  reason?: string | undefined;
}

export interface SourceChecksResult extends GateResult {
  /** The same verdict, per check — a caller that reports them separately reads this. */
  checks: Record<SourceCheckId, SourceCheckOutcome>;
  inconclusive: boolean;
}

const NO_TYPESCRIPT = 'typescript is not installed in the workspace, so its JSX could not be parsed';

function allSkipped(reason: string, kind: 'error' | 'harness', durationMs: number): SourceChecksResult {
  const one: SourceCheckOutcome = { status: 'skipped', findings: [], reason };
  return {
    ...skipped(reason, kind, durationMs),
    checks: { 'nested-form': one, 'unguarded-action-result': one, 'unicode-escape': one },
    inconclusive: true,
  };
}

/** Run the scan and report each check's own outcome beside the combined one. Never throws. */
export async function runSourceChecks(ctx: Pick<GateContext, 'exec' | 'workDir'>): Promise<SourceChecksResult> {
  const started = Date.now();
  const took = (): number => Date.now() - started;
  let raw: string;
  try {
    raw = await ctx.exec(sourceChecksCommand(ctx.workDir));
  } catch {
    return allSkipped('the source scan could not be started', 'error', took());
  }
  const scan = parseSourceScan(raw);
  // No marked line: node is missing, or the program died. Nothing was learned.
  if (!scan) return allSkipped('the source scan produced no result', 'harness', took());

  const found = sourceFindings(scan);
  const outcome = (id: SourceCheckId, ran: boolean): SourceCheckOutcome =>
    !ran
      ? { status: 'skipped', findings: [], reason: NO_TYPESCRIPT }
      : found[id].length > 0
        ? { status: 'failed', findings: found[id] }
        : { status: 'passed', findings: [] };
  const checks: Record<SourceCheckId, SourceCheckOutcome> = {
    'nested-form': outcome('nested-form', scan.ast),
    'unguarded-action-result': outcome('unguarded-action-result', true),
    'unicode-escape': outcome('unicode-escape', scan.ast),
  };
  const all = SOURCE_CHECK_IDS.flatMap((id) => checks[id].findings);
  // Two of three checks not running is not "passed": with nothing found, the
  // combined verdict is the skip, so a caller reading only `status` is not told
  // the JSX was checked when it was not.
  const combined =
    all.length > 0 ? failed(all, took()) : scan.ast ? passed(took()) : skipped(NO_TYPESCRIPT, 'harness', took());
  return {
    ...combined,
    checks,
    inconclusive: scan.inconclusive,
  };
}

/**
 * The three checks as one gate.
 *
 * Its id is `lint` because that is what it is — a static read of the source for
 * known-bad shapes — and `GateId` is a closed union keyed into every recipe.
 * Like `lintGate` it is not in `CLEAN_BUILD_GATES`; a caller asks for it.
 */
export const sourceChecksGate: Gate = {
  id: 'lint',
  /** JSX stacks only. Python has no <form> to nest. */
  applies(recipe: VerificationRecipe): boolean {
    return recipe.stack === 'next' || recipe.stack === 'vite' || recipe.stack === 'expo';
  },
  probe: (ctx) => runSourceChecks(ctx),
};
