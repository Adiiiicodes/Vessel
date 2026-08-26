// PreviewProxyServer — a dedicated raw http server that fronts per-project Expo
// dev servers. It runs on its own port so WebSocket upgrades never collide with
// the main API's @fastify/websocket routes.
//
// Routing is host-based: the request's Host is `<projectId><PREVIEW_HOST_SUFFIX>`.
//   - Prod:  point Cloudflare `*.preview.<domain>` (wildcard TLS) at this port.
//   - Local: a phone reaches `http://<projectId>.<dev-LAN-IP>.nip.io:<port>`
//            (nip.io resolves `*.<ip>.nip.io` → <ip>; no DNS setup needed).
//
// Auth model: possession of the unguessable projectId (a UUID) plus the target
// being live in the registry (TTL) — the same trust model as an ngrok/Expo
// tunnel URL. Expo Go can't carry our cookies, so a per-request user token isn't
// viable on the proxied traffic; the in-app `/preview/:id/info` route IS
// user-authenticated and is what gates *discovery* of the URL.

import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { AppConfig } from '../../config/index.js';
import type { PreviewRegistry } from './preview.registry.js';
import type { PreviewTarget } from './preview.types.js';
import { verifyPreviewToken, previewCookieName } from '../../utils/preview-token.util.js';
import {
  extractProjectIdFromHost,
  isSafeUpstreamHost,
  chooseUpstreamPort,
  proxyHttp,
  proxyWebSocket,
  adminLaneUpstreamPath,
  adminLaneRewriteLocation,
  adminSessionCookieName,
  wantsHtmlDocument,
  ADMIN_LANE_FORWARDED_HEADERS,
} from './preview-proxy.util.js';

/**
 * Minimal view of ContainerService the proxy needs to synthesize a WEB preview
 * target on the fly (no Redis registration needed for Anton web projects). The
 * Redis state mirrors what the generation/resume flow writes (status + the
 * host-published preview port).
 */
export interface WebPreviewLookup {
  getState(projectId: string): Promise<{
    status: string;
    port?: number | null;
    backendPort?: number | null;
    /**
     * Host-published port of the SECOND (Expo web) dev server a DUAL web+mobile
     * project runs from /app/mobile-app. Only a dual project has one — it is what
     * the `mobile-<projectId>` lane forwards to.
     */
    mobilePort?: number | null;
  } | null>;
  /**
   * Refresh the container-state cache TTL so an actively-viewed WEB preview
   * doesn't expire mid-session. The DAX/Expo registry self-refreshes on live
   * traffic; the web lane's `container:{id}` key does not, so without this an
   * in-use preview 503s 'not_registered' once its fixed TTL elapses. Best-effort
   * — the proxy ignores failures.
   */
  touch(projectId: string): Promise<void>;
  /**
   * Throttled `last_active_at` bump (Postgres), so an actively-viewed WEB preview
   * or an actively-called companion BACKEND keeps the inactivity reaper's clock
   * fresh and isn't stopped mid-use. Internally rate-limited (one DB write per
   * window per project). Best-effort.
   */
  touchActivityThrottled(projectId: string): Promise<void>;
}

/**
 * Debounced self-heal trigger. When the preview iframe is opened but the dev
 * server isn't listening, the proxy fires `kick()` — bounded to one (re)start
 * per project per window so the dozens of refused requests one page load fires
 * can't spawn a restart storm.
 */
export interface PreviewHealer {
  kick(projectId: string): void;
}

export interface PreviewHealerDeps {
  redis: Redis;
  /** The normal resume entry point — holds a distributed lock + re-probes health,
   *  so a redundant call while the server is already coming up is a cheap no-op. */
  resume(projectId: string): Promise<unknown>;
  log: FastifyBaseLogger;
  /** Debounce window (seconds) for one heal per project. Default 45. */
  debounceSeconds?: number;
}

/**
 * Build a debounced healer backed by Redis (so the debounce holds across
 * PM2-cluster workers that share the proxy port via SO_REUSEPORT). `kick` is
 * fire-and-forget: it never throws into the proxy's hot path.
 */
