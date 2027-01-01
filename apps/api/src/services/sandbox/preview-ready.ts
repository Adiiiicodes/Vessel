// Real readiness of the web preview lane.
//
// `GET / < 500` — what `probePreviewPortHealthy` asks — is not evidence that a
// preview works: a 404 passes it, a framework error overlay is served with a
// 200, and a Next dev server whose `.next` was clobbered by a production build
// answers 200 while every chunk 404s. This asks what the user's browser needs:
// the document, then the script and stylesheet that make it run.
//
// Pure: `fetch` is injected, and the probe neither sleeps nor retries — the
// ensure ladder (preview-ensure.ts) owns retrying.
//
// THE ADDRESS. An earlier version dialed `127.0.0.1:<hostPort>`. A Vessel sandbox publishes
// no host port (ADR-0001), and from inside the API container that address is the
// API itself — so the caller passes the container's bridge IP (`reachableHost`
// / `getContainerEndpoints`) and the fixed in-container port.

/** The slice of a fetch `Response` the probes use. `headers` and `body` are optional so a test fake can be two fields. */
export interface PreviewResponse {
  status: number;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
}

export type PreviewFetch = (
  url: string,
  init?: { signal?: AbortSignal; redirect?: 'manual' },
) => Promise<PreviewResponse>;

/** `kind` says what failed, so the ladder and its log can tell a dead server from a broken one. */
export type PreviewProbe =
  | { ok: true; detail: string }
  | {
      ok: false;
      kind: 'down' | 'bad_page' | 'asset';
      reason: string;
      /** An asset that never ANSWERED (as opposed to answering non-200): a bundler still compiling it, not a missing file. */
      unanswered?: true;
    };

export interface PreviewProbeOptions {
  fetchImpl?: PreviewFetch;
  /** The document and each asset. */
  pageTimeoutMs?: number;
  /** The page to judge (default `/`): an imported app may have no root page. */
  route?: string;
}

/** A first request compiles the route in a dev server; 15 s is the earlier production value. */
const PAGE_TIMEOUT_MS = 15_000;

const defaultFetch: PreviewFetch = (url, init) => fetch(url, init);

/**
 * The most of a tenant's response this process will hold. The server on the
 * other end is tenant code: an endless 200 read with `res.text()` is buffered
 * until the abort timer fires, which over the local bridge is gigabytes and an
 * OOM kill of the API for every tenant. 2 MiB is far above any real document.
 */
export const MAX_PREVIEW_BODY_BYTES = 2 * 1024 * 1024;

/** Stop a response we are not going to read, so it does not hold a socket streaming until the timer fires. */
function discard(res: PreviewResponse): void {
  void res.body?.cancel().catch(() => undefined);
}

