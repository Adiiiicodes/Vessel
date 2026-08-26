// Preview proxy primitives — host parsing, SSRF guard, header rules, upstream
// port selection, and the raw HTTP + WebSocket proxy used by the preview server.

import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { FastifyBaseLogger } from 'fastify';
import type { PreviewTarget } from './preview.types.js';

// Base headers always safe to forward to the user's dev server. Everything else
// is dropped UNLESS it matches an Expo prefix below (manifest negotiation).
// `host` is forwarded deliberately: it preserves the public preview subdomain so
// Metro/Expo build correct absolute URLs if they fall back to the Host header
// (EXPO_PACKAGER_PROXY_URL is primary). Forwarding it to a loopback-bound dev
// server is harmless — Metro does not virtual-host.
const BASE_FORWARDED_HEADERS = new Set([
  'host',
  'content-type',
  'content-length',
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'pragma',
  'range',
  'if-none-match',
  'if-modified-since',
  'user-agent',
  'origin',
  'referer',
  // The mobile app authenticates to its companion backend with a Bearer token,
  // and cross-origin JSON POSTs trigger a CORS preflight — forward these so the
  // open `api-<id>` backend lane works (harmless for the web/expo lanes).
  'authorization',
  'access-control-request-method',
  'access-control-request-headers',
]);

// Expo Go performs manifest content-negotiation with `expo-*` / `eas-*` headers
// (expo-platform, expo-protocol-version, expo-runtime-version, eas-client-id,
// …). The proxy MUST pass these through or the phone can't load the bundle.
const FORWARDED_HEADER_PREFIXES = ['expo-', 'eas-', 'x-expo-'];

/**
 * Extra request headers forwarded ONLY on the ADMIN lane, whose upstream is our
 * own admin runtime on loopback — never a user's generated app.
 *
 * `cookie` is the one that matters. The runtime's session is an HttpOnly cookie
 * (`md_admin_<projectId>`) and its middleware bounces every request arriving
 * without it to `/unauthorized?reason=session`. `cookie` is deliberately absent
 * from the general allowlist above — a sandbox running untrusted generated code
 * must never receive the browser's `.microdolphin.com` cookies — so before this
 * set existed the per-project host could SET a session and then never send it
 * back: the panel minted a cookie on `/?token=…`, redirected to `/`, and bounced
 * to `/unauthorized?reason=session` forever. The shared `admin-panel.<suffix>`
 * host was unaffected because nginx proxies it straight to :3200, skipping here.
 *
 * The `x-forwarded-*` trio mirrors exactly what nginx already sends that shared
 * host, so the runtime sees the same scheme on both and marks the session cookie
 * `Secure` on the per-project host too.
 */
export const ADMIN_LANE_FORWARDED_HEADERS: ReadonlySet<string> = new Set([
  'cookie',
  'x-forwarded-proto',
  'x-forwarded-for',
  'x-real-ip',
]);

/** Response headers we strip so the web preview can be framed in our app iframe. */
const STRIPPED_RESPONSE_HEADERS = ['x-frame-options', 'content-security-policy'];

// When the iframe opens before the in-container dev server is listening,
// localhost:<previewPort> is REFUSED for a few seconds. Returning a bare 502
// there is a dead end — nothing retries it, so the preview stays broken until a
// manual refresh. Instead we detect connection-level errors, serve a
// self-refreshing page, and (debounced) self-heal the dev server, so the iframe
// recovers on its own the moment the server is listening.
const UPSTREAM_CONN_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EAI_AGAIN',
]);

export function isUpstreamConnError(err: unknown): boolean {
  const code = (err as { code?: string } | null | undefined)?.code;
  if (code && UPSTREAM_CONN_ERROR_CODES.has(code)) return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : '';
  return msg.includes('socket hang up') || msg.includes('econnrefused');
}

// Iframe document loads + hard navigations send `Accept: text/html`; asset / RSC
// / XHR fetches do not (they get the JSON 503, and are re-fetched once the
// auto-refreshing document finally renders the real app).
export function wantsHtmlDocument(headers: IncomingMessage['headers']): boolean {
  const accept = headers.accept;
  return typeof accept === 'string' && accept.includes('text/html');
}