export function createPreviewHealer(deps: PreviewHealerDeps): PreviewHealer {
  const debounce = deps.debounceSeconds ?? 45;
  return {
    kick(projectId: string): void {
      void (async () => {
        let acquired: string | null;
        try {
          acquired = await deps.redis.set(`preview:heal:${projectId}`, '1', 'EX', debounce, 'NX');
        } catch {
          return; // Redis hiccup — skip rather than risk an un-debounced storm.
        }
        if (acquired !== 'OK') return;
        try {
          await deps.resume(projectId);
        } catch (err) {
          deps.log.warn({ err, projectId }, 'preview_devserver_selfheal_failed');
        }
      })();
    },
  };
}

/**
 * Resolved target plus its kind. Web targets are cookie-gated; Expo and `backend`
 * are open (a phone / a built APK can't carry our cookies). `backend` is a mobile
 * app's companion API server, reached via the `api-<projectId>` host.
 *
 * `web` covers BOTH in-app iframes of a dual web+mobile project: the bare
 * `<projectId>` host (the website) and the `mobile-<projectId>` host (the Expo web
 * build). Both are framed by our own app and both authorize with the SAME
 * project-bound preview token, so they share one kind — and with it one auth gate,
 * one keep-alive path, and one partitioned-cookie rule.
 */
type Resolved =
  | { projectId: string; target: PreviewTarget; kind: 'expo' | 'web' | 'backend' | 'admin' }
  | { error: 'no_host' | 'not_preview' | 'not_registered' | 'unsafe' };

/** Host-label prefix of the DUAL mobile (Expo web) preview lane. */
const MOBILE_LANE_PREFIX = 'mobile-';
/** Host-label prefix of the OPEN companion-backend lane. */
const BACKEND_LANE_PREFIX = 'api-';
/** Host-label prefix of the per-project ADMIN PANEL lane. */
const ADMIN_LANE_PREFIX = 'admin-';
/**
 * The legacy SHARED admin host (`admin-panel.<suffix>`) predates this lane and is
 * still served directly by its own nginx server block on :3200. It matches
 * `admin-` too, so without this reservation the proxy would claim it and route it
 * as a project whose id is literally "panel". Exact server_names beat nginx's
 * wildcard regex, so in practice the shared host never reaches us — this is the
 * belt to that braces, and it keeps "panel" from ever being a project label.
 */
const RESERVED_ADMIN_LABELS = new Set(['panel']);

export class PreviewProxyServer {
  private server: http.Server | null = null;

  constructor(
    private readonly registry: PreviewRegistry,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
    /**
     * Lets the proxy serve the in-app WEB preview (Next/Vite in an Anton
     * container) under the SAME wildcard as Expo, without DAX-style Redis
     * registration: on a registry miss we synthesize a target from the live
     * container's Redis state. Optional — omit to keep Expo-only behaviour.
     */
    private readonly webLookup?: WebPreviewLookup,
    /**
     * Debounced self-heal. When the dev server is unreachable, the proxy serves
     * a self-refreshing interstitial AND fires this to (re)start the server, so
     * a transient crash recovers with no user action. Optional — omit to keep
     * the proxy a pure pass-through (it then serves the interstitial only).
     */
    private readonly healer?: PreviewHealer,
  ) {}

