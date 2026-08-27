// clean-build-gate.ts — prove the app actually compiles and serves BEFORE the
// user is shown a preview.
//
// WHAT WAS MISSING. `verify-build.ts` builds the command strings and
// `VERIFY_BUILD_INSTRUCTION` asks the model to run them, but nothing host-side
// ever checked that it did, or that it passed. Verification was entirely on the
// honour system: a turn that skipped the build, or ran it, saw errors and gave
// up, finished exactly like a clean one. The user found out by looking at a
// broken page.
//
// This module is the enforcement. It runs the checks itself, from the host,
// and reports findings the caller can either repair or refuse to ship on.
//
// THREE GATES, cheapest first, and it stops at the first one that fails —
// there is no point probing routes of an app that does not compile, and the
// second failure is usually a consequence of the first:
//
//   1. typecheck (`tsc --noEmit`) — catches the largest class of generated-code
//      defects (bad props, missing exports, wrong types at a seam) in seconds,
//      without a build.
//   2. build (`npm run build:verify`) — a real production compile into a
//      THROWAWAY dist dir. Catches what typecheck cannot: bad imports, server/
//      client boundary violations, invalid route exports, missing modules. It
//      must be `build:verify` and never a bare `npm run build`, which would
//      write into the `.next` the live preview is serving from and corrupt it.
//   3. route probe — actually fetch the running app's pages and look at what
//      comes back. Compiling is not serving: a page can build fine and still
//      throw on render.
//
// WHAT THIS DELIBERATELY DOES NOT CLAIM. Nothing here executes the page's
// client JavaScript, so a defect that only manifests in a browser — a hydration
// mismatch, a throw inside an event handler or a client-only effect — is not
// visible to it. Catching those needs a headless browser in the sandbox image.
// The gate reports what it verified; it never reports "clean" as a claim about
// things it did not look at.

/**
 * Which gate produced a finding — drives how the repair instruction is worded.
 *
 * Two families, and the difference matters to the prompt:
 *
 *   • COMPILE — `typecheck` / `build` / `route`. The app is broken. The repair is
 *     surgical, and the standing instruction is "fix the named line, change
 *     nothing else", because a repair turn that decides the real problem is
 *     elsewhere rewrites a working file and burns the remaining attempts.
 *
 *   • COMPLETENESS — `truncated` / `wiring` / `language` / `images`. The app
 *     COMPILES and is not what was asked for. Here the surgical instruction is
 *     actively wrong: the fix for a homepage that is still the template's demo
 *     page IS a large rewrite, so is the fix for a server module written in the
 *     wrong language, and so is adding the photographs a page was built without.
 *     These are reported by the caller rather than by this module's own checks
 *     (nothing a compiler can see is missing) and they render first.
 */
export type CleanBuildStage =
  | 'typecheck'
  | 'build'
  | 'route'
  | 'truncated'
  | 'wiring'
  | 'language'
  | 'images';

/** Stages that mean "the app does not do what was asked", not "it is broken". */
const COMPLETENESS_STAGES: ReadonlySet<CleanBuildStage> = new Set<CleanBuildStage>([
  'truncated',
  'wiring',
  'language',
  'images',
]);

/** True when this finding is about unfinished work rather than broken code. */
export function isCompletenessStage(stage: CleanBuildStage): boolean {
  return COMPLETENESS_STAGES.has(stage);
}

export interface CleanBuildFinding {
  stage: CleanBuildStage;
  /** One error, already trimmed to its useful part. */
  message: string;
}

/**
 * The finding for a turn that ran out of continuations while still being cut off
 * by the model's per-response output cap (`AstraRunResult.truncated`).
 *
 * A factory rather than a literal at each call site because both the fresh-build
 * and the refine path report it, and the two must say the same thing: the wording
 * is what tells the model its aborted tool call never ran, which is the one fact
 * it cannot recover on its own — its own transcript shows it announcing the edit.
 */
export function truncatedTurnFinding(): CleanBuildFinding {
  return {
    stage: 'truncated',
    message:
      'your turn hit the per-response output limit and stopped part-way through — ' +
      'the last file it was writing never got written',
  };
}