// Self-contained interstitial shown inside the preview iframe while the dev
// server is (re)starting. Auto-refreshes (meta + JS) so it heals itself with no
// user action. No external assets, so it renders even before the app is up.
export function previewInterstitialHtml(): string {
  const refreshSecs = 3;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="${refreshSecs}">
<title>Starting your preview…</title>
<style>
:root{color-scheme:dark}
html,body{height:100%;margin:0}
body{display:flex;align-items:center;justify-content:center;background:#0b0b0f;color:#e7e7ea;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.box{max-width:560px;padding:32px;text-align:center}
.spinner{width:34px;height:34px;margin:0 auto 20px;border:3px solid #2a2a35;border-top-color:#6366f1;border-radius:50%;animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
h1{font-size:18px;margin:0 0 6px;font-weight:600}
p{margin:6px 0;color:#9a9aa5}
button{margin-top:16px;padding:9px 18px;border:0;border-radius:8px;background:#6366f1;color:#fff;font:inherit;cursor:pointer}
</style></head>
<body><div class="box">
<div class="spinner"></div>
<h1>Starting your preview…</h1>
<p>Your sandbox is booting. This page refreshes itself; no need to reload.</p>
<button onclick="location.reload()">Reload now</button>
<script>setTimeout(function(){location.reload();},${refreshSecs * 1000});</script>
</div></body></html>`;
}

function isForwardableRequestHeader(name: string, extra?: ReadonlySet<string>): boolean {
  const lower = name.toLowerCase();
  if (BASE_FORWARDED_HEADERS.has(lower)) return true;
  if (extra?.has(lower)) return true;
  return FORWARDED_HEADER_PREFIXES.some((p) => lower.startsWith(p));
}

/**
 * Build the header set forwarded upstream. The original `Host` (the public
 * preview subdomain) is preserved so Metro/Expo construct correct absolute URLs
 * when they fall back to the Host header (EXPO_PACKAGER_PROXY_URL is primary).
 *
 * `extra` widens the allowlist for ONE lane only — see
 * {@link ADMIN_LANE_FORWARDED_HEADERS}. It is a parameter rather than a constant
 * because what is safe to hand our own runtime is not safe to hand a sandbox.
 */
export function buildPreviewProxyHeaders(
  incoming: IncomingMessage['headers'],
  extra?: ReadonlySet<string>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined && isForwardableRequestHeader(key, extra)) {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

/**
 * Extract the projectId from a preview Host header. A preview host is
 * `<projectId><suffix>` where suffix starts with '.', e.g.
 * '.preview.microdolphin.com' (prod) or '.192.168.0.10.nip.io' (local). Returns
 * null for any host that isn't a single-label preview subdomain.
 */
export function extractProjectIdFromHost(
  hostHeader: string | undefined,
  suffix: string,
): string | null {
  if (!suffix) return null;
  const host = (hostHeader ?? '').split(':')[0]!.toLowerCase();
  const suf = suffix.toLowerCase();
  if (!host.endsWith(suf)) return null;
  const label = host.slice(0, host.length - suf.length);
  // Single DNS label only — a projectId is a UUID (no dots).
  if (!label || label.includes('.')) return null;
  return label;
}

// ── Admin lane path rewriting ───────────────────────────────────────────────
//
// The admin runtime is ONE Next app serving every project under `/p/<projectId>`
// (its `proxy.ts` matcher is `/p/:path*`). The per-project host
// `admin-<projectId><suffix>` exists so a user can bookmark a clean address, so
// the proxy maps that host's ROOT onto that project's subtree:
//
//   admin-<id>.host/                 →  127.0.0.1:3200/p/<id>
//   admin-<id>.host/pages/home       →  127.0.0.1:3200/p/<id>/pages/home
//   admin-<id>.host/_next/static/…   →  127.0.0.1:3200/_next/static/…   (untouched)
//
// The runtime sets NO basePath/assetPrefix — it assumes it owns the root of its
// host — so `/_next/*`, its own `/api/*` route handlers and `/unauthorized` must
// pass through UNPREFIXED or the panel loads a shell with no JS and no data.

/**
 * Paths the admin runtime serves at the root of its host regardless of project.
 * Prefixing these with `/p/<id>` 404s the asset (blank panel) or the API call
 * (every save/publish fails), so they are forwarded verbatim.
 */
const ADMIN_ROOT_PATHS = [
  '/_next/',
  '/api/',
  '/unauthorized',
  '/favicon.ico',
  '/robots.txt',
  '/__nextjs',
];

/**
 * Name of the admin runtime's per-project session cookie.
 *
 * MUST mirror `admin-runtime/src/lib/auth/session.ts` (`sessionCookieName`). The
 * proxy only ever READS it — to decide whether an arriving request already has a
 * session or needs to be bounced through the handoff mint. It never mints, never
 * validates and never sets it; the runtime and core-services remain the only
 * authorities. Drift here costs a redundant bounce, never an auth bypass.
 */
export function adminSessionCookieName(projectId: string): string {
  return `md_admin_${projectId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

/** `/p/<projectId>`, percent-encoded exactly as the runtime's routes expect. */
function adminProjectPrefix(projectId: string): string {
  return `/p/${encodeURIComponent(projectId)}`;
}

function splitPath(raw: string | undefined): { pathname: string; suffix: string } {
  const url = raw ?? '/';
  const cut = url.search(/[?#]/);
  if (cut < 0) return { pathname: url, suffix: '' };
  return { pathname: url.slice(0, cut), suffix: url.slice(cut) };
}

/**
 * Map a request URL arriving on `admin-<projectId>` onto the runtime's real path.
 *
 * IDEMPOTENT: a URL that already carries the `/p/<id>` prefix is returned
 * unchanged. That matters because the runtime issues same-host redirects
 * containing the prefix (it strips `?token=` with a 307), and a browser that
 * follows one before the Location rewrite lands must not get `/p/<id>/p/<id>`.
 */
export function adminLaneUpstreamPath(rawUrl: string | undefined, projectId: string): string {
  const { pathname, suffix } = splitPath(rawUrl);
  const prefix = adminProjectPrefix(projectId);
  if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return `${pathname}${suffix}`;
  if (ADMIN_ROOT_PATHS.some((p) => pathname === p || pathname.startsWith(p))) {
    return `${pathname}${suffix}`;
  }
  const rest = pathname === '/' ? '' : pathname;
  return `${prefix}${rest}${suffix}`;
}

/**
 * Inverse of {@link adminLaneUpstreamPath} for a `Location:` response header, so
 * the runtime's internal `/p/<id>/…` redirects surface as the clean per-project
 * URL the user bookmarked. Absolute URLs pointing at another host are left alone.
 */
export function adminLaneRewriteLocation(location: string, projectId: string): string {
  const prefix = adminProjectPrefix(projectId);
  const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(location);
  let origin = '';
  let rest = location;
  if (absolute) {
    // Split scheme://authority from the path without resolving against a base —
    // the authority is the public admin host and must be preserved verbatim.
    const schemeEnd = location.indexOf('://') + 3;
    const pathStart = location.indexOf('/', schemeEnd);
    if (pathStart < 0) return location; // origin-only redirect, nothing to strip
    origin = location.slice(0, pathStart);
    rest = location.slice(pathStart);
  } else if (!location.startsWith('/')) {
    return location; // relative-to-current-directory; the prefix isn't present
  }
  const { pathname, suffix } = splitPath(rest);
  if (pathname === prefix) return `${origin}/${suffix}`;
  if (pathname.startsWith(`${prefix}/`)) return `${origin}${pathname.slice(prefix.length)}${suffix}`;
  return location;
}

/**
 * SSRF guard: a registered upstream host must be loopback or RFC-1918 private.
 * Blocks a compromised/misconfigured DAX from pointing the proxy at an arbitrary
 * public address.
 */
export function isSafeUpstreamHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === 'localhost' || h === 'host.docker.internal') return true;
  if (h === '127.0.0.1' || h === '::1') return true;
  // IPv4 private + loopback + link-local ranges.
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return false;
  if (a === 127) return true; // loopback
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 169 && b === 254) return true; // link-local
  return false;
}

/** 'web' | 'native' from the request's platform signal, or null when unknown. */
function resolvePlatform(req: IncomingMessage): 'web' | 'native' | null {
  try {
    const url = new URL(req.url ?? '/', 'http://preview.local');
    const p = url.searchParams.get('platform');
    if (p === 'web') return 'web';
    if (p === 'ios' || p === 'android') return 'native';
  } catch {
    /* fall through */
  }
  const eh = req.headers['expo-platform'];
  if (typeof eh === 'string' && eh) return eh === 'web' ? 'web' : 'native';
  return null;
}

/**
 * Pick the upstream port for a request. Native (Expo Go) → Metro; web →
 * Expo Web. The initial manifest/HTML request carries no `platform`, so we fall
 * back to Accept: a browser asking for text/html gets the web app (when one is
 * running), everything else gets Metro (native manifest + assets).
 */
export function chooseUpstreamPort(target: PreviewTarget, req: IncomingMessage): number {
  const platform = resolvePlatform(req);
  if (platform === 'web' && target.webPort) return target.webPort;
  if (platform === 'native') return target.metroPort;
  const accept = String(req.headers['accept'] ?? '');
  if (target.webPort && accept.includes('text/html')) return target.webPort;
  return target.metroPort;
}

/** Proxy an HTTP request to `http://{host}:{port}{req.url}` and pipe the reply. */
export function proxyHttp(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    upstreamHost: string;
    upstreamPort: number;
    log?: FastifyBaseLogger;
    // Called (best-effort) when the upstream dev server is unreachable, so the
    // proxy can kick a debounced self-heal (resume). Wired by PreviewProxyServer.
    onUpstreamUnreachable?: () => void;
    // A Set-Cookie value to merge into the upstream response. Used to plant a
    // PARTITIONED first-party preview cookie when the request authorized via the
    // ?preview_token= URL param (the cross-registrable-domain case), so the
    // preview's sub-resource requests — which won't carry the URL token — stay
    // authorized without relying on the blocked third-party .microdolphin.com cookie.
    injectSetCookie?: string;
    // Upstream path to request instead of `req.url`. Used by the admin lane to
    // map the per-project host's root onto the runtime's `/p/<projectId>` subtree.
    upstreamPath?: string;
    // Rewrites a `Location:` response header before it reaches the browser, so an
    // upstream redirect carrying an internal path prefix surfaces as the public
    // URL. Paired with `upstreamPath`.
    rewriteLocation?: (location: string) => string;
    // Request headers to forward on top of the default allowlist. Only the admin
    // lane sets this (ADMIN_LANE_FORWARDED_HEADERS) — its upstream is ours.
    extraForwardedHeaders?: ReadonlySet<string>;
  },
): void {
  const { upstreamHost, upstreamPort } = opts;
  const upstream = http.request(
    {
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: opts.upstreamPath ?? req.url,
      headers: buildPreviewProxyHeaders(req.headers, opts.extraForwardedHeaders),
    },
    (upRes) => {
      const headers = { ...upRes.headers };
      for (const h of STRIPPED_RESPONSE_HEADERS) delete headers[h];
      if (opts.rewriteLocation && typeof headers['location'] === 'string') {
        headers['location'] = opts.rewriteLocation(headers['location']);
      }
      if (opts.injectSetCookie) {
        const existing = headers['set-cookie'];
        headers['set-cookie'] = existing
          ? [...(Array.isArray(existing) ? existing : [existing]), opts.injectSetCookie]
          : [opts.injectSetCookie];
      }
      res.writeHead(upRes.statusCode ?? 502, headers);
      upRes.pipe(res);
    },
  );

  upstream.on('error', (err) => {
    opts.log?.warn({ err, upstreamHost, upstreamPort, url: req.url }, 'preview_proxy_upstream_error');
    // Connection-level failure = the dev server isn't listening (booting,
    // crashed, or mid-restart). Kick a debounced self-heal and serve a
    // self-refreshing interstitial (HTML navigations) / retryable 503 (assets,
    // RSC, XHR) instead of a dead-end 502, so the iframe recovers on its own.
    if (isUpstreamConnError(err)) {
      opts.onUpstreamUnreachable?.();
      if (!res.headersSent) {
        if (wantsHtmlDocument(req.headers)) {
          res.writeHead(503, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'retry-after': '3',
          });
          res.end(previewInterstitialHtml());
        } else {
          res.writeHead(503, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'retry-after': '3',
          });
          res.end(JSON.stringify({ error: 'preview_dev_server_booting', retryable: true }));
        }
      } else {
        res.destroy();
      }
      return;
    }
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Preview upstream error' }));
    } else {
      res.destroy();
    }
  });

  // Pipe the request body (POST/PUT from the app's own fetch calls, etc.).
  req.pipe(upstream);
}

// Single shared WS server in noServer mode — we drive handleUpgrade ourselves.
const wss = new WebSocketServer({ noServer: true });

/**
 * How many client frames to hold while the upstream socket is still connecting.
 * A handshake is one round trip to 127.0.0.1, so a healthy session queues one or
 * two; the cap only bounds a client shouting at an upstream that never opens.
 */
const MAX_PENDING_WS_FRAMES = 64;

/**
 * Proxy a WebSocket upgrade (Metro HMR `/hot`, the message socket, logs,
 * inspector) to the upstream dev server, relaying frames bidirectionally.
 *
 * FRAME TYPE IS PART OF THE PAYLOAD. `ws` hands every `message` to us as a
 * Buffer — text frames included — and `send(buffer)` autodetects that as BINARY.
 * Relaying without the `isBinary` flag therefore rewrites every TEXT frame into
 * a binary one, and a browser hands a binary frame to `onmessage` as a **Blob**.
 * Metro's HMR client does `JSON.parse(message.data)` on it, which is the
 * production pageerror seen on the dual mobile lane, repeating for every frame:
 *   Unexpected token 'o', "[object Blob]" is not valid JSON
 * So both directions must carry the flag through. This is lane-agnostic — it
 * breaks Next/Vite HMR the same way; it is loudest on Expo because Metro's client
 * throws on the very first frame instead of quietly losing hot-reload.
 *
 * Note: Expo Go on iOS has historically opened HMR sockets directly rather than
 * through an advertised proxy (expo/expo#19386); the initial bundle load (HTTP)
 * is what makes the app run, so a flaky HMR socket degrades live-reload but not
 * first paint.
 */
export function proxyWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  opts: {
    upstreamHost: string;
    upstreamPort: number;
    log?: FastifyBaseLogger;
    /** Path to open upstream instead of `req.url` (admin lane prefix mapping). */
    upstreamPath?: string;
    /** Extra request headers to forward — see {@link ADMIN_LANE_FORWARDED_HEADERS}. */
    extraForwardedHeaders?: ReadonlySet<string>;
  },
): void {
  const { upstreamHost, upstreamPort } = opts;
  const upstreamUrl = `ws://${upstreamHost}:${upstreamPort}${opts.upstreamPath ?? req.url ?? '/'}`;

  wss.handleUpgrade(req, socket, head, (client) => {
    const upstream = new WebSocket(upstreamUrl, {
      headers: buildPreviewProxyHeaders(req.headers, opts.extraForwardedHeaders),
    });

    const closeBoth = (): void => {
      if (client.readyState === client.OPEN) client.close();
      if (upstream.readyState === upstream.OPEN) upstream.close();
    };

    // The browser's socket is OPEN the moment handleUpgrade returns, but ours to
    // the dev server needs another round trip — and Metro's HMR client sends
    // `register-entrypoints` the instant its side opens. Attaching the client
    // listener only inside `open` (as this used to) drops those first frames on the
    // floor, so the entry point is never registered and HMR stays dead for the
    // session. Listen immediately and hold what arrives early, bounded so a client
    // talking to an upstream that never answers can't grow this without limit.
    const pending: Array<{ data: RawData; isBinary: boolean }> = [];
    let upstreamOpen = false;

    client.on('message', (data, isBinary) => {
      if (!upstreamOpen) {
        if (pending.length < MAX_PENDING_WS_FRAMES) pending.push({ data, isBinary });
        return;
      }
      if (upstream.readyState === upstream.OPEN) upstream.send(data, { binary: isBinary });
    });
    upstream.on('message', (data, isBinary) => {
      if (client.readyState === client.OPEN) client.send(data, { binary: isBinary });
    });
    upstream.on('open', () => {
      upstreamOpen = true;
      for (const frame of pending.splice(0)) {
        upstream.send(frame.data, { binary: frame.isBinary });
      }
    });

    client.on('close', closeBoth);
    upstream.on('close', closeBoth);
    client.on('error', closeBoth);
    upstream.on('error', (err) => {
      opts.log?.warn({ err, upstreamUrl }, 'preview_ws_upstream_error');
      closeBoth();
    });
  });
}
