// The page sweep: ask the LIVE preview for every page the app declares.
//
// The harness typechecks and builds before it stops, which proves the app
// COMPILES. It says nothing about a page that throws at request time — a
// `headers()` call, `searchParams`, a database read — and the dev server that
// serves the preview does: a route that crashes there is a page the user sees
// crashed. `route.gate.ts` already probes, but only the routes it is handed
// (eight, static, no links followed), so a dynamic `/blog/[slug]` page is never
// requested by anything. This is a lean page check, in Vessel's gate
// shape:
//
//   • every App Router page of the file tree, not the first few;
//   • the same-origin links those pages render, ONE level, which is the only
//     way to get a concrete URL for a dynamic route;
//   • one retry of a 5xx after a pause (see TRANSIENT_5XX_RETRY_MS);
//   • bounded in pages, in time, and in bytes read per page.
//
// A page is accepted when it answers below 400 (a same-origin redirect is
// followed to its target), or with a deliberate 401/403 (a page behind a
// sign-in), and carries no Next error marker. Any other 4xx is a finding: a
// page the app links to must render.
//
// A request that cannot CONNECT says nothing about the code. It is counted as
// `unanswered`, never as a finding, and a sweep where nothing answered is
// `skipped` — handing a dead dev server to a model as a code defect sends it
// rewriting working files.

import {
  failed,
  passed,
  skipped,
  truncate,
  type Finding,
  type Gate,
  type GateContext,
  type GateResult,
} from './gate.js';
import type { VerificationRecipe } from '../stack-detector.js';

// ---------------------------------------------------------------------------
// What the app declares
// ---------------------------------------------------------------------------

/** Cap on page files read. A 200-page app is already far past what a sweep requests. */
export const PAGE_FIND_LIMIT = 200;

/**
 * One exec: the App Router's page files, relative to `workDir`.
 *
 * `|| true` because a workspace with no `app/` at all must read as "no pages",
 * never as a failed exec.
 */
export function declaredPagesCommand(workDir: string): string {
  const names = ['page.tsx', 'page.jsx', 'page.ts', 'page.js', 'page.mdx']
    .map((n) => `-name '${n}'`)
    .join(' -o ');
  return (
    `cd ${JSON.stringify(workDir)} 2>/dev/null && ` +
    `find app src/app -type f \\( ${names} \\) 2>/dev/null | head -${PAGE_FIND_LIMIT} || true`
  );
}

const PAGE_FILE = /^(?:\.\/)?(?:src\/)?app\/(.*?)\/?page\.(?:tsx|jsx|ts|js|mdx)$/;

export interface DeclaredPages {
  /** Pages with a concrete URL: `/`, `/about`. */
  routes: string[];
  /** Pages with a dynamic segment, as URL patterns: `/blog/[slug]`. */
  dynamic: string[];
}

/**
 * Page file paths → the URLs that serve them. Pure.
 *
 *   app/page.tsx                    → /
 *   src/app/(marketing)/x/page.tsx  → /x            (a route group is not a URL segment)
 *   app/blog/[slug]/page.tsx        → /blog/[slug]  (dynamic: no concrete value to request)
 *   app/@modal/…, app/(.)photo/…, app/_lib/…        → ignored (a slot, an intercepted
 *                                     route and a private folder have no URL of their own)
 *
 * `/` is NOT forced in: an imported App Router app can have pages and no root
 * page, and its `/` answers 404 while it is perfectly healthy.
 */
export function declaredPages(pagePaths: readonly string[]): DeclaredPages {
  const routes = new Set<string>();
  const dynamic = new Set<string>();
  for (const raw of pagePaths) {
    const m = PAGE_FILE.exec(raw.trim().replace(/\\/g, '/'));
    if (!m) continue;
    const all = (m[1] ?? '').split('/').filter((s) => s.length > 0);
    if (all.some((s) => s.startsWith('@') || s.startsWith('_') || /^\(\.+\)/.test(s))) continue;
    const segs = all.filter((s) => !(s.startsWith('(') && s.endsWith(')')));
    const route = `/${segs.join('/')}`;
    if (segs.some((s) => s.startsWith('['))) dynamic.add(route);
    else routes.add(route);
  }
  return { routes: [...routes], dynamic: [...dynamic] };
}

