// Parser and formatter for `inspect_preview` (21-phase3-design.md batch C). The in-container probe (sandbox-base/page-probe.mjs, run
// with `--smoke --audit`) prints one JSON line; this turns it into short text findings. Pure, so it is tested without a browser.
//
// "The probe could not run" and "the probe found problems" are different answers and are never merged: an unreachable preview
// reports `unavailable`, never an empty (= clean looking) findings list.

export interface ProbeReport {
  ok?: boolean;
  error?: string | null;
  navigation?: { status?: number | null; timedOut?: boolean };
  console?: { entries?: { type?: string; text?: string }[]; truncated?: boolean };
  network?: { requests?: { method?: string; url?: string; status?: number | null; failed?: boolean; failureReason?: string | null }[] };
  layout?: { hasVisibleText?: boolean | null; visibleTextChars?: number | null };
  audit?: Audit;
  durationMs?: number;
}

interface Overflow {
  viewport?: number;
  scrollWidth?: number;
  overflowPx?: number;
  offenders?: { el?: string; right?: number }[];
  error?: string;
}

export interface Audit {
  error?: string;
  title?: string;
  description?: string;
  viewportMeta?: string;
  lang?: string;
  h1?: number;
  images?: { total?: number; broken?: string[]; brokenCount?: number; missingAlt?: string[]; missingAltCount?: number };
  emptySections?: string[];
  contrast?: { el?: string; text?: string; ratio?: number; color?: string; background?: string }[];
  contrastCount?: number;
  timing?: { lcpMs?: number | null; domContentLoadedMs?: number | null; loadMs?: number | null };
  overflow?: { desktop?: Overflow | null; mobile?: Overflow | null };
}

/** the last line of the probe's stdout that parses as a JSON object (the contract is exactly one, but a stray line must not hide it) */
export function parseProbeOutput(stdout: string): ProbeReport | null {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed: unknown = JSON.parse(lines[i] as string);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as ProbeReport;
    } catch {
      /* try the previous line */
    }
  }
  return null;
}

const STOCK_HOST = /(^|\.)(unsplash|pexels)\.com$/i;

/**
 * Hotlinked stock photos (and the Next image optimizer fetching them) cannot load in the offline sandbox but load in the user's browser,
 * the same exemption the host gate makes (motion-gates.ts BROWSER_RESOLVED_IMAGE_HOSTS). Reporting them would make the model "fix" images that work.
 */
export function isOfflineStockImage(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (STOCK_HOST.test(parsed.hostname)) return true;
    if (parsed.pathname.startsWith('/_next/image')) {
      const inner = parsed.searchParams.get('url');
      return inner !== null && STOCK_HOST.test(new URL(inner, 'http://x.invalid').hostname);
    }
  } catch {
    /* not a URL */
  }
  return false;
}

const cut = (text: string, max: number): string => (/^data:/.test(text) ? '(inline data: image)' : text.length > max ? `${text.slice(0, max - 1)}…` : text);
const MAX_OUTPUT_CHARS = 6000;

export interface Inspection {
  route: string;
  /** false = the probe did not run or the page was not reached: say so, do not call the page clean */
  reached: boolean;
  problems: string[];
  notes: string[];
}