export interface CleanBuildResult {
  clean: boolean;
  findings: CleanBuildFinding[];
  /** Gates that actually ran, in order. Diagnostics — and honesty about scope. */
  stagesRun: CleanBuildStage[];
  /** True when a gate could not be run at all (no script, exec failed). */
  skipped: boolean;
  /**
   * The route stage ran but EVERY probe failed to connect — so nothing was
   * actually verified about what the app serves.
   *
   * This exists because the alternative is a lie. A probe that throws used to
   * only set `skipped`, which nothing downstream read: `findings` stayed empty,
   * `clean` was therefore computed as `true`, and a build whose dev server was
   * dead reported itself as a CLEAN BUILD. That is the single worst failure mode
   * a verification gate can have — it is indistinguishable from a genuine pass,
   * so the run ships and the user opens a blank preview.
   *
   * Kept SEPARATE from `findings` on purpose: an unreachable dev server is a
   * preview-liveness problem, not a code defect, and handing it to the model as
   * a repair prompt sends it rewriting working files chasing an error that isn't
   * in the source. The caller restarts the server and re-runs instead — and only
   * tells the user once that has failed too.
   */
  routeUnreachable: boolean;
  /**
   * A stage could not RUN — the checker itself failed before the generated code
   * was ever compiled. Null when every stage that ran, ran properly.
   *
   * Same separation, and the same reason, as `routeUnreachable`: this is not a
   * code defect, so it must never reach the model as one. See
   * `detectHarnessFailure` for the failure this was written for.
   */
  harnessFailure: string | null;
}

/**
 * One line per unfixed finding, for the user-facing feed.
 *
 * The repair loop is capped, so "we could not make this compile" is a reachable
 * outcome. When it happens the user is about to be handed the result anyway, and
 * the one thing that must not happen is for that to read as success — so the
 * findings are stated plainly rather than buried in a server log.
 */
export function renderUnresolvedSummary(result: CleanBuildResult): string {
  if (result.clean || result.findings.length === 0) return '';
  const lines = result.findings
    .slice(0, MAX_FINDINGS)
    .map((f) => `[verify]   ${f.stage}: ${f.message}`);
  return (
    `[verify] Could not get a clean build. ${result.findings.length} issue(s) remain:\n` +
    `${lines.join('\n')}\n` +
    '[verify] The app is still here and still editable — tell me what to fix and I will take another run at it.\n'
  );
}

/**
 * The user-facing line for a route stage that could never reach the app.
 *
 * Said out loud rather than logged, for the same reason `renderUnresolvedSummary`
 * exists: the user is about to be handed a build whose pages were never actually
 * requested, and the one outcome that must not happen is for that to read as a
 * verified success.
 */
export function renderUnreachableRouteWarning(): string {
  return (
    '[verify] The dev server never came up, so the pages could not be checked — ' +
    'the code compiled, but nothing confirmed it renders.\n' +
    '[verify] Open the preview and tell me what you see; the Logs tab has the dev-server output.\n'
  );
}

export interface CleanBuildGateInput {
  /** Absolute workspace root in the container. */
  workDir: string;
  /** Runs a shell command in the container, returning combined output. */
  exec: (shellCommand: string) => Promise<string>;
  /**
   * Fetches a path off the LIVE preview and returns its status + body. Omitted
   * ⇒ the route gate is skipped (nothing is running to probe).
   */
  probe?: ((path: string) => Promise<{ status: number; body: string }>) | undefined;
  /** Paths to probe. Defaults to `/` alone. */
  routes?: string[] | undefined;
  /**
   * The user pressed Stop. Checked between stages so a cancelled run is not held
   * open by a production build that may take a minute to finish on its own.
   */
  abortSignal?: AbortSignal | undefined;
}

/** Cap on findings handed to a repair turn — a wall of errors is not actionable. */
export const MAX_FINDINGS = 12;

/** Cap on one finding's length, so a giant stack trace can't eat the prompt. */
const MAX_FINDING_CHARS = 400;

/** Cap on probed routes — a 60-page site must not take a minute to gate. */
const MAX_PROBED_ROUTES = 8;

/**
 * Cap on the re-embedded build brief in a repair prompt (night3/admin-db-precedence,
 * 2026-08-05, see `RepairPromptContext`). Bounded on purpose — this is a recap
 * for a model that has already seen the full brief once, not a second copy of
 * it, and a repair prompt needs to stay small next to a wall of findings.
 */
const MAX_REPAIR_BRIEF_CHARS = 1_500;

/** Marker the exec scripts print so a missing npm script reads as "skipped". */
const NO_SCRIPT = '__ASTRA_NO_SCRIPT__';
/** Marker printed after a successful command, so we never parse exit codes. */
const OK = '__ASTRA_OK__';