/** Does a concrete path (`/blog/hello`) fit a dynamic pattern (`/blog/[slug]`)? `[...rest]` takes one segment or more, `[[...rest]]` none or more. */
export function fitsPattern(path: string, pattern: string): boolean {
  const have = (path.split('?')[0] ?? '').split('/').filter(Boolean);
  const want = pattern.split('/').filter(Boolean);
  for (let i = 0; i < want.length; i++) {
    const segment = want[i] as string;
    if (/^\[\[?\.\.\./.test(segment)) return have.length > i || segment.startsWith('[[');
    if (have[i] === undefined) return false;
    if (!/^\[.*\]$/.test(segment) && segment !== have[i]) return false;
  }
  return have.length === want.length;
}

/**
 * The no-regression page check: pages that existed before a change and are
 * gone after it. Static routes and dynamic patterns alike — a deleted
 * `app/blog/[slug]/page.tsx` is a lost page too.
 *
 * The sweep cannot see this: a deleted page is simply not in the tree any more,
 * so nothing requests it. Read from the file tree, no network, no model.
 *
 * `null` when there is no verdict to give: no baseline, or the tree declares no
 * page NOW (the read failed, or the app moved off the App Router). An
 * inconclusive read must never be reported as "every page was deleted".
 */
export function lostPages(before: readonly string[], after: readonly string[]): string[] | null {
  if (before.length === 0 || after.length === 0) return null;
  const have = new Set(after);
  return before.filter((r) => !have.has(r));
}

/** Every page a tree declares, as one list — the shape the no-regression baseline is stored in. */
export function pageSet(pagePaths: readonly string[]): string[] {
  const { routes, dynamic } = declaredPages(pagePaths);
  return [...routes, ...dynamic];
}

// ---------------------------------------------------------------------------
// Reading one answer
// ---------------------------------------------------------------------------

/**
 * Next's own error-overlay and error-digest strings. Deliberately specific: a
 * false positive sends a working app into a pointless repair.
 *
 * "This page could not be found" is NOT here, on purpose. Next's dev server
 * inlines the router's not-found boilerplate into the flight payload of
 * ordinary 200 pages, so a substring scan for it hits every healthy route (an
 * earlier version measured exactly that: a working /contact reported as missing
 * three times running). A missing page answers with a real 404, so the STATUS is
 * the signal.
 */
const ERROR_MARKERS = [
  '__next_error__',
  'nextjs-portal',
  'Unhandled Runtime Error',
  'Application error: a server-side exception',
];

/** The first line of the error a framework error page carries, if it carries one. */
function errorLine(body: string): string | null {
  const patterns = [
    // The tag's attributes are BOUNDED and cannot cross a `<`. `<h2[^>]*>` rescans
    // to the next `>` from every `<h2`, so a 512 KB body of `<h2 <h2 <h2 …` held
    // the API's event loop for over a minute — longer than the budget whose timer
    // it was blocking.
    /<h2[^<>]{0,200}>([^<]{4,200})<\/h2>/,
    /"message"\s*:\s*"((?:[^"\\]|\\.){4,200})"/,
    /Error:\s*([^\n<]{4,200})/,
  ];
  for (const p of patterns) {
    const text = p.exec(body)?.[1];
    const first = text?.split(/\\n|\n/)[0]?.trim();
    if (first) return truncate(first);
  }
  return null;
}

/** Why this answer is not the page, or `null` when it is. */
export function pageError(status: number, body: string): string | null {
  if (status >= 500) {
    const reason = errorLine(body);
    return reason ? `HTTP ${status}: ${reason}` : `HTTP ${status} from the running app`;
  }
  if (status === 404) return 'HTTP 404: this route does not exist';
  // A deliberate 401/403 is a page behind a sign-in doing its job.
  if (status >= 400 && status !== 401 && status !== 403) return `HTTP ${status} from the running app`;
  for (const m of ERROR_MARKERS) {
    if (body.includes(m)) {
      const reason = errorLine(body);
      return reason ? `${m}: ${reason}` : m;
    }
  }
  return null;
}