export function inspect(route: string, report: ProbeReport | null): Inspection {
  if (!report) return { route, reached: false, problems: [], notes: ['the probe produced no output (is the preview running? try again after the dev server is up)'] };
  if (report.ok === false) return { route, reached: false, problems: [], notes: [`the probe could not inspect this page: ${cut(String(report.error ?? 'unknown error'), 200)}`] };

  const problems: string[] = [];
  const notes: string[] = [];
  const status = report.navigation?.status;
  if (typeof status === 'number' && status >= 400) problems.push(`HTTP ${status} for the page itself`);
  if (report.navigation?.timedOut) problems.push('the page did not finish loading (load event timed out)');

  const failed = (report.network?.requests ?? []).filter((r) => r.failed && typeof r.url === 'string');
  const exempt = failed.filter((r) => isOfflineStockImage(r.url as string));
  const real = failed.filter((r) => !isOfflineStockImage(r.url as string));
  for (const r of real.slice(0, 8)) problems.push(`failed request ${r.method ?? 'GET'} ${cut(r.url as string, 140)} (${r.failureReason ?? r.status ?? 'failed'})`);
  if (real.length > 8) problems.push(`... and ${real.length - 8} more failed requests`);
  if (exempt.length) notes.push(`${exempt.length} stock-photo request(s) (unsplash/pexels) did not load: expected, the sandbox is offline; they load in the user's browser`);

  const entries = report.console?.entries ?? [];
  const errors = entries.filter((e) => e.type === 'error' || e.type === 'exception');
  // a bare "Failed to load resource" line carries no URL; when every failed request is an exempt stock photo, that is what it is
  const allExempt = failed.length > 0 && real.length === 0;
  const shown = errors.filter((e) => !(allExempt && /Failed to load resource/i.test(e.text ?? '')));
  for (const e of shown.slice(0, 8)) problems.push(`console ${e.type}: ${cut(String(e.text ?? ''), 220)}`);
  if (shown.length > 8) problems.push(`... and ${shown.length - 8} more console errors`);
  const warnings = entries.filter((e) => e.type === 'warning').length;
  if (warnings) notes.push(`${warnings} console warning(s)`);
  if (report.layout?.hasVisibleText === false) problems.push('no visible text or media rendered (blank page?)');

  const audit = report.audit;
  if (!audit) notes.push('page audit unavailable (the sandbox image predates page-probe --audit; rebuild it)');
  else if (audit.error) notes.push(`page audit failed: ${cut(audit.error, 120)}`);
  else {
    if (!audit.title) problems.push('missing <title>');
    if (!audit.description) problems.push('missing <meta name="description">');
    if (!audit.viewportMeta) problems.push('missing <meta name="viewport">');
    if (audit.h1 === 0) problems.push('no <h1> on the page');
    for (const [width, o] of [[1280, audit.overflow?.desktop], [375, audit.overflow?.mobile]] as const) {
      if (!o || o.error) {
        notes.push(`overflow at ${width}px not measured`);
        continue;
      }
      if ((o.overflowPx ?? 0) > 0) {
        const wide = (o.offenders ?? []).map((x) => `${x.el} (right edge ${x.right}px)`).join(', ');
        problems.push(`horizontal overflow at ${width}px: the page is ${o.overflowPx}px wider than the viewport${wide ? `; wide elements: ${wide}` : ''}`);
      }
    }
    const images = audit.images;
    const listed = images?.broken ?? [];
    const broken = listed.filter((src) => !isOfflineStockImage(src));
    const brokenStock = listed.length - broken.length;
    for (const src of broken.slice(0, 6)) problems.push(`broken image: ${cut(src, 160)}`);
    if (brokenStock > 0) notes.push(`${brokenStock} stock-photo image(s) not loaded (offline sandbox, fine)`);
    if ((images?.missingAltCount ?? 0) > 0) problems.push(`${images?.missingAltCount} image(s) without an alt attribute, e.g. ${(images?.missingAlt ?? []).slice(0, 3).map((s) => cut(s, 80)).join(' | ')}`);
    if ((audit.emptySections ?? []).length) problems.push(`empty section(s): ${(audit.emptySections ?? []).join(', ')}`);
    if ((audit.contrastCount ?? 0) > 0) {
      const worst = (audit.contrast ?? []).slice(0, 4).map((c) => `"${c.text}" in ${c.el} ${c.ratio}:1 (${c.color} on ${c.background})`).join('; ');
      problems.push(`low-contrast text: ${audit.contrastCount} element(s) below WCAG AA; worst: ${worst}`);
    }
    const t = audit.timing;
    if (t && (t.lcpMs != null || t.loadMs != null)) notes.push(`timing (dev server, software rendering, so only relative): LCP ${t.lcpMs ?? 'n/a'}ms, DOMContentLoaded ${t.domContentLoadedMs ?? 'n/a'}ms, load ${t.loadMs ?? 'n/a'}ms`);
    if (audit.title) notes.push(`title "${cut(audit.title, 80)}"`);
  }
  return { route, reached: true, problems, notes };
}

export function formatInspections(results: Inspection[]): string {
  const blocks = results.map((r) => {
    const head = !r.reached ? `${r.route}: NOT INSPECTED` : r.problems.length ? `${r.route}: ${r.problems.length} problem(s)` : `${r.route}: no problems found by the automatic checks`;
    return [head, ...r.problems.map((p) => `  - ${p}`), ...r.notes.map((n) => `  (${n})`)].join('\n');
  });
  const text = blocks.join('\n\n');
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n... output cut` : text;
}