function truncate(s: string): string {
  const t = s.trim();
  return t.length > MAX_FINDING_CHARS ? `${t.slice(0, MAX_FINDING_CHARS)}…` : t;
}

/**
 * Run an npm script only when the package actually declares it, and mark the
 * outcome explicitly. Templates differ (mobile has no `build:verify`), and a
 * missing script must read as "not applicable", never as a failure that sends
 * the model chasing a build that was never meant to run here.
 */
function runScript(workDir: string, script: string): string {
  const dir = JSON.stringify(workDir);
  // The JS below sits inside a DOUBLE-quoted shell string, so the property key
  // must be SINGLE-quoted. `JSON.stringify(script)` emits double quotes, which
  // close the shell string early and leave node a syntax error — it then exits
  // non-zero, which reads as "this project has no such script", and the gate
  // silently skips typecheck AND build for every project on earth while
  // reporting itself clean. Caught only by running the generated script.
  return (
    `cd ${dir} 2>/dev/null || { echo ${NO_SCRIPT}; exit 0; }; ` +
    `node -e "process.exit(require('./package.json').scripts?.['${script}']?0:1)" 2>/dev/null || ` +
    `{ echo ${NO_SCRIPT}; exit 0; }; ` +
    `npm run ${script} --silent 2>&1 && echo ${OK}`
  );
}

/**
 * TypeScript diagnostics, one per line: `path(line,col): error TSxxxx: message`.
 * Only real `error` lines are kept — tsc also emits progress and summary chatter,
 * and a "Found 3 errors" line is not itself an actionable finding.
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
 * correctly finds nothing, and the fallback below then files the raw crash dump
 * as a typecheck FINDING. The repair loop hands that to the model as "the app
 * you just wrote does not build cleanly" — and the model, given a stack trace
 * with no file and no line of its own in it, rewrites `tsconfig.json` and tries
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
    if (out.length >= MAX_FINDINGS) break;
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

/**
 * Run the gate. Never throws: an infrastructure failure reports `skipped` with
 * whatever it managed to check, because refusing to ship a working app over a
 * failed `docker exec` would be its own bug.
 */