/** Decode an HTML attribute once, as the browser does before resolving its URL. */
function decodeHref(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (entity, name: string) => {
    if (name.startsWith('#')) {
      const hex = name[1]?.toLowerCase() === 'x';
      const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point)
        : '�';
    }
    const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
    return named[name.toLowerCase()] ?? entity;
  });
}

/**
 * `html` without its `open … close` blocks. An unterminated block takes the rest
 * of the document with it, as it does in a browser.
 *
 * A forward walk and not `open[\s\S]*?close`: that lazy scan runs to the end of
 * the body from EVERY opener that has no closer, so a tenant page of repeated
 * `<!--` (512 KB of it) blocked the event loop for 25 s per request, and every
 * other workspace's requests with it. Here each character is passed once.
 */
function withoutBlocks(html: string, open: RegExp, close: RegExp): string {
  let out = '';
  let at = 0;
  for (;;) {
    open.lastIndex = at;
    const start = open.exec(html);
    if (!start) return out + html.slice(at);
    out += html.slice(at, start.index);
    close.lastIndex = open.lastIndex;
    if (!close.exec(html)) return out;
    at = close.lastIndex;
  }
}

/** A query key that names a credential. Such a link is never requested: its URL would land in the dev server's log. */
const SENSITIVE_KEY = /token|password|secret|credential|signature|api[_-]?key|authorization|auth|session|jwt|^code$|^key$/i;

/**
 * The same-origin document links a page renders. Pure.
 *
 * Document links only: no scripts, no `mailto:`, no API calls, no downloads, no
 * assets, nothing off-origin, nothing that carries a credential in its query.
 */
