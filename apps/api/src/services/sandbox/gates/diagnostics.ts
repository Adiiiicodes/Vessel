// Reading a checker's output: what is a defect, what is a crash, what is noise.
//
// Every function here is pure — string in, string or verdict out — and every one
// of them was written against captured output from a real failure. They live in
// this file rather than in clean-build-gate.ts because the gates now share them:
// the same `tsc` diagnostics come out of a typecheck script, a `next build` and
// a `vite build`, and one parser that has seen all three is worth more than
// three that have each seen one.
//
// `clean-build-gate.ts` re-exports them under their original names, so the tests
// that pin these boundaries — and they are the tests that matter most, because a
// false positive here costs the user a repair turn and real money — keep
// importing them from where they have always been imported from.

/** Cap on one finding's length, so a giant stack trace can't eat a repair prompt. */
export const MAX_FINDING_CHARS = 400;

/** Trim, then cap. Every finding that reaches a prompt goes through this. */
export function truncate(s: string): string {
  const t = s.trim();
  return t.length > MAX_FINDING_CHARS ? `${t.slice(0, MAX_FINDING_CHARS)}…` : t;
}

/**
 * TypeScript diagnostics, one per line: `path(line,col): error TSxxxx: message`.
 * Only real `error` lines are kept — tsc also emits progress and summary
 * chatter, and a "Found 3 errors" line is not itself an actionable finding.
 */
export function parseTypecheckErrors(output: string): string[] {
  const out: string[] = [];
  for (const line of output.split('\n')) {
    const t = line.trim();
    if (!/\berror\s+TS\d+:/.test(t)) continue;
    out.push(truncate(t));
  }
  return out;
}

/**
 * Signatures of a stage that COULD NOT RUN, as opposed to code that does not
 * compile.
 *
 * WHY THIS EXISTS. `npm run typecheck` dying inside Node's own module loader
 * produces output with no `error TSxxxx:` in it. `parseTypecheckErrors`
 * correctly finds nothing, and the fallback then files the raw crash dump as a
 * typecheck FINDING. The repair loop hands that to the model as "the app you
 * just wrote does not build cleanly" — and the model, given a stack trace with
 * no file and no line of its own in it, rewrites `tsconfig.json` and tries
 * again. Production generation d2c13c7d spent 52 minutes and all three attempts
 * exactly that way and shipped the untouched starter template, because the gate
 * ran as root and root cannot follow the astra-owned `/app/node_modules`
 * symlink (`fs.protected_symlinks` + `/app` mode 1777), so `tsc` never started.
 * The exec now runs as the workspace owner — but a gate that reports an
 * infrastructure fault as a code defect will burn the same 52 minutes the next
 * time the sandbox surprises it, so classify it here as well as fix it there.
 *
 * Matched deliberately NARROWLY — on Node/npm/shell harness output, never on a
 * compiler diagnostic — because a false positive is the opposite and worse
 * failure: a genuine defect downgraded to "nothing to report" and shipped.
 */
