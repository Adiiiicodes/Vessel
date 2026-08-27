// visual-verify.ts — the host-side half of the piece that actually LOOKS at a
// generated page, instead of just compiling it and fetching a status code.
//
// WHAT WAS MISSING. clean-build-gate.ts proves a page compiles, builds, and
// answers an HTTP request — but nothing executes a single line of the page's
// CLIENT JavaScript, so a 3D scene rendering a black void, text that never
// becomes visible, or an API call the app itself makes 404ing all pass every
// gate that existed before this file (see clean-build-gate.ts's own "WHAT
// THIS DELIBERATELY DOES NOT CLAIM" section — this module is the thing it
// says would be needed).
//
// The actual looking happens in the container: sandbox-base/page-probe.mjs
// drives a real headless Chromium over CDP and prints one line of JSON. This
// module is the host-side half — building the command that runs it, and
// interpreting what it printed. It does NO I/O itself: it never runs the
// probe, never calls a model. Callers own both (this mirrors
// clean-build-gate.ts's shape but goes further on purity — that module takes
// an injected `exec` callback and is async; this one is fully synchronous,
// so a caller wires in `exec(buildProbeCommand(...))` and
// `parseProbeReport(...)`/`evaluateVisualVerify(...)` itself).
//
// THE ONE RULE THAT MATTERS MOST HERE, same as clean-build-gate.ts's
// `routeUnreachable`: "the probe could not run" and "the probe ran and found
// the page broken" are DIFFERENT outcomes, and the caller must never be able
// to read the first one as a pass. clean-build-gate.ts had exactly this bug
// live in production — a dead dev server made a gate report `clean: true`
// because a failed probe just left `findings` empty. Here that is not a
// convention callers have to remember; `clean` is DERIVED from `verified`
// (see `VisualVerifyResult.clean`), so it is structurally impossible for an
// unverified run to compute as clean.

// ── when the probe runs at all ─────────────────────────────────────────────

/**
 * Structurally identical to pipeline.service.ts's `MotionLevel`, declared here
 * rather than imported for exactly the reason three-d-intent.ts gives for doing
 * the same: pipeline.service.ts imports THIS module, and importing back would
 * close a cycle for a three-member string union.
 */
export type VisualVerifyMotionLevel = 'standard' | 'animated' | '3d';

/**
 * Does the render probe run for this build?
 *
 * `3d` ALWAYS, every other tier behind the flag.
 *
 * VESSEL_AGENT_VISUAL_VERIFY_ENABLED defaulted to false with the comment "the
 * probe is unproven against a real container", and it stayed false long enough
 * that the probe, the Chromium baked into the sandbox image and the whole gate
 * around them had never executed once — the feature shipped disabled and was
 * never switched on to find out. T106 ran it against a real generated 3D page and
 * then against the same page with its scene deliberately blanked, and it reported
 * both correctly.
 *
 * The 3D tier is where the flag was doing real harm. Its entire value is a canvas
 * that renders, and a canvas that renders NOTHING is the one defect no other gate
 * can see: the page typechecks, `next build` succeeds, the route answers 200,
 * every source-reading gate passes, and the visitor is shown a black rectangle.
 * The only check that can catch that cannot be the one that is off by default.
 *
 * The flag survives for the cheaper tiers because a headless Chromium run is real
 * time and real memory, and on a page with no canvas the probe is looking for
 * console errors and same-origin 404s that other gates already cover.
 */
export function visualVerifyRequired(input: {
  motionLevel?: VisualVerifyMotionLevel | undefined;
  flagEnabled: boolean;
}): boolean {
  return input.motionLevel === '3d' || input.flagEnabled;
}

// ── the shell command that runs the probe ──────────────────────────────────

/** Where page-probe.mjs is baked into the image — see sandbox-base/Dockerfile. */
export const PAGE_PROBE_SCRIPT_PATH = '/opt/resources/page-probe.mjs';