export function sameOriginLinks(body: string, currentRoute: string, max: number): string[] {
  const origin = 'http://tenant-app.invalid';
  const html = withoutBlocks(withoutBlocks(body, /<script\b/gi, /<\/script\s*>/gi), /<!--/g, /-->/g);
  const routes = new Set<string>();
  for (const anchor of html.matchAll(/<a\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    // Whole quoted values are consumed: a title containing ` href=...` is copy,
    // not a second attribute, and a `>` inside it does not close the tag.
    const attributes = [
      ...anchor[0].matchAll(/\s([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g),
    ];
    if (attributes.some((a) => a[1]?.toLowerCase() === 'download')) continue;
    const href = attributes.find((a) => a[1]?.toLowerCase() === 'href');
    const value = decodeHref(href?.[2] ?? href?.[3] ?? href?.[4] ?? '').trim();
    if (!value || value.startsWith('#')) continue;
    try {
      const url = new URL(value, new URL(currentRoute, origin));
      if (url.origin !== origin) continue;
      const route = url.pathname;
      if (/^\/(?:api|_next)(?:\/|$)/.test(route) || /\.[a-z0-9]{1,8}$/i.test(route)) continue;
      if ([...url.searchParams.keys()].some((k) => SENSITIVE_KEY.test(k)) || SENSITIVE_KEY.test(url.hash)) continue;
      // A query can be required to render a document; a hash is client-side only.
      routes.add(route + url.search);
      if (routes.size >= max) break;
    } catch {
      /* an invalid href is not a document we can request */
    }
  }
  return [...routes];
}

// ---------------------------------------------------------------------------
// Fetching a tenant page
// ---------------------------------------------------------------------------

/**
 * Bytes read of one page. The body is tenant-controlled, so it is never read
 * whole: half a megabyte holds any error page and the nav of any real page.
 */
export const MAX_PAGE_BODY_BYTES = 512 * 1024;

/** Same-origin redirect hops followed (`/` → `/en` → `/en/home`). A loop ends here as a 3xx, which is accepted. */
export const MAX_SAME_ORIGIN_REDIRECTS = 3;

/**
 * GET one path of a tenant's app, for a check — never for a user.
 *
 * The app is tenant code, so every part of the exchange is bounded:
 *   • the path must resolve inside `origin` (`//evil.example/x` does not);
 *   • redirects are followed BY HAND and only within `origin`. An off-origin
 *     `Location` is returned as the 3xx it is and never requested — otherwise a
 *     generated app could point this process at any address it can route to;
 *   • one timeout covers every hop and the body read;
 *   • the body is cut at MAX_PAGE_BODY_BYTES.
 *
 * Throws when the app cannot be reached; the sweep counts that as `unanswered`.
 */
export async function fetchTenantPage(
  origin: string,
  path: string,
  options: { timeoutMs: number; signal?: AbortSignal | undefined; fetchImpl?: typeof fetch | undefined },
): Promise<{ status: number; body: string }> {
  const doFetch = options.fetchImpl ?? fetch;
  const base = new URL(origin);
  let url = new URL(path, base);
  if (url.origin !== base.origin) throw new Error('path is outside the preview origin');
  // One clock for every hop and the body read. Built by hand: `AbortSignal.any`
  // is not in this project's lib types.
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (options.signal?.aborted) controller.abort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(onAbort, options.timeoutMs);
  const signal = controller.signal;
  try {
    for (let hop = 0; ; hop++) {
      const res = await doFetch(url, { redirect: 'manual', signal, headers: { accept: 'text/html' } });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (location !== null && hop < MAX_SAME_ORIGIN_REDIRECTS) {
        await res.body?.cancel().catch(() => undefined);
        let next: URL | null = null;
        try {
          next = new URL(location, url);
        } catch {
          /* an unparseable Location is not followed */
        }
        if (!next || next.origin !== base.origin) return { status: res.status, body: '' };
        url = next;
        continue;
      }
      return { status: res.status, body: await readBounded(res, signal) };
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function readBounded(res: Response, signal: AbortSignal): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  // A body that stalls mid-stream does not reject on its own once the headers
  // are in; cancelling the reader on abort is what ends the read.
  const stop = (): void => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes < MAX_PAGE_BODY_BYTES && !signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
    }
  } finally {
    signal.removeEventListener('abort', stop);
    await reader.cancel().catch(() => undefined);
  }
  if (signal.aborted) throw new Error('the page did not finish answering in time');
  return Buffer.concat(chunks).subarray(0, MAX_PAGE_BODY_BYTES).toString('utf8');
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

export interface PageSweepPlan {
  /** Pages requested at most, declared and linked together. */
  maxRoutes: number;
  /** The whole sweep, cold compiles included. Checked between requests. */
  budgetMs: number;
  /** Requests in flight at once. The container's CPU is also compiling. */
  concurrency: number;
  /** The pause before a 5xx route is asked once more. */
  retry5xxMs: number;
}

/**
 * A 5xx right after an edit is often `next dev` mid-recompile ("Cannot read
 * properties of null (reading 'useContext')" from a stale React instance) and is
 * gone on the next request. An earlier version measured it: 2 of 5 runs paid a 50 s repair
 * turn for an error the repair could not find and the recheck did not see. One
 * retry after this pause; a real error answers 5xx again.
 */
export const TRANSIENT_5XX_RETRY_MS = 3_000;

/**
 * An earlier version swept 40 pages in 150 s after a one-shot generation. This runs after
 * an interactive turn, with the user waiting on the reply, so it is cut to what
 * a minute buys: 25 pages (the cap `route-warmer` uses for the same reason) at
 * three in flight.
 */
export const DEFAULT_PAGE_SWEEP: PageSweepPlan = {
  maxRoutes: 25,
  budgetMs: 60_000,
  concurrency: 3,
  retry5xxMs: TRANSIENT_5XX_RETRY_MS,
};

export interface PageSweepFinding {
  route: string;
  status: number;
  /** `HTTP 500: <first line of the error>`. */
  error: string;
  /** Set for a page reached through a link rather than the file tree. */
  linkedFrom?: string | undefined;
}

export interface PageSweep {
  findings: PageSweepFinding[];
  /** Routes requested, answered or not. */
  requested: string[];
  /** Routes that never answered: a dev-server problem, not a finding about the code. */
  unanswered: string[];
  /** The sweep stopped at its budget with routes still queued. */
  budgetExhausted: boolean;
  /** Dynamic routes nothing linked to, so no concrete URL could be asked for. */
  skippedDynamic: string[];
  /** Routes that answered 5xx once and rendered on the retry. */
  recovered: string[];
}

/**
 * Request `routes`, then the links they render (one level). Never throws.
 */
export async function sweepPages(input: {
  routes: readonly string[];
  dynamic?: readonly string[] | undefined;
  probe: (path: string) => Promise<{ status: number; body: string }>;
  plan: PageSweepPlan;
  aborted?: (() => boolean) | undefined;
  now?: (() => number) | undefined;
  /**
   * Each finding as it is established. A caller with its own deadline reads the
   * findings from here: the returned sweep does not exist until the last request
   * has ended, and a deadline that fires first would otherwise discard real 500s.
   */
  onFinding?: ((finding: PageSweepFinding) => void) | undefined;
}): Promise<PageSweep> {
  const { plan, probe } = input;
  const now = input.now ?? Date.now;
  const started = now();
  const queue: string[] = [...new Set(input.routes)].slice(0, plan.maxRoutes);
  // Only a page from the file tree has its links followed. Following links of
  // links walks a paginated list or a calendar until the cap, for no new route.
  const declared = new Set(queue);
  const linkedFrom = new Map<string, string>();
  const requested: string[] = [];
  const findings: PageSweepFinding[] = [];
  const missed: string[] = [];
  const recovered: string[] = [];
  let budgetExhausted = false;
  let cursor = 0;

  const one = async (route: string): Promise<'ok' | 'missed'> => {
    if (!requested.includes(route)) requested.push(route);
    try {
      let res = await probe(route);
      let err = pageError(res.status, res.body);
      // No retry once its pause would end past the budget: the pause plus a second
      // request is up to another request-timeout of sweep nobody budgeted for.
      const retryFits = now() - started + plan.retry5xxMs <= plan.budgetMs;
      if (err !== null && res.status >= 500 && !input.aborted?.() && retryFits) {
        await new Promise((resolve) => setTimeout(resolve, plan.retry5xxMs));
        const again = await probe(route).catch(() => null);
        if (again && pageError(again.status, again.body) === null) {
          recovered.push(route);
          res = again;
          err = null;
        }
      }
      if (err !== null) {
        const finding = { route, status: res.status, error: err, linkedFrom: linkedFrom.get(route) };
        findings.push(finding);
        input.onFinding?.(finding);
      } else if (declared.has(route) && res.status >= 200 && res.status < 400) {
        for (const linked of sameOriginLinks(res.body, route, plan.maxRoutes)) {
          if (queue.length >= plan.maxRoutes) break;
          if (queue.includes(linked)) continue;
          linkedFrom.set(linked, route);
          queue.push(linked);
        }
      }
      return 'ok';
    } catch {
      return 'missed';
    }
  };

  // The queue GROWS while a request is in flight (its page's links), so an empty
  // queue only ends a worker when nobody is still requesting. An earlier loop read
  // `queue[cursor++]` and returned on undefined: every idle worker pushed the
  // cursor past the end and quit, so the links the last worker then appended at
  // those indexes were never requested — with one root page and three workers,
  // the first two links of the home page, silently, and their dynamic routes
  // reported as "nothing links here".
  let inFlight = 0;
  let idle: Array<() => void> = [];
  const worker = async (): Promise<void> => {
    for (;;) {
      if (input.aborted?.()) return;
      if (now() - started > plan.budgetMs) {
        budgetExhausted ||= cursor < queue.length;
        return;
      }
      if (cursor >= queue.length) {
        if (inFlight === 0) return;
        await new Promise<void>((resolve) => idle.push(resolve));
        continue;
      }
      const route = queue[cursor++] as string;
      inFlight++;
      const outcome = await one(route);
      inFlight--;
      if (outcome === 'missed') missed.push(route);
      const waiting = idle;
      idle = [];
      for (const wake of waiting) wake();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, plan.concurrency) }, worker));

  // `next dev` compiles a route on its first request, so a cold route can miss
  // the probe's timeout while the server is healthy. When the server answered
  // ANYTHING, each missed route is asked once more (its compile kept running
  // meanwhile); one that still does not answer is a liveness problem.
  const unanswered: string[] = [];
  const serverAnswered = missed.length < requested.length;
  for (const route of missed) {
    if (serverAnswered && !input.aborted?.() && now() - started <= plan.budgetMs) {
      if ((await one(route)) === 'ok') continue;
    }
    unanswered.push(route);
  }
  const skippedDynamic = (input.dynamic ?? []).filter((p) => !requested.some((r) => fitsPattern(r, p)));
  return { findings, requested, unanswered, budgetExhausted, skippedDynamic, recovered };
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export interface PageSweepGateResult extends GateResult {
  /** Absent when the sweep never started. */
  sweep?: PageSweep | undefined;
}

function toFinding(f: PageSweepFinding): Finding {
  const via = f.linkedFrom ? ` (linked from ${f.linkedFrom})` : '';
  const message = truncate(`${f.route}${via} → ${f.error}`);
  return { gate: 'route', file: f.route, message, raw: message };
}

/** The sweep understands the Next.js App Router and nothing else; for every other stack it does not run. */
export function pageSweepApplies(recipe: VerificationRecipe): boolean {
  return recipe.stack === 'next' && recipe.gates.route.applicable;
}

/**
 * Sweep a workspace, reporting what was and was not requested beside the verdict.
 *
 * `pagePaths` lets a caller that has already listed the page files (the
 * no-regression check needs the same list) skip the second `find`.
 */
export async function sweepWorkspacePages(
  ctx: GateContext,
  options: {
    plan?: PageSweepPlan | undefined;
    pagePaths?: readonly string[] | undefined;
    /** Each finding as it is found — see `sweepPages`' `onFinding`. */
    onFinding?: ((finding: Finding) => void) | undefined;
  } = {},
): Promise<PageSweepGateResult> {
  const started = Date.now();
  const took = (): number => Date.now() - started;
  if (!ctx.probe) return skipped('no preview is running to sweep', 'not-applicable', took());

  let pagePaths = options.pagePaths;
  if (!pagePaths) {
    try {
      pagePaths = (await ctx.exec(declaredPagesCommand(ctx.workDir))).split('\n');
    } catch {
      return skipped('the page files could not be listed', 'error', took());
    }
  }
  const { routes, dynamic } = declaredPages(pagePaths);
  if (routes.length === 0) {
    return skipped(
      dynamic.length > 0
        ? 'every page has a dynamic segment — there is no concrete URL to request'
        : 'no App Router pages found',
      'not-applicable',
      took(),
    );
  }

  const sweep = await sweepPages({
    routes,
    dynamic,
    probe: ctx.probe,
    plan: options.plan ?? DEFAULT_PAGE_SWEEP,
    aborted: () => ctx.abortSignal?.aborted === true,
    onFinding: (f) => options.onFinding?.(toFinding(f)),
  });
  if (ctx.abortSignal?.aborted) return { ...skipped('the run was cancelled', 'cancelled', took()), sweep };
  // Nothing answered ⇒ nothing was verified. `skipped`, never `passed`: an empty
  // finding list here is the absence of information, not the absence of defects.
  if (sweep.unanswered.length === sweep.requested.length) {
    return { ...skipped('the preview never answered — the pages were never checked', 'error', took()), sweep };
  }
  if (sweep.findings.length === 0) return { ...passed(took()), sweep };
  return { ...failed(sweep.findings.map(toFinding), took()), sweep };
}

/**
 * The sweep in the shape every other gate has.
 *
 * Its id is `route` because it IS the route check, done thoroughly, and
 * `GateId` is a closed union keyed into every recipe. It is deliberately NOT in
 * `CLEAN_BUILD_GATES`: that sequence already runs `routeGate`, and swapping it
 * is a decision for the generation pipeline, not a side effect of this file.
 */
export const pageSweepGate: Gate = {
  id: 'route',
  applies: pageSweepApplies,
  probe: (ctx) => sweepWorkspacePages(ctx),
};