  /** Resolve a request's Host → live, SSRF-safe target. Returns null + replies on failure (HTTP path). */
  private async resolveTarget(hostHeader: string | undefined): Promise<Resolved> {
    if (!hostHeader) return { error: 'no_host' };
    const label = extractProjectIdFromHost(hostHeader, this.config.preview.hostSuffix);
    if (!label) return { error: 'not_preview' };

    // 0a. ADMIN PANEL LANE — host `admin-<projectId>` gives each project's hosted
    // admin panel its OWN stable, bookmarkable address instead of only being
    // reachable through a one-shot handoff link on the shared `admin-panel` host.
    //
    // `admin-` + the UUID is still a single DNS label, so it matches the SAME
    // wildcard cert and nginx server_name as every other preview lane — no new
    // DNS record, no new certificate, no nginx change.
    //
    // Unlike every other lane the upstream is NOT a per-project container: it is
    // the single shared admin runtime on loopback :3200. The per-project part is
    // the PATH — the proxy maps this host's root onto the runtime's `/p/<id>`
    // subtree (see adminLaneUpstreamPath) — and the authorization, which the
    // runtime and core-services enforce per project on every request.
    //
    // THE SUBDOMAIN IS ADDRESSING, NOT AUTHORITY. This branch performs no auth;
    // see `adminReentryRedirect` for what happens to a bookmark that arrives
    // without a session.
    if (label.startsWith(ADMIN_LANE_PREFIX)) {
      const projectId = label.slice(ADMIN_LANE_PREFIX.length);
      if (!projectId || RESERVED_ADMIN_LABELS.has(projectId)) return { error: 'not_preview' };
      // Flag off = the panel does not exist in this environment. 503 rather than
      // proxying to a port that is not listening.
      if (!this.config.adminPanel.enabled) return { error: 'not_registered' };
      const port = this.config.adminPanel.runtimePort;
      if (!port) return { error: 'not_registered' };
      const target: PreviewTarget = {
        projectId,
        upstreamHost: '127.0.0.1',
        metroPort: port,
        webPort: port,
        strategy: 'web',
        status: 'ready',
        updatedAt: Date.now(),
      };
      return { projectId, target, kind: 'admin' };
    }

    // 0. OPEN BACKEND LANE — host `api-<projectId>` routes to the container's
    // companion mobile backend (container :5000). `api-` + the UUID is still a
    // single DNS label, so it matches the SAME wildcard cert/nginx as the preview
    // subdomain. It is intentionally NOT token-gated: a built APK on a real phone
    // must reach it. The backend port is read from the live container state (only
    // a mobile app with a backend has it), so a web project's `api-<id>` host just
    // 503s not_registered.
    if (label.startsWith(BACKEND_LANE_PREFIX)) {
      const projectId = label.slice(BACKEND_LANE_PREFIX.length);
      if (!projectId || !this.webLookup) return { error: 'not_registered' };
      const state = await this.webLookup.getState(projectId);
      if (state && state.status === 'running' && state.backendPort) {
        const target: PreviewTarget = {
          projectId,
          upstreamHost: '127.0.0.1',
          metroPort: state.backendPort,
          webPort: state.backendPort,
          strategy: 'web',
          status: 'ready',
          updatedAt: Date.now(),
        };
        return { projectId, target, kind: 'backend' };
      }
      return { error: 'not_registered' };
    }

    // 0b. DUAL MOBILE LANE — host `mobile-<projectId>` routes to the SECOND dev
    // server a dual web+mobile project runs (Expo web, booted from
    // /app/mobile-app). Same single-DNS-label trick as `api-` above, so the same
    // wildcard cert + nginx server_name already match it — no new cert, no new DNS.
    //
    // Why a second HOST rather than a second upstream on the bare host: the bare
    // `<projectId>` host has exactly one upstream and the browser iframe has no way
    // to ask for "the other one" (chooseUpstreamPort's platform signal distinguishes
    // Expo Go from a browser, not website-from-mobile — both dual tabs are browsers
    // asking for text/html). Two hosts give the two tabs two origins, which is also
    // what the apps need: root-relative assets and HMR sockets resolve per-origin.
    //
    // GATED exactly like the bare web host (kind: 'web'): this is an in-app iframe,
    // not something a phone must reach. The preview token is project-bound, so the
    // one the client already holds for the web tab authorizes this one too.
    if (label.startsWith(MOBILE_LANE_PREFIX)) {
      const projectId = label.slice(MOBILE_LANE_PREFIX.length);
      if (!projectId || !this.webLookup) return { error: 'not_registered' };
      const state = await this.webLookup.getState(projectId);
      if (state && state.status === 'running' && state.mobilePort) {
        const target: PreviewTarget = {
          projectId,
          upstreamHost: '127.0.0.1',
          metroPort: state.mobilePort,
          webPort: state.mobilePort,
          strategy: 'web',
          status: 'ready',
          updatedAt: Date.now(),
        };
        return { projectId, target, kind: 'web' };
      }
      // A single-engine project has no mobilePort, so its `mobile-<id>` host 503s —
      // the same shape as a web-only project's `api-<id>` host.
      return { error: 'not_registered' };
    }

    const projectId = label;

    // 1. A registered target wins (Lane A web / Lane B Metro).
    const registered = await this.registry.get(projectId);
    if (registered) {
      if (!isSafeUpstreamHost(registered.upstreamHost)) {
        this.log.error(
          { projectId, upstreamHost: registered.upstreamHost },
          'preview_unsafe_upstream_host',
        );
        return { error: 'unsafe' };
      }
      // The STRATEGY decides the lane, not merely the fact that a target exists.
      // Resume republishes a web project's target (strategy 'web') so a dropped key
      // stops 503-ing `not_registered`; treating that as the open Expo lane would
      // skip the preview-token gate AND the activity touch below, so an actively
      // viewed preview would be reaped as idle mid-session. Only `expo*` targets —
      // what the DAX callback registers, for a phone that cannot carry our cookies —
      // take the open native lane.
      const kind = registered.strategy?.startsWith('expo') ? 'expo' : 'web';
      return { projectId, target: registered, kind };
    }

    // 2. No Expo target — fall back to the WEB preview: a running Anton
    // container publishes its dev server on a host port, reachable on loopback
    // (the same target the legacy /sandbox/proxy route hits). Synthesized, not
    // stored, so it always reflects the current container.
    if (this.webLookup) {
      const state = await this.webLookup.getState(projectId);
      if (state && state.status === 'running' && state.port) {
        const target: PreviewTarget = {
          projectId,
          upstreamHost: '127.0.0.1',
          metroPort: state.port,
          webPort: state.port,
          strategy: 'web',
          status: 'ready',
          updatedAt: Date.now(),
        };
        return { projectId, target, kind: 'web' };
      }
    }

    return { error: 'not_registered' };
  }