/** Must match page-probe.mjs's own `DEFAULT_SCROLL`. */
export const DEFAULT_SCROLL_FRACTIONS: readonly number[] = [0, 0.5, 1];

/** Must match page-probe.mjs's own `DEFAULT_OUT_DIR`. */
export const DEFAULT_SHOTS_DIR = '/tmp/page-probe-shots';

/**
 * Outer shell-level timeout, comfortably above page-probe.mjs's own internal
 * HARD_TIMEOUT_MS (600s). Normal path: the script's own JS timer fires first
 * and always emits a JSON line — that is the whole point of that timer. This
 * outer `timeout` is the last-resort kill for the one failure mode the
 * script's own timer cannot catch: the node process wedged inside a blocking
 * native call, where no JS-level timer gets a chance to run at all. Kept
 * comfortably ABOVE the script's own deadline so it is normally a no-op.
 *
 * It was 60s against a 45s script deadline, and both were far too small for what
 * they are pointed at: a `next dev` server rendering WebGL through SwiftShader,
 * where ONE screenshot measured 100-140s (T106). Raised together — and the script
 * now also handles SIGTERM, so if this outer kill ever does fire it still reaps
 * the browser instead of orphaning it.
 */
export const PROBE_OUTER_TIMEOUT_S = 660;

export interface BuildProbeCommandInput {
  /** The URL to visit — the live preview, e.g. `http://127.0.0.1:3000/`. */
  url: string;
  /** Defaults to DEFAULT_SCROLL_FRACTIONS. */
  scrollFractions?: number[] | undefined;
  /** Defaults to DEFAULT_SHOTS_DIR. */
  outDir?: string | undefined;
}

/**
 * The shell command that runs the probe INSIDE the container. Does not
 * include the `docker exec` wrapper — same division of responsibility as
 * clean-build-gate.ts's `runScript`: this builds what runs inside the shell,
 * the caller supplies how a shell command reaches the container.
 *
 * `2>/dev/null` matters even though page-probe.mjs itself never writes to
 * stderr on the success path: some exec plumbing returns COMBINED
 * stdout+stderr (clean-build-gate.ts's own `exec` contract does exactly
 * this), and Chromium's child-process stderr is consumed programmatically by
 * the script, never forwarded — but redirecting defensively here means a
 * caller never has to know or care which convention its own exec uses. The
 * probe's single JSON line is always the only thing this command can emit.
 *
 * Args are shell-quoted via `JSON.stringify`, matching the convention already
 * used in clean-build-gate.ts's `runScript` (a double-quoted JSON string is a
 * safe bare shell token for the values this ever receives — a URL and a
 * filesystem path, neither of which legitimately contains `` $ ` \ `` or a
 * literal double quote).
 */
export function buildProbeCommand(input: BuildProbeCommandInput): string {
  const fractions =
    input.scrollFractions && input.scrollFractions.length > 0 ? input.scrollFractions : DEFAULT_SCROLL_FRACTIONS;
  const scrollArg = fractions.join(',');
  const outDir = input.outDir ?? DEFAULT_SHOTS_DIR;
  return (
    `timeout ${PROBE_OUTER_TIMEOUT_S}s node ${PAGE_PROBE_SCRIPT_PATH} ` +
    `${JSON.stringify(input.url)} --scroll ${JSON.stringify(scrollArg)} --out ${JSON.stringify(outDir)} 2>/dev/null`
  );
}

// ── the probe's JSON schema, and a parser tolerant of garbage ──────────────

export interface ProbeConsoleEntry {
  type: string;
  text: string;
}

export interface ProbeNetworkRequest {
  method: string;
  url: string;
  status: number | null;
  sameOrigin: boolean;
  failed: boolean;
  failureReason: string | null;
}