export async function runCleanBuildGate(input: CleanBuildGateInput): Promise<CleanBuildResult> {
  const findings: CleanBuildFinding[] = [];
  const stagesRun: CleanBuildStage[] = [];
  let skipped = false;
  let harnessFailure: string | null = null;
  // Between stages, not mid-stage: a shell exec already in flight cannot be
  // taken back, but there is no reason to start the next one for a run the user
  // has stopped.
  const cancelled = (): boolean => input.abortSignal?.aborted === true;
  if (cancelled())
    return { clean: true, findings, stagesRun, skipped: true, routeUnreachable: false, harnessFailure };

  // 1. typecheck
  try {
    const out = await input.exec(runScript(input.workDir, 'typecheck'));
    if (out.includes(NO_SCRIPT)) {
      skipped = true;
    } else {
      stagesRun.push('typecheck');
      if (!out.includes(OK)) {
        // The checker never ran ⇒ nothing was learned about the code, and the
        // output is a crash dump, not a diagnostic. Reporting it as a finding is
        // how three repair turns get spent rewriting a file nobody read.
        harnessFailure = detectHarnessFailure(out);
        if (harnessFailure) {
          skipped = true;
        } else {
          for (const e of parseTypecheckErrors(out).slice(0, MAX_FINDINGS)) {
            findings.push({ stage: 'typecheck', message: e });
          }
          // A non-OK run with no parseable diagnostic is still a failure — say so
          // rather than reporting a clean typecheck we did not observe.
          if (findings.length === 0) {
            findings.push({ stage: 'typecheck', message: truncate(out) || 'typecheck failed' });
          }
        }
      }
    }
  } catch {
    skipped = true;
  }
  if (findings.length > 0)
    return { clean: false, findings, stagesRun, skipped, routeUnreachable: false, harnessFailure };
  if (cancelled())
    return { clean: true, findings, stagesRun, skipped: true, routeUnreachable: false, harnessFailure };

  // 2. production build into the throwaway dist dir
  try {
    const out = await input.exec(runScript(input.workDir, 'build:verify'));
    if (out.includes(NO_SCRIPT)) {
      skipped = true;
    } else {
      stagesRun.push('build');
      if (!out.includes(OK)) {
        // Same rule as the typecheck stage: a build that could not START is an
        // infrastructure fault, not something the model can fix in its source.
        harnessFailure ??= detectHarnessFailure(out);
        if (harnessFailure) {
          skipped = true;
        } else {
          for (const e of parseBuildErrors(out).slice(0, MAX_FINDINGS)) {
            findings.push({ stage: 'build', message: e });
          }
          if (findings.length === 0) {
            findings.push({ stage: 'build', message: truncate(out) || 'the production build failed' });
          }
        }
      }
    }
  } catch {
    skipped = true;
  }
  if (findings.length > 0)
    return { clean: false, findings, stagesRun, skipped, routeUnreachable: false, harnessFailure };
  if (cancelled())
    return { clean: true, findings, stagesRun, skipped: true, routeUnreachable: false, harnessFailure };

  // 3. what the running app actually serves
  //
  // Two outcomes are tracked separately here, because conflating them is how a
  // dead dev server used to pass as a clean build: a probe that ANSWERS with a
  // render error is a code defect (a finding, repairable by the model), while a
  // probe that cannot connect at all tells us nothing about the code and
  // everything about the server. See CleanBuildResult.routeUnreachable.
  let probesAttempted = 0;
  let probesFailed = 0;
  if (input.probe) {
    stagesRun.push('route');
    const routes = (input.routes && input.routes.length > 0 ? input.routes : ['/']).slice(
      0,
      MAX_PROBED_ROUTES,
    );
    for (const route of routes) {
      if (cancelled()) break;
      probesAttempted++;
      try {
        const res = await input.probe(route);
        const err = detectRenderError(res.status, res.body);
        if (err) findings.push({ stage: 'route', message: `${route} → ${err}` });
      } catch {
        // An unreachable dev server is a preview-liveness problem, handled by
        // the caller's restart path — not a code defect to hand the model.
        probesFailed++;
        skipped = true;
      }
      if (findings.length >= MAX_FINDINGS) break;
    }
  }

  // EVERY probe failed ⇒ the route stage verified nothing. Reported as its own
  // flag rather than folded into `findings`, so the caller can restart the dev
  // server and re-run instead of spending a model repair turn on a source file
  // that is very probably fine.
  const routeUnreachable = probesAttempted > 0 && probesFailed === probesAttempted;

  return { clean: findings.length === 0, findings, stagesRun, skipped, routeUnreachable, harnessFailure };
}

/**
 * Bounded build context re-embedded into every repair prompt, so a repair turn
 * never has to retrieve it from the resumed opencode session.
 *
 * WHY THIS EXISTS (night3/admin-db-precedence, 2026-08-05). Investigation of
 * generation cb64cbe5 (`over-night-2/admin-verify/run-1/ROOT-CAUSE.md`) captured
 * the model's own live reasoning during two repair turns that made ZERO edits:
 * *"I can't find the build prompt or image URLs. The user is referring to a
 * build prompt I wasn't given in this conversation,"* repeating for ~12 minutes
 * until the generation ended. Session IDENTITY was correct — all four turns
 * shared one opencode session — but by the repair turns the session had
 * accumulated 270k+ input tokens (from the functionality-audit turn alone), and
 * the model could no longer reliably retrieve an early literal (the image URL
 * list) even though the pipeline's own reuse ceiling
 * (`SESSION_REUSE_MAX_TOKENS`) judged the session still safe to resume.
 *
 * The old repair prompt only ever POINTED at that context ("your prompt under
 * REAL IMAGES") — it never carried the content. This type is what lets
 * `renderRepairPrompt` carry it instead: the exact facts a repair turn needs,
 * kept small on purpose (see `MAX_REPAIR_BRIEF_CHARS`) so this stays a recap,
 * not a second full build prompt.
 */
export interface RepairPromptContext {
  /** Which starter template this workspace was staged from, e.g. `'web-experience'`. */
  template?: string | undefined;
  /**
   * The product brief (what this app IS) — `spec.expandedBrief` /
   * `.vessel/brief.md` at the call site. Truncated to
   * {@link MAX_REPAIR_BRIEF_CHARS}; this is a recap, not a copy of the full brief.
   */
  brief?: string | undefined;
  /**
   * The EXACT `renderImageAssetsPrompt()` output from the original build turn,
   * verbatim (already includes its own "--- REAL IMAGES ---" header and every
   * URL) — re-embedded rather than referenced, so an `images` finding is
   * actionable without the model having to relocate the URL list itself.
   */
  imageAssetsBlock?: string | undefined;
}