  /**
   * Cookie-gate the WEB preview (Expo traffic is never gated — a phone can't
   * carry our cookies). Accepts the HttpOnly `preview_<id>` cookie (minted by
   * GET /sandbox/preview-token/:id, Domain=.microdolphin.com) OR a signed
   * `?preview_token=` query param. The query-param path is accepted in ALL envs
   * because the cookie is Domain=.microdolphin.com — a third-party cookie that
   * browsers block/partition when the app lives on a different registrable
   * domain (e.g. Vercel), so the client carries the token in the iframe URL.
   * The token is a project-bound, expiring HMAC (not a session). Fails OPEN when
   * no secret is configured (local dev runs cookie-less direct previews), CLOSED
   * otherwise.
   */
  private isWebPreviewAuthorized(req: IncomingMessage, projectId: string): boolean {
    const secret = this.config.docker.previewTokenSecret;
    if (!secret) return true;
    const cookieHeader = req.headers['cookie'];
    let token = readCookieValue(cookieHeader, previewCookieName(projectId));
    if (!token) {
      token = readQueryParam(req.url, 'preview_token');
    }
    if (!token) return false;
    return verifyPreviewToken(token, projectId, secret).valid;
  }

  /**
   * When a WEB request authorized via the `?preview_token=` URL param and has no
   * preview cookie yet, build a PARTITIONED first-party Set-Cookie to plant on
   * the preview origin. Sub-resource requests (which won't carry the URL token)
   * then authorize via this cookie instead of the blocked cross-registrable-
   * domain `.microdolphin.com` third-party cookie. Returns undefined when not
   * applicable (no secret, native/expo, cookie already present, or no valid token).
   */
  private partitionedPreviewCookie(
    req: IncomingMessage,
    kind: 'web' | 'expo' | 'backend',
    projectId: string,
  ): string | undefined {
    if (kind !== 'web') return undefined;
    const secret = this.config.docker.previewTokenSecret;
    if (!secret) return undefined;
    if (readCookieValue(req.headers['cookie'], previewCookieName(projectId))) return undefined;
    const token = readQueryParam(req.url, 'preview_token');
    if (!token || !verifyPreviewToken(token, projectId, secret).valid) return undefined;
    const maxAge = this.config.docker.containerTtlMinutes * 60;
    return `${previewCookieName(projectId)}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None; Partitioned`;
  }