export interface ProbeCanvas {
  index: number;
  width: number;
  height: number;
  /** Luminance variance sampled from the canvas's on-screen region across
   * every scroll step it was in view. Null when it was never sampled (never
   * in viewport, or too small — see page-probe.mjs's MIN_SAMPLED_CANVAS_PX). */
  variance: number | null;
  /** True when `variance` is below page-probe.mjs's UNIFORM_VARIANCE_THRESHOLD
   * — i.e. this canvas is (close to) a single flat colour. Null when unsampled. */
  uniform: boolean | null;
  sampled: boolean;
}

export interface ProbeScreenshot {
  fraction: number;
  path: string | null;
  width: number | null;
  height: number | null;
}

export interface ProbeReport {
  /** True once the probe actually navigated the page — see page-probe.mjs's
   * "from here on the page WAS visited" comment. False means nothing below
   * this field was actually observed. */
  ok: boolean;
  /** The probe's OWN reported reason when `ok` is false (e.g. "chromium
   * devtools endpoint did not come up in time", "navigation failed: …"). */
  error: string | null;
  /** Set only when the raw exec output could not be parsed as JSON at all —
   * distinct from `error`, which is the probe's own self-reported failure.
   * Both funnel into `VisualVerifyResult.verified = false`, but are worth
   * telling apart when debugging why a run came back unverified. */
  parseError: string | null;
  url: string | null;
  durationMs: number;
  navigation: { finalUrl: string | null; status: number | null; timedOut: boolean };
  console: { entries: ProbeConsoleEntry[]; truncated: boolean; count: number };
  network: {
    requests: ProbeNetworkRequest[];
    truncated: boolean;
    count: number;
    sameOriginFailures: number;
    thirdPartyFailures: number;
  };
  webgl: { contextCreated: boolean; contextTypes: string[]; contextLost: boolean; contextRestored: boolean };
  canvases: ProbeCanvas[];
  layout: {
    scrollHeight: number | null;
    viewportWidth: number | null;
    viewportHeight: number | null;
    hasVisibleText: boolean | null;
    visibleTextChars: number | null;
    horizontalOverflowElements: number | null;
  };
  screenshots: ProbeScreenshot[];
}

/** Mirrors page-probe.mjs's own caps — a second line of defense so a report
 * that lies about its own `truncated` flag still cannot hand a caller an
 * unbounded array. */
const MAX_PROBE_CONSOLE_ENTRIES = 50;
const MAX_PROBE_NETWORK_ENTRIES = 200;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function asString(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback;
}
function asStringOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
function asNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
function asNumberOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function asBoolean(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}
function asBooleanOrNull(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}
function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function emptyProbeReport(parseError: string | null): ProbeReport {
  return {
    ok: false,
    error: null,
    parseError,
    url: null,
    durationMs: 0,
    navigation: { finalUrl: null, status: null, timedOut: false },
    console: { entries: [], truncated: false, count: 0 },
    network: { requests: [], truncated: false, count: 0, sameOriginFailures: 0, thirdPartyFailures: 0 },
    webgl: { contextCreated: false, contextTypes: [], contextLost: false, contextRestored: false },
    canvases: [],
    layout: {
      scrollHeight: null,
      viewportWidth: null,
      viewportHeight: null,
      hasVisibleText: null,
      visibleTextChars: null,
      horizontalOverflowElements: null,
    },
    screenshots: [],
  };
}

/**
 * Parse page-probe.mjs's stdout into a `ProbeReport`. TOLERANT of garbage by
 * design — this reads output from a container exec, and exec plumbing can
 * hand back extra lines (shell noise, a `timeout` kill message), truncated
 * output, or nothing at all if the exec itself failed. Every field degrades
 * to a safe default rather than throwing; the only thing that ever signals
 * "something is wrong with what I was given" is `parseError` being non-null,
 * which `evaluateVisualVerify` turns into `verified: false` — never a thrown
 * exception a caller has to remember to catch.
 *
 * Scans from the LAST line backwards looking for one that parses as a JSON
 * object: page-probe.mjs's single JSON line is always the final thing it
 * writes (see its `emitAndExit`), so scanning from the end finds it even if
 * something upstream prepended noise.
 */