const HARNESS_FAILURES: ReadonlyArray<{ test: RegExp; label: string }> = [
  {
    // Node could not resolve or realpath the script it was told to run. A
    // permission/layout problem in node_modules, not in the generated source.
    test: /\b(EACCES|EPERM|ELOOP|ENOTDIR):[^\n]*(node_modules|realpath|stat )/i,
    label: 'the workspace node_modules could not be read',
  },
  {
    // This frame appears ONLY while resolving the process ENTRY POINT, i.e. the
    // checker binary itself. A module the app imports fails further down, in
    // `Module._resolveFilename`, and never reaches here.
    test: /at resolveMainPath \(node:internal\//,
    label: 'node could not load the checker binary',
  },
  {
    // `sh: 1: tsc: not found` / `sh: 1: next: Permission denied` — the `.bin`
    // shim is missing or lost its exec bit. Anchored on the SHELL's own prefix
    // (`sh:`, also matched inside `bash:`) so that a diagnostic naming a source
    // file — `app/page.tsx' not found` — cannot be read as a missing binary.
    test: /sh: [^\n]{0,24}\b(tsc|next|vite|expo|tsx|metro): (command )?(not found|Permission denied)\b/,
    label: 'the checker binary was missing or not executable',
  },
  {
    // npm's own failure, not the script's (a script that ran and exited non-zero
    // reports ELIFECYCLE, which is a real result and deliberately not matched).
    test: /npm (ERR!|error)\s+code\s+(EACCES|EPERM|ENOENT)\b/i,
    label: 'npm could not run the script',
  },
];

/**
 * Classify a failed stage's output as a harness failure, or null when it looks
 * like an ordinary failed check. Exported for the unit tests that pin the
 * boundary between the two.
 */
export function detectHarnessFailure(output: string): string | null {
  // Real compiler diagnostics prove the checker RAN. Whatever else is in the
  // output, the code was compiled and the findings belong to the model.
  if (parseTypecheckErrors(output).length > 0) return null;
  for (const h of HARNESS_FAILURES) {
    if (h.test.test(output)) return `${h.label}: ${truncate(output)}`;
  }
  return null;
}

/**
 * Next/webpack build failures. The build prints a lot; what matters is the
 * error header lines and the file they point at. We keep the line that declares
 * the failure plus the following couple of lines, which is where the reason
 * lives.
 */
export function parseBuildErrors(output: string): string[] {
  const lines = output.split('\n');
  const out: string[] = [];
  const isHeader = (t: string): boolean =>
    /^(Failed to compile|Error:|Type error:|Module not found|SyntaxError|ReferenceError|TypeError)/.test(t) ||
    /^\.\/.+/.test(t) ||
    /\berror\s+TS\d+:/.test(t);
  for (let i = 0; i < lines.length; i++) {
    const t = (lines[i] ?? '').trim();
    if (!t || !isHeader(t)) continue;
    // "Failed to compile" is a banner, not a diagnostic — the reason is below it.
    const detail = [t, (lines[i + 1] ?? '').trim(), (lines[i + 2] ?? '').trim()]
      .filter((l) => l.length > 0)
      .join(' ');
    out.push(truncate(detail));
    // Skip the lines just consumed. Without this, a Next.js failure like
    // "Failed to compile" / "./app/page.tsx" / "Module not found: …" reports
    // THREE findings for ONE error, because each of those lines independently
    // looks like a header. That is not merely noisy: the finding budget is
    // capped, so an import-chain error with several `./path` lines can fill it
    // with restatements of one problem and push a genuinely different second
    // error out of the repair prompt entirely.
    i += 2;
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * Does this response body show a Next.js error rather than the page?
 *
 * A dev-server error page is served with a 200 surprisingly often, so status
 * alone is not enough. These markers are Next's own error-overlay and
 * error-digest strings — deliberately specific, because a false positive here
 * sends a working app into a pointless repair loop.
 */
export function detectRenderError(status: number, body: string): string | null {
  if (status >= 500) {
    const reason = extractErrorText(body);
    return reason ? `HTTP ${status}: ${reason}` : `HTTP ${status} from the running app`;
  }
  const markers = [
    '__next_error__',
    'nextjs-portal',
    'Unhandled Runtime Error',
    'Application error: a server-side exception',
    'This page could not be found',
  ];
  // "page could not be found" is a legitimate 404 answer, not a defect, unless
  // we asked for a route the app itself claims to serve — which is exactly what
  // the caller probes, so treat it as a finding.
  for (const m of markers) {
    if (body.includes(m)) {
      const reason = extractErrorText(body);
      return reason ? `${m}: ${reason}` : m;
    }
  }
  return null;
}

/** Pull the human-readable message out of an error page, if one is present. */
function extractErrorText(body: string): string | null {
  const patterns = [
    /<h2[^>]*>([^<]{4,200})<\/h2>/,
    /"message"\s*:\s*"([^"]{4,200})"/,
    /Error:\s*([^\n<]{4,200})/,
  ];
  for (const p of patterns) {
    const m = p.exec(body);
    if (m?.[1]) return truncate(m[1]);
  }
  return null;
}