/** The body as text, or null when it is larger than `cap` (the rest is cancelled, never buffered). */
export async function readCappedText(res: PreviewResponse, cap = MAX_PREVIEW_BODY_BYTES): Promise<string | null> {
  if (Number(res.headers?.get('content-length')) > cap) {
    discard(res);
    return null;
  }
  if (!res.body) {
    // A real fetch Response always has a body stream for a 200 with content; this is a test fake or an empty reply.
    const text = await res.text();
    return text.length > cap ? null : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface PreviewPage {
  /** The status of the last response read (after at most one same-origin hop). */
  status: number;
  /** The URL that answered. */
  url: string;
  contentType: string;
  /** The body of a 200, or null: not a 200, or larger than the cap (`tooLarge`). */
  html: string | null;
  tooLarge: boolean;
}

/**
 * GET a preview document WITHOUT following redirects on the tenant's say-so.
 *
 * The dev server is tenant code and this process sits on the platform network:
 * a `302 Location: http://169.254.169.254/...` followed by `fetch` turns the
 * probe into a request forgery with a 200/not-200 oracle. So redirects are
 * manual, and exactly one hop is followed by hand, only when it stays on the
 * same `http://host:port` (an app that sends `/` to `/login` or `/en`). Anything
 * else is returned as the 3xx it is. Throws only when nothing answers.
 */
export async function fetchPreviewPage(get: PreviewFetch, pageUrl: string, timeoutMs: number): Promise<PreviewPage> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = pageUrl;
  let res = await get(url, { signal, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers?.get('location');
    let next: URL | null = null;
    try {
      next = location ? new URL(location, url) : null;
    } catch {
      next = null;
    }
    if (next && next.origin === new URL(url).origin) {
      discard(res);
      url = next.href;
      res = await get(url, { signal, redirect: 'manual' });
    }
  }
  const contentType = res.headers?.get('content-type') ?? '';
  if (res.status !== 200) {
    discard(res);
    return { status: res.status, url, contentType, html: null, tooLarge: false };
  }
  const html = await readCappedText(res);
  return { status: 200, url, contentType, html, tooLarge: html === null };
}

/**
 * Markers of a framework error page served with a 200. Deliberately tight: a
 * false positive costs a restart and a rebuild of a healthy preview, so plain
 * words ("Build Error" in prose, a page ABOUT application errors) must not match.
 */
const ERROR_PAGE = new RegExp(
  [
    'id=["\']__next_error__["\']',
    'Application error: a (?:client|server)-side exception has occurred',
    'Failed to compile',
    '>\\s*Build Error\\s*<',
  ].join('|'),
  'i',
);

/** Why this HTML is not a usable document, or null when it is. */
export function htmlProblem(html: string): string | null {
  if (!/<body[\s>]/i.test(html)) return 'the page has no <body>';
  if (html.length < 100) return `the page is an empty shell (${html.length} bytes)`;
  const marker = ERROR_PAGE.exec(html);
  if (marker) return `the page is a framework error page (${marker[0].slice(0, 60)})`;
  return null;
}

/** No real `<script>`/`<link>` tag is longer; a longer one is not parsed. */
const MAX_TAG_CHARS = 2_000;

/** Same-origin scripts and stylesheets, in document order, resolved against the page URL. Never throws. */
export function sameOriginAssets(html: string, pageUrl: string): { scripts: string[]; styles: string[] } {
  const origin = new URL(pageUrl).origin;
  const resolve = (raw: string): string | null => {
    try {
      const url = new URL(raw.replace(/&amp;/g, '&'), pageUrl);
      // A CDN script is not the preview: its failure says nothing about the dev server.
      return url.origin === origin ? url.href : null;
    } catch {
      return null;
    }
  };
  const scripts: string[] = [];
  const styles: string[] = [];
  const add = (list: string[], raw: string | undefined): void => {
    const u = raw ? resolve(raw) : null;
    if (u && !list.includes(u)) list.push(u);
  };
  // LINEAR on hostile input. The HTML is tenant-served and this runs on the API's
  // one event loop: the previous `<link\b[^>]*?\brel=...[^>]*?\bhref=` scans were
  // cubic on a run of unclosed tags (8 KB took 234 ms; 1 MB would pin every
  // tenant's requests for days, and no abort timer interrupts a regex). So: find
  // each tag start, take the tag up to its `>` (the position of the next `>` is
  // remembered, so a run of unclosed tags costs one scan, not one each), skip a
  // tag longer than any real one, and read attributes from that bounded string.
  let close = -1;
  for (const m of html.matchAll(/<(script|link)\b/gi)) {
    const at = m.index;
    if (close < at) close = html.indexOf('>', at);
    if (close === -1) break;
    if (close - at > MAX_TAG_CHARS) continue;
    const tag = html.slice(at, close);
    if ((m[1] ?? '').toLowerCase() === 'script') add(scripts, /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1]);
    else if (/\brel=["']stylesheet["']/i.test(tag)) add(styles, /\bhref=["']([^"']+)["']/i.exec(tag)?.[1]);
  }
  return { scripts, styles };
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/**
 * The document answers 200 with real HTML; then the assets that make it run
 * answer 200 too. For a Next page (its HTML names `/_next/static/*`) THAT asset
 * is the one checked, which is what catches a clobbered `.next`. Any other
 * framework (Vite, a static server) is held to the same rule for its first
 * script and stylesheet, and a page that references none is accepted on its
 * HTML alone: requiring a Next path of a Vite app would fail every healthy
 * imported repo.
 *
 * SERVING BUT NOT JUDGED. An earlier version probed an entry route it had computed
 * for an app it had generated; here the workspace is any repo. A live server that
 * answers `/` with JSON, a 404 (an app with only `/dashboard`), a 401 or a
 * redirect off this origin is healthy and simply has no document at this URL
 * to hold to the rule. Reading those as broken restarted and rebuilt a working
 * server after every turn and could spend a repair turn on a non-problem, so
 * they pass with a `detail` that says nothing was judged. A 5xx is still a
 * failure: the server itself says the page is broken.
 */
export async function probeWebReady(
  host: string,
  port: number,
  opts: PreviewProbeOptions = {},
): Promise<PreviewProbe> {
  const get = opts.fetchImpl ?? defaultFetch;
  const timeout = opts.pageTimeoutMs ?? PAGE_TIMEOUT_MS;
  const route = opts.route ?? '/';
  let page: PreviewPage;
  try {
    page = await fetchPreviewPage(get, `http://${host}:${port}${route}`, timeout);
  } catch (e) {
    return { ok: false, kind: 'down', reason: `GET ${route} did not answer: ${message(e)}` };
  }
  if (page.status >= 500) return { ok: false, kind: 'bad_page', reason: `GET ${route} answered ${page.status}` };
  if (page.status !== 200) return { ok: true, detail: `${route} answered ${page.status} from a live server (not judged)` };
  if (page.html === null) {
    return { ok: false, kind: 'bad_page', reason: `GET ${route} answered more than ${MAX_PREVIEW_BODY_BYTES} bytes` };
  }
  // A missing header is judged as HTML: a static server may send none.
  if (page.contentType && !/html/i.test(page.contentType)) {
    return { ok: true, detail: `${route} 200 ${page.contentType.slice(0, 40)} (not a document, not judged)` };
  }
  const html = page.html;
  const problem = htmlProblem(html);
  if (problem) return { ok: false, kind: 'bad_page', reason: problem };
  const { scripts, styles } = sameOriginAssets(html, page.url);
  const next = (list: string[]): string | undefined => list.find((u) => u.includes('/_next/static/'));
  const targets = [
    ...new Set([next(scripts) ?? scripts[0], next(styles) ?? styles[0]].filter((u): u is string => Boolean(u))),
  ];
  for (const url of targets) {
    try {
      const res = await get(url, { signal: AbortSignal.timeout(timeout), redirect: 'manual' });
      // Only the status is wanted; the body would otherwise stream until the timer.
      discard(res);
      // A redirect is never followed (see fetchPreviewPage) and is not the 404 of a clobbered build.
      if (res.status >= 300 && res.status < 400) continue;
      if (res.status !== 200) return { ok: false, kind: 'asset', reason: `${new URL(url).pathname} answered ${res.status}` };
    } catch (e) {
      return { ok: false, kind: 'asset', unanswered: true, reason: `${new URL(url).pathname} did not answer: ${message(e)}` };
    }
  }
  return { ok: true, detail: `${route} 200, ${html.length} bytes, ${targets.length} asset(s)` };
}