  /**
   * AUTH RE-ENTRY for the per-project admin host.
   *
   * The shared-host flow is: dashboard mints a single-use 60s RS256 handoff →
   * `?token=` → the runtime burns it for an 8h scoped session cookie. A BOOKMARK
   * arrives with none of that, and the session cookie is host-only (the runtime
   * sets no Domain), so a session on `admin-panel.<suffix>` does not carry to
   * `admin-<id>.<suffix>`. Something has to re-grant.
   *
   * We deliberately do NOT invent a second grant. The handoff stays the only way
   * to get a session; this method just closes the loop by sending the visitor
   * back to the dashboard, which already knows how to mint one:
   *
   *   bookmark → (no cookie, no token) → 302 to <app>/projects/<id>?admin=1
   *            → dashboard (user's normal login) auto-mints a handoff
   *            → 302 back to https://admin-<id>.<suffix>/?token=…
   *            → runtime exchanges + burns it, sets md_admin_<id>, strips ?token
   *            → clean bookmarkable URL, session good for 8h
   *
   * Consequences accepted:
   *  - A logged-out user gets the dashboard login first — correct, and the only
   *    place credentials are ever handled.
   *  - The bounce is a plain redirect carrying no secret, so it is safe to log.
   *  - Cookie presence is NOT proof of validity; the runtime re-verifies the
   *    token's audience + `scope: project:<id>` on every render, and
   *    core-services re-checks ownership and plan on every API call. A forged or
   *    expired cookie therefore reaches a 401, never data.
   *
   * Returns null (→ proxy the request through) when a token or cookie is
   * present, when the request is not a top-level navigation (assets and XHR must
   * receive the runtime's own 401/404 so the panel's error handling works), or
   * when no dashboard URL is configured — then the runtime's own
   * `/unauthorized` page is the terminus, exactly as on the shared host.
   */
  private adminReentryRedirect(req: IncomingMessage, projectId: string): string | null {
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') return null;
    if (readQueryParam(req.url, 'token')) return null;
    if (readCookieValue(req.headers['cookie'], adminSessionCookieName(projectId))) return null;
    if (!wantsHtmlDocument(req.headers)) return null;
    const base = (this.config.adminPanel.frontendUrl || '').trim().replace(/\/+$/, '');
    if (!base) return null;
    return `${base}/projects/${encodeURIComponent(projectId)}?admin=1`;
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Liveness probe for the proxy port itself (LB / docker healthcheck).
    if (req.url === '/healthz' && !extractProjectIdFromHost(req.headers.host, this.config.preview.hostSuffix)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'preview-proxy' }));
      return;
    }

    const resolved = await this.resolveTarget(req.headers.host);
    if ('error' in resolved) {
      const status = resolved.error === 'not_registered' ? 503 : resolved.error === 'unsafe' ? 502 : 404;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Preview not available', reason: resolved.error }));
      return;
    }

    const { projectId, target, kind } = resolved;

    // ADMIN LANE: its own auth model (handoff → scoped session cookie, enforced by
    // the runtime), its own path mapping, and NO container keep-alive — editing
    // admin content touches Postgres, not the project's sandbox, so this traffic
    // must not hold a container open or reset the inactivity reaper's clock.
    if (kind === 'admin') {
      const bounce = this.adminReentryRedirect(req, projectId);
      if (bounce) {
        res.writeHead(302, { location: bounce, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      proxyHttp(req, res, {
        upstreamHost: target.upstreamHost,
        upstreamPort: target.webPort ?? target.metroPort,
        log: this.log,
        upstreamPath: adminLaneUpstreamPath(req.url, projectId),
        rewriteLocation: (loc) => adminLaneRewriteLocation(loc, projectId),
        // The runtime's session lives in a cookie and its middleware 307s every
        // cookie-less request to /unauthorized. Without this the panel is a loop:
        // the handoff mints a session the browser holds and the proxy discards.
        extraForwardedHeaders: ADMIN_LANE_FORWARDED_HEADERS,
      });
      return;
    }

    if (kind === 'web' && !this.isWebPreviewAuthorized(req, projectId)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing or invalid preview token' }));
      return;
    }
    const upstreamPort = chooseUpstreamPort(target, req);
    // Keep an actively-used Expo preview alive (best-effort TTL refresh). Web
    // targets aren't stored in Redis, so touch is a harmless no-op for them.
    void this.registry.touch(projectId).catch(() => undefined);
    // Web lane: refresh the `container:{id}` cache TTL the web fallback reads, so
    // a preview the user is actively viewing doesn't expire mid-session and start
    // 503'ing 'not_registered'. Web only; best-effort.
    if (kind === 'web' || kind === 'backend') {
      void this.webLookup?.touch(projectId).catch(() => undefined);
      // Keep the inactivity reaper's clock fresh on live traffic (throttled), so an
      // actively-used preview / backend stays alive — "live while the project is awake".
      void this.webLookup?.touchActivityThrottled(projectId).catch(() => undefined);
    }
    const healer = this.healer;
    const injectSetCookie = this.partitionedPreviewCookie(req, kind, projectId);
    proxyHttp(req, res, {
      upstreamHost: target.upstreamHost,
      upstreamPort,
      log: this.log,
      ...(healer ? { onUpstreamUnreachable: () => healer.kick(projectId) } : {}),
      ...(injectSetCookie ? { injectSetCookie } : {}),
    });
  }

  private async onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const resolved = await this.resolveTarget(req.headers.host);
    if ('error' in resolved) {
      socket.destroy();
      return;
    }
    const { projectId, target, kind } = resolved;
    // Admin lane: Next's dev HMR socket. Same path mapping as the HTTP side; no
    // registry/activity touch, for the same reason as onRequest.
    if (kind === 'admin') {
      proxyWebSocket(req, socket, head, {
        upstreamHost: target.upstreamHost,
        upstreamPort: target.webPort ?? target.metroPort,
        log: this.log,
        upstreamPath: adminLaneUpstreamPath(req.url, projectId),
        extraForwardedHeaders: ADMIN_LANE_FORWARDED_HEADERS,
      });
      return;
    }
    if (kind === 'web' && !this.isWebPreviewAuthorized(req, projectId)) {
      socket.destroy();
      return;
    }
    const upstreamPort = chooseUpstreamPort(target, req);
    void this.registry.touch(projectId).catch(() => undefined);
    // Web lane: keep the container-state cache TTL warm on live WS traffic too
    // (HMR/websocket sits open for the whole session). Web only; best-effort.
    if (kind === 'web' || kind === 'backend') {
      void this.webLookup?.touch(projectId).catch(() => undefined);
      // Keep the inactivity reaper's clock fresh on live traffic (throttled), so an
      // actively-used preview / backend stays alive — "live while the project is awake".
      void this.webLookup?.touchActivityThrottled(projectId).catch(() => undefined);
    }
    proxyWebSocket(req, socket, head, { upstreamHost: target.upstreamHost, upstreamPort, log: this.log });
  }

  /** Bind the proxy port. No-op when disabled or no host suffix is configured. */
  async start(): Promise<void> {
    if (!this.config.preview.proxyEnabled) {
      this.log.info('preview_proxy_disabled');
      return;
    }
    if (!this.config.preview.hostSuffix) {
      // Without a suffix, subdomain routing can't resolve a projectId — the
      // proxy would 404 every request. Direct-LAN mode (phone → Metro) still
      // works without it, so this is an info, not an error.
      this.log.warn('preview_proxy_no_host_suffix_set_skipping_bind');
      return;
    }

    const server = http.createServer((req, res) => {
      this.onRequest(req, res).catch((err: unknown) => {
        this.log.error({ err }, 'preview_proxy_request_crashed');
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Preview proxy error' }));
        }
      });
    });

    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      this.onUpgrade(req, socket, head).catch((err: unknown) => {
        this.log.error({ err }, 'preview_proxy_upgrade_crashed');
        socket.destroy();
      });
    });

    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.preview.proxyPort, this.config.server.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.log.info(
      { port: this.config.preview.proxyPort, hostSuffix: this.config.preview.hostSuffix },
      'preview_proxy_listening',
    );
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

/** Read one cookie value from a raw `Cookie:` header. Returns undefined if absent. */
function readCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

/** Read one query param from a raw request URL. Returns undefined if absent. */
function readQueryParam(url: string | undefined, name: string): string | undefined {
  try {
    const u = new URL(url ?? '/', 'http://preview.local');
    return u.searchParams.get(name) ?? undefined;
  } catch {
    return undefined;
  }
}