export function parseProbeReport(raw: string): ProbeReport {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return emptyProbeReport('probe produced no output');

  let parsed: unknown = null;
  const lines = trimmed.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? '').trim();
    if (!line.startsWith('{')) continue;
    try {
      parsed = JSON.parse(line);
      break;
    } catch {
      continue;
    }
  }
  if (parsed === null) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
  }
  if (!isRecord(parsed)) return emptyProbeReport('probe output was not parseable JSON');

  const navigation = isRecord(parsed['navigation']) ? parsed['navigation'] : {};
  const consoleObj = isRecord(parsed['console']) ? parsed['console'] : {};
  const networkObj = isRecord(parsed['network']) ? parsed['network'] : {};
  const webglObj = isRecord(parsed['webgl']) ? parsed['webgl'] : {};
  const layoutObj = isRecord(parsed['layout']) ? parsed['layout'] : {};

  return {
    ok: asBoolean(parsed['ok'], false),
    error: asStringOrNull(parsed['error']),
    parseError: null,
    url: asStringOrNull(parsed['url']),
    durationMs: asNumber(parsed['durationMs'], 0),
    navigation: {
      finalUrl: asStringOrNull(navigation['finalUrl']),
      status: asNumberOrNull(navigation['status']),
      timedOut: asBoolean(navigation['timedOut'], false),
    },
    console: {
      entries: asArray(consoleObj['entries'])
        .filter(isRecord)
        .slice(0, MAX_PROBE_CONSOLE_ENTRIES)
        .map((e) => ({ type: asString(e['type'], 'unknown'), text: asString(e['text'], '') })),
      truncated: asBoolean(consoleObj['truncated'], false),
      count: asNumber(consoleObj['count'], 0),
    },
    network: {
      requests: asArray(networkObj['requests'])
        .filter(isRecord)
        .slice(0, MAX_PROBE_NETWORK_ENTRIES)
        .map((r) => ({
          method: asString(r['method'], 'GET'),
          url: asString(r['url'], ''),
          status: asNumberOrNull(r['status']),
          sameOrigin: asBoolean(r['sameOrigin'], false),
          failed: asBoolean(r['failed'], false),
          failureReason: asStringOrNull(r['failureReason']),
        })),
      truncated: asBoolean(networkObj['truncated'], false),
      count: asNumber(networkObj['count'], 0),
      sameOriginFailures: asNumber(networkObj['sameOriginFailures'], 0),
      thirdPartyFailures: asNumber(networkObj['thirdPartyFailures'], 0),
    },
    webgl: {
      contextCreated: asBoolean(webglObj['contextCreated'], false),
      contextTypes: asStringArray(webglObj['contextTypes']),
      contextLost: asBoolean(webglObj['contextLost'], false),
      contextRestored: asBoolean(webglObj['contextRestored'], false),
    },
    canvases: asArray(parsed['canvases'])
      .filter(isRecord)
      .map((c) => ({
        index: asNumber(c['index'], 0),
        width: asNumber(c['width'], 0),
        height: asNumber(c['height'], 0),
        variance: asNumberOrNull(c['variance']),
        uniform: asBooleanOrNull(c['uniform']),
        sampled: asBoolean(c['sampled'], false),
      })),
    layout: {
      scrollHeight: asNumberOrNull(layoutObj['scrollHeight']),
      viewportWidth: asNumberOrNull(layoutObj['viewportWidth']),
      viewportHeight: asNumberOrNull(layoutObj['viewportHeight']),
      hasVisibleText: asBooleanOrNull(layoutObj['hasVisibleText']),
      visibleTextChars: asNumberOrNull(layoutObj['visibleTextChars']),
      horizontalOverflowElements: asNumberOrNull(layoutObj['horizontalOverflowElements']),
    },
    screenshots: asArray(parsed['screenshots'])
      .filter(isRecord)
      .map((s) => ({
        fraction: asNumber(s['fraction'], 0),
        path: asStringOrNull(s['path']),
        width: asNumberOrNull(s['width']),
        height: asNumberOrNull(s['height']),
      })),
  };
}