/**
 * Turn findings into the repair turn's prompt.
 *
 * Written to keep the model on the errors and off everything else: the failure
 * mode of a repair loop is a model that decides the real problem is elsewhere
 * and rewrites a working file, which then fails a different way and burns the
 * remaining attempts.
 *
 * `context`, when given, re-embeds the bounded build facts described on
 * {@link RepairPromptContext} — see that type's doc comment for why.
 */
export function renderRepairPrompt(
  result: CleanBuildResult,
  attempt: number,
  maxAttempts: number,
  context?: RepairPromptContext,
): string {
  const byStage = (s: CleanBuildStage): CleanBuildFinding[] => result.findings.filter((f) => f.stage === s);
  const lines: string[] = [];

  const truncated = byStage('truncated');
  const wiring = byStage('wiring');
  const language = byStage('language');
  const images = byStage('images');
  const hasCompile = result.findings.some((f) => !isCompletenessStage(f.stage));
  const hasCompleteness =
    truncated.length > 0 || wiring.length > 0 || language.length > 0 || images.length > 0;

  // The header states the ACTUAL problem. Telling a model whose homepage is
  // still the starter demo that its app "does not build cleanly" sends it
  // hunting for a compile error that isn't there.
  lines.push(
    hasCompleteness && hasCompile
      ? '--- The app you just wrote is unfinished, and it does not build cleanly. Fix both. ---'
      : hasCompleteness
        ? '--- The app you just wrote is NOT what was asked for. Finish it. ---'
        : '--- The app you just wrote does not build cleanly. Fix it. ---',
  );
  lines.push(
    `These are real findings from running the checks against your code (attempt ${attempt} of ${maxAttempts}). ` +
      'The user has not seen the app yet and will not until these are gone.',
  );

  // SELF-CONTAINED REPAIR — re-embed the bounded build facts rather than
  // pointing at a resumed session that may no longer surface them reliably
  // (see `RepairPromptContext`'s doc comment for the incident this fixes).
  // Placed BEFORE the findings so it reads as background, not as the ask.
  if (context?.template) {
    lines.push(`\nTemplate: ${context.template}`);
  }
  if (context?.brief?.trim()) {
    const brief = context.brief.trim();
    const truncatedBrief =
      brief.length > MAX_REPAIR_BRIEF_CHARS ? `${brief.slice(0, MAX_REPAIR_BRIEF_CHARS)}…` : brief;
    lines.push(`\n--- What this product IS (from your build brief) ---\n${truncatedBrief}`);
  }
  if (context?.imageAssetsBlock) {
    // Already fully formatted (its own header + every URL) by
    // renderImageAssetsPrompt — inject verbatim rather than re-describing it.
    lines.push(context.imageAssetsBlock);
  }

  // COMPLETENESS FIRST. A missing homepage outranks a type error: shipping a
  // compiling app that is the wrong app is the failure the user actually sees.
  if (truncated.length > 0) {
    lines.push('\nYour previous turn was cut off before it finished:');
    for (const f of truncated) lines.push(`- ${f.message}`);
    lines.push(
      'The tool call it ended on never ran, so that file was never written. Do that work ' +
        'now. Keep each individual write SMALL enough to fit in one response — build a ' +
        'large file up with several sequential edits rather than one big write.',
    );
  }
  if (wiring.length > 0) {
    lines.push('\nThe app still serves the starter template, not the product:');
    for (const f of wiring) lines.push(`- ${f.message}`);
    lines.push(
      'You wrote the feature code but never wired it into a page, so the site the user ' +
        'opens is the template demo — a polished page for a product that does not exist. ' +
        'This is the single worst outcome a build can have: it looks finished and is ' +
        'entirely wrong.',
    );
    lines.push(
      'Rewrite `app/page.tsx` so it IS the product that was asked for, importing and ' +
        'rendering the components you already wrote. Create every route you referenced ' +
        'as `app/<route>/page.tsx`, and add it to `NAV` in `lib/nav.ts` in the same ' +
        'change. Here a large rewrite of the page is CORRECT — the instruction below ' +
        'about not refactoring applies to the compile errors, not to this.',
    );
  }
  // Language. Same family as wiring — it compiles and it is still not what the
  // platform ships — so it renders with the completeness findings and NOT under
  // the surgical "fix the named line only" rule, which would send the model
  // patching a file it has to replace. See ts-only-gate.ts.
  if (language.length > 0) {
    lines.push('\nServer-side code you created is in the wrong language:');
    for (const f of language) lines.push(`- ${f.message}`);
    lines.push(
      'Rewrite each of those files as a properly typed `.ts` file, delete the JavaScript ' +
        'original, and update the imports that pointed at it. Renaming the extension is not a ' +
        'fix, and neither is typing everything as `any`. Do not touch the user\'s own ' +
        'pre-existing files, and do not delete the feature to make the check pass — a large ' +
        'rewrite of the listed files is CORRECT here.',
    );
  }

  // Images. Same family as wiring — it compiles and it is not the product that
  // was asked for. The repair is additive and localised (swap the stand-ins for
  // the photos already listed in the prompt), so unlike wiring it does NOT
  // license a rewrite of the page: the layout is usually fine, the pictures are
  // simply absent. See image-usage-gate.ts.
  if (images.length > 0) {
    lines.push('\nThe photos you were given never made it into the page:');
    for (const f of images) lines.push(`- ${f.message}`);
    lines.push(
      // The URL list is re-embedded above (see `context.imageAssetsBlock`) when
      // the caller has it, so this points at THIS prompt rather than a resumed
      // session that may no longer surface it reliably — the exact gap that
      // burned two whole repair turns on generation cb64cbe5 (the model
      // repeatedly reported it could not find its own build prompt).
      (context?.imageAssetsBlock
        ? 'Use the exact URLs from the "REAL IMAGES" list above'
        : 'Go back to the "REAL IMAGES" list in your build prompt and use those exact URLs') +
        ' in the page. The [hero]/[background] photo goes in the hero or showcase section; the ' +
        '[gallery]/[product]/[card] photos go in the menu, product or gallery cards, one per ' +
        'card, reused in order if there are more cards than photos. Render them as a plain ' +
        '`<img src="…" alt="…">` (or next/image with `unoptimized`) and keep the given alt text.',
    );
    lines.push(
      'DELETE the stand-ins as you go — a gradient <div>, a blurred shape or a coloured box ' +
        'that was standing in for a photograph must be replaced by the photograph, not layered ' +
        'behind it. Keep the existing layout, spacing and copy: this is swapping the pictures ' +
        'in, not redesigning the page.',
    );
  }

  const type = byStage('typecheck');
  if (type.length > 0) {
    lines.push('\nTypeScript errors (`npm run typecheck`):');
    for (const f of type) lines.push(`- ${f.message}`);
  }
  const build = byStage('build');
  if (build.length > 0) {
    lines.push('\nBuild errors (`npm run build:verify`):');
    for (const f of build) lines.push(`- ${f.message}`);
  }
  const route = byStage('route');
  if (route.length > 0) {
    lines.push('\nPages that fail when actually requested:');
    for (const f of route) lines.push(`- ${f.message}`);
    lines.push(
      'These compiled but threw on render. The usual causes are server/client boundary ' +
        'mistakes (a function or event handler passed into a Client Component, a browser ' +
        'API touched during render) and reading a property off something that is undefined ' +
        'on the server.',
    );
  }

  // Scoped to the COMPILE findings. "Fix the reported cause only, do not
  // refactor" is the right rule for a type error and exactly the wrong one for a
  // homepage that has to be rewritten, so it is not printed when there is
  // nothing broken to be surgical about.
  if (hasCompile) {
    lines.push('\nHow to fix the errors above:');
    lines.push('- Go straight to the file and line each error names. Do not re-survey the project.');
    lines.push('- Fix the reported cause only. Do not refactor, rename, restyle, or "improve" anything.');
    lines.push(
      '- Never delete a feature, a page or a component to make an error go away. Removing the ' +
        'thing that fails is not a fix — the user asked for it.',
    );
    lines.push(
      '- If two errors share one root cause, fix the cause once rather than patching each site.',
    );
    lines.push('- Then run `npm run build:verify` yourself to confirm. Never a bare `npm run build`.');
  } else {
    lines.push(
      '\nWhen the work above is done, run `npm run build:verify` yourself to confirm it ' +
        'compiles. Never a bare `npm run build` — that overwrites the running preview.',
    );
  }
  return lines.join('\n');
}