// ── findings ─────────────────────────────────────────────────────────────

/** Which signal produced a finding — drives how the repair instruction is worded. */
export type VisualStage = 'console' | 'network' | 'webgl' | 'canvas' | 'layout';

export interface VisualFinding {
  stage: VisualStage;
  /** One problem, already trimmed to its useful part. */
  message: string;
}

export interface VisualVerifyResult {
  /**
   * True ONLY when the probe ran (see `verified`) AND found nothing broken.
   * This is the single field a caller should read as "ship it" — and by
   * construction it can never be true while `verified` is false. That is
   * deliberate: clean-build-gate.ts's `routeUnreachable` had to be added
   * because a dead dev server left `findings` empty, `clean` computed as
   * `true`, and a build whose route stage verified NOTHING shipped as a
   * clean pass. Rather than repeat "two fields the caller must remember to
   * check together" here, `clean` is derived FROM `verified`, so the same
   * mistake cannot silently reoccur at a call site that forgets to check
   * `verified` on its own.
   */
  clean: boolean;
  /**
   * False when the probe itself never produced real signal: Chromium never
   * started, CDP never connected, navigation failed outright, or the exec
   * output could not be parsed as the probe's JSON at all. This is an
   * infrastructure problem, not a code defect — there is nothing in the
   * generated source to point a repair turn at — so it must never be handed
   * to `renderVisualRepairPrompt` as a finding, and it must never read as a
   * pass either.
   */
  verified: boolean;
  /** Why `verified` is false. Null exactly when `verified` is true. */
  unverifiedReason: string | null;
  findings: VisualFinding[];
  /**
   * Third-party request failures ARE counted, but deliberately never turned
   * into a `VisualFinding` — the generated app's own code cannot fix a
   * blocked ad-tracker or a flaky third-party API, and handing that to a
   * repair turn burns an attempt chasing something outside the project (same
   * reasoning clean-build-gate.ts applies to `routeUnreachable`: don't send
   * the model after a problem it cannot fix by editing source).
   */
  thirdPartyNetworkIssues: number;
  /**
   * True when the page never fired a load event within the probe's
   * navigation budget. NOT a finding by itself — plenty of legitimately
   * working pages (long-lived streams, deliberately slow first paints) never
   * "finish" in a way that matters — but surfaced so a caller can weigh it
   * alongside `findings` or mention it to the user.
   */
  navigationTimedOut: boolean;
  screenshots: ProbeScreenshot[];
}

/** Cap on findings handed to a repair turn — mirrors clean-build-gate.ts's MAX_FINDINGS. */
export const MAX_VISUAL_FINDINGS = 12;

/**
 * Turn a parsed `ProbeReport` into a verdict. Pure: no I/O, nothing async.
 *
 * The unverified checks come FIRST and return immediately, before any
 * finding logic runs — this is what makes `clean: false` unconditional
 * whenever `verified: false`, rather than a convention that has to be
 * remembered at every call site.
 */
export function evaluateVisualVerify(report: ProbeReport): VisualVerifyResult {
  if (report.parseError) {
    return {
      clean: false,
      verified: false,
      unverifiedReason: report.parseError,
      findings: [],
      thirdPartyNetworkIssues: 0,
      navigationTimedOut: false,
      screenshots: [],
    };
  }
  if (!report.ok) {
    return {
      clean: false,
      verified: false,
      unverifiedReason: report.error ?? 'the probe reported ok:false with no reason given',
      findings: [],
      thirdPartyNetworkIssues: 0,
      navigationTimedOut: false,
      screenshots: report.screenshots,
    };
  }

  // NOTHING WAS LOOKED AT.
  //
  // `ok` only means the probe NAVIGATED — page-probe.mjs sets it the moment the
  // load event resolves, on purpose, so that everything after it reads as signal
  // about the page. But the two checks this module exists for are both computed
  // FROM the screenshots: canvas uniformity is luminance variance sampled out of
  // them, and the vision critique is the images themselves. With an empty
  // `screenshots` array neither one ran, and what is left — console entries and
  // request failures — is a subset of what the console and the clean-build gate
  // already cover.
  //
  // So an empty list is not "a page with nothing wrong", it is "a page nobody
  // looked at", and it must not compute as clean. MEASURED (T106): three probe
  // runs against a real generated 3D page came back `ok: true`, `canvases: []`,
  // `screenshots: []` — every `Page.captureScreenshot` had timed out against a
  // SwiftShader-composited WebGL canvas — and every one of them evaluated as
  // `clean: true, verified: true`. A blank hero would have passed identically.
  // (page-probe.mjs's screenshot budget was raised in the same task so this is
  // now the rare case rather than the normal one.)
  if (report.screenshots.length === 0) {
    return {
      clean: false,
      verified: false,
      unverifiedReason:
        'the probe navigated the page but captured no screenshots, so the canvas and look checks never ran',
      findings: [],
      thirdPartyNetworkIssues: 0,
      navigationTimedOut: report.navigation.timedOut,
      screenshots: [],
    };
  }

  const findings: VisualFinding[] = [];

  for (const entry of report.console.entries) {
    if (findings.length >= MAX_VISUAL_FINDINGS) break;
    if (entry.type === 'exception') {
      findings.push({ stage: 'console', message: `Uncaught exception: ${entry.text}` });
    } else if (entry.type === 'error') {
      findings.push({ stage: 'console', message: `console.error: ${entry.text}` });
    }
    // console.warn is collected (for context/logs) but deliberately never a
    // finding on its own — too many legitimate warnings (React dev-mode
    // notices, a third-party library's own deprecation chatter) to treat
    // every one as a defect worth spending a repair attempt on.
  }

  let thirdPartyNetworkIssues = 0;
  for (const req of report.network.requests) {
    if (!req.failed) continue;
    if (req.sameOrigin) {
      if (findings.length < MAX_VISUAL_FINDINGS) {
        findings.push({ stage: 'network', message: `${req.method} ${req.url} → ${req.failureReason ?? 'failed'}` });
      }
    } else {
      thirdPartyNetworkIssues++;
    }
  }

  if (report.webgl.contextLost) {
    findings.push({
      stage: 'webgl',
      message: 'A WebGL context was lost while the page was open (webglcontextlost fired).',
    });
  }

  for (const c of report.canvases) {
    if (findings.length >= MAX_VISUAL_FINDINGS) break;
    if (c.sampled && c.uniform === true) {
      findings.push({
        stage: 'canvas',
        message:
          `Canvas #${c.index} (${c.width}x${c.height}) renders as a single flat colour — likely a ` +
          `blank/black void rather than a real scene (variance=${c.variance ?? 'n/a'}).`,
      });
    }
  }

  // `=== false` on purpose: `null` means "we could not determine this" and
  // must not be read as "no text was found" — an unknown must never become a
  // false-positive finding, same as it must never become a false pass.
  if (report.layout.hasVisibleText === false) {
    findings.push({ stage: 'layout', message: 'The page has no visible text anywhere it was checked.' });
  }

  return {
    clean: findings.length === 0,
    verified: true,
    unverifiedReason: null,
    findings: findings.slice(0, MAX_VISUAL_FINDINGS),
    thirdPartyNetworkIssues,
    navigationTimedOut: report.navigation.timedOut,
    screenshots: report.screenshots,
  };
}

// ── vision-model verdict ────────────────────────────────────────────────

export interface VisionPromptInput {
  url: string;
  screenshotCount: number;
  scrollFractions?: number[] | undefined;
}

/**
 * The instruction sent alongside the probe's screenshots to a vision model.
 * Deliberately narrow — one yes/no judgement plus concrete visible issues,
 * not an open-ended critique — so the response stays a small, parseable
 * JSON object instead of a paragraph of hedging.
 */
export function renderVisionPrompt(input: VisionPromptInput): string {
  const fractions =
    input.scrollFractions && input.scrollFractions.length > 0 ? input.scrollFractions : DEFAULT_SCROLL_FRACTIONS;
  return [
    `You are looking at ${input.screenshotCount} screenshot(s) of ${input.url}, taken at scroll ` +
      `position(s) ${fractions.join(', ')} (0 = top of the page, 1 = bottom).`,
    '',
    'Judge ONLY what is visible in these images. Answer one question: does this look like a page ' +
      'someone deliberately designed, or does it look broken, empty, or generic?',
    '',
    'Broken/generic looks like: a blank or single-colour area where content should be, obviously ' +
      'unstyled/default browser HTML, a stock placeholder that was never replaced, illegible or ' +
      'invisible text (e.g. white text on a white background), a layout that is visibly overlapping ' +
      'or cut off, or a 3D/graphics area that renders as a flat void.',
    'Deliberately designed does NOT require polish or complexity — a simple, intentional, coherent ' +
      'layout with readable content counts as designed.',
    '',
    'Reply with ONLY a JSON object, no other text, no markdown fences:',
    '{"looksDesigned": true|false, "confidence": "low"|"medium"|"high", "issues": ["short phrase", ...], "summary": "one sentence"}',
    '- "issues": concrete visible problems only, at most 5. Empty array if there are none.',
    '- Describe only what the images show — do not speculate about code you cannot see.',
  ].join('\n');
}

export interface VisionVerdict {
  looksDesigned: boolean;
  confidence: 'low' | 'medium' | 'high';
  issues: string[];
  summary: string;
}

/**
 * A vision-model response that could not be turned into a `VisionVerdict` is
 * NOT a pass — same principle as `VisualVerifyResult.verified`. This is a
 * discriminated union rather than `VisionVerdict | null` specifically so a
 * caller cannot forget the failure case: destructuring `.verdict` off an
 * `{ ok: false }` result is a compile error, not an unchecked `null`.
 */
export type VisionVerdictParseResult = { ok: true; verdict: VisionVerdict } | { ok: false; reason: string };

/**
 * Tolerant parser for the vision model's reply. Models routinely wrap JSON in
 * a markdown fence despite being told not to, so that is stripped before
 * parsing. `confidence` defaults to `'low'` when missing/invalid rather than
 * failing the whole parse (it is a hint, not load-bearing); `looksDesigned`
 * is the one field this refuses to guess a default for — without it there is
 * no verdict to report, only a parse failure.
 */
export function parseVisionVerdict(raw: string): VisionVerdictParseResult {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty response' };

  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  const candidate = stripped.startsWith('{') ? stripped : extractFirstJsonObject(stripped);
  if (candidate === null) return { ok: false, reason: 'no JSON object found in the response' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { ok: false, reason: 'response was not valid JSON' };
  }
  if (!isRecord(parsed)) return { ok: false, reason: 'response was not a JSON object' };
  if (typeof parsed['looksDesigned'] !== 'boolean') return { ok: false, reason: 'missing boolean looksDesigned' };

  const confidenceRaw = parsed['confidence'];
  const confidence: VisionVerdict['confidence'] =
    confidenceRaw === 'low' || confidenceRaw === 'medium' || confidenceRaw === 'high' ? confidenceRaw : 'low';

  return {
    ok: true,
    verdict: {
      looksDesigned: parsed['looksDesigned'],
      confidence,
      issues: asStringArray(parsed['issues']).slice(0, 5),
      summary: asString(parsed['summary'], ''),
    },
  };
}

function extractFirstJsonObject(s: string): string | null {
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;
  return s.slice(start, end + 1);
}

// ── repair prompt ───────────────────────────────────────────────────────

/**
 * Turn findings into the repair turn's prompt. Same discipline as
 * clean-build-gate.ts's `renderRepairPrompt`: keep the model on the reported
 * problems and off everything else. The specific failure mode this guards
 * against for VISUAL findings is worse than the build-gate's version — a
 * model asked to fix "the 3D scene renders as a black void" has an easy,
 * wrong way out: delete the 3D scene. The finding goes away; the feature the
 * user asked for is gone. This is called out explicitly, more than once.
 */
export function renderVisualRepairPrompt(
  result: VisualVerifyResult,
  attempt: number,
  maxAttempts: number,
  visionVerdict?: VisionVerdict | null,
): string {
  const byStage = (s: VisualStage): VisualFinding[] => result.findings.filter((f) => f.stage === s);
  const lines: string[] = [];
  lines.push('--- The app you just wrote does not look right when it actually renders. Fix it. ---');
  lines.push(
    `These are real findings from actually loading the page in a browser and looking at what came ` +
      `back (attempt ${attempt} of ${maxAttempts}). The user has not seen this yet.`,
  );

  const consoleFindings = byStage('console');
  if (consoleFindings.length > 0) {
    lines.push('\nErrors the page itself threw or logged:');
    for (const f of consoleFindings) lines.push(`- ${f.message}`);
  }

  const networkFindings = byStage('network');
  if (networkFindings.length > 0) {
    lines.push("\nThe app's OWN requests are failing (same-origin — not a third-party service):");
    for (const f of networkFindings) lines.push(`- ${f.message}`);
  }

  const webglFindings = byStage('webgl');
  if (webglFindings.length > 0) {
    lines.push('\nWebGL problems:');
    for (const f of webglFindings) lines.push(`- ${f.message}`);
  }

  const canvasFindings = byStage('canvas');
  if (canvasFindings.length > 0) {
    lines.push('\nCanvas/3D content that is not actually rendering anything:');
    for (const f of canvasFindings) lines.push(`- ${f.message}`);
    lines.push(
      'A flat single-colour canvas usually means the scene/camera/lights are set up so nothing is ' +
        'actually in view, a material or shader failed silently, or the render loop is never being ' +
        'called — not that 3D itself is broken. Check the console errors above first.',
    );
  }

  const layoutFindings = byStage('layout');
  if (layoutFindings.length > 0) {
    lines.push('\nLayout problems:');
    for (const f of layoutFindings) lines.push(`- ${f.message}`);
  }

  if (visionVerdict && !visionVerdict.looksDesigned) {
    lines.push('\nA visual review of the actual screenshots also flagged this page as broken or generic-looking:');
    if (visionVerdict.summary.length > 0) lines.push(`- ${visionVerdict.summary}`);
    for (const issue of visionVerdict.issues) lines.push(`- ${issue}`);
  }

  if (result.navigationTimedOut) {
    lines.push(
      "\nNote: the page never finished loading within the probe's time budget. If the findings above " +
        'do not explain that on their own, look for something blocking on the client — an infinite ' +
        'loop, an unresolved await, an effect that never settles.',
    );
  }

  lines.push('\nHow to fix these:');
  lines.push('- Go straight to the component/file each finding points at. Do not re-survey the project.');
  lines.push('- Fix the reported cause only. Do not refactor, rename, restyle, or "improve" anything else.');
  lines.push(
    '- Never delete a feature, a page, a component, or the 3D/animated content just to make a finding ' +
      'go away. Removing the thing that fails is not a fix — the user asked for it. If a scene is ' +
      'broken, fix the scene; do not replace it with nothing.',
  );
  lines.push('- If two findings share one root cause, fix the cause once rather than patching each site.');
  return lines.join('\n');
}
