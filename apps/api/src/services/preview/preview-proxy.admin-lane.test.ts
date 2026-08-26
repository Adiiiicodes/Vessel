// Per-project ADMIN PANEL lane — the preview proxy routes
// `admin-<projectId>.<suffix>` to the shared admin runtime on loopback, mapping
// that host's ROOT onto the runtime's `/p/<projectId>` subtree so each project's
// panel has a stable, bookmarkable address.
//
// The two things this lane must get right, and what breaks if it doesn't:
//   • PATH MAPPING — the runtime sets no basePath/assetPrefix, so `/_next/*` and
//     its own `/api/*` handlers must pass through UNPREFIXED (else: a shell with
//     no JS, and every save 404s), while app routes must gain `/p/<id>`.
//   • RE-ENTRY — a bookmark carries no handoff token; the proxy bounces a
//     top-level navigation back to the dashboard to mint one, and leaves
//     everything else alone. The subdomain is addressing, never an auth bypass.

import { describe, it, expect, vi } from 'vitest';
import http, { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PreviewProxyServer } from './preview-proxy.server.js';
import type { PreviewRegistry } from './preview.registry.js';
import type { AppConfig } from '../../config/index.js';
import {
  adminLaneUpstreamPath,
  adminLaneRewriteLocation,
  buildPreviewProxyHeaders,
  ADMIN_LANE_FORWARDED_HEADERS,
} from './preview-proxy.util.js';

const SUFFIX = '.testing.preview.microdolphin.com';
const ID = '550e8400-e29b-41d4-a716-446655440000';
const HOST = `admin-${ID}${SUFFIX}`;
const COOKIE = `md_admin_${ID}=a-live-session-token`;
const APP = 'https://app.microdolphin.com';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

// Raw http.request: we must set Host explicitly (undici's fetch overwrites it
// with the connection host, defeating host-based routing) and we must NOT follow
// redirects — the 302 bounce is the thing under test.
function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body, headers: res.headers }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

function makeConfig(proxyPort: number, runtimePort: number, enabled = true): AppConfig {
  return {
    preview: { proxyEnabled: true, proxyPort, hostSuffix: SUFFIX, publicScheme: 'https' },
    server: { host: '127.0.0.1' },
    // Set on purpose: it gates the WEB lane. The admin lane has its own auth
    // (handoff → scoped session cookie) and must not consult this at all.
    docker: { previewTokenSecret: 'gates-the-web-lane-only', containerTtlMinutes: 30 },
    adminPanel: { enabled, runtimePort, frontendUrl: APP, runtimeUrl: '', runtimeKey: '' },
  } as unknown as AppConfig;
}

const noopRegistry = {
  get: vi.fn().mockResolvedValue(null),
  touch: vi.fn().mockResolvedValue(undefined),
} as unknown as PreviewRegistry;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

/** The stand-in runtime's echo body. */
function echoed(raw: string): {
  path: string;
  host: string | null;
  cookie: string | null;
  proto: string | null;
} {
  return JSON.parse(raw) as {
    path: string;
    host: string | null;
    cookie: string | null;
    proto: string | null;
  };
}
/** The proxy's own error body. */
function failure(raw: string): { error: string; reason: string } {
  return JSON.parse(raw) as { error: string; reason: string };
}

/** A stand-in admin runtime that echoes the path it was asked for. */
async function startRuntime(
  handler?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    if (handler?.(req, res)) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        path: req.url,
        host: req.headers.host ?? null,
        cookie: req.headers.cookie ?? null,
        proto: req.headers['x-forwarded-proto'] ?? null,
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { server, port: (server.address() as AddressInfo).port };
}

async function withProxy(
  cfg: (proxyPort: number, runtimePort: number) => AppConfig,
  runtimePort: number,
  fn: (proxyPort: number) => Promise<void>,
): Promise<void> {
  const proxyPort = await freePort();
  const proxy = new PreviewProxyServer(noopRegistry, cfg(proxyPort, runtimePort), log);
  await proxy.start();
  try {
    await fn(proxyPort);
  } finally {
    await proxy.stop();
  }
}

describe('preview proxy — per-project admin lane path mapping', () => {
  it('maps the per-project host ROOT onto the runtime /p/<id> subtree', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', { host: HOST, cookie: COOKIE });
        expect(res.status).toBe(200);
        expect(echoed(res.body).path).toBe(`/p/${ID}`);
      },
    );
    rt.server.close();
  });

  it('prefixes app sub-routes and preserves the query string', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/pages/home?draft=1', { host: HOST, cookie: COOKIE });
        expect(echoed(res.body).path).toBe(`/p/${ID}/pages/home?draft=1`);
      },
    );
    rt.server.close();
  });

  it('forwards /_next and the runtime API UNPREFIXED — the panel is dead otherwise', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const asset = await rawGet(proxyPort, '/_next/static/chunk.js', {
          host: HOST,
          cookie: COOKIE,
        });
        expect(echoed(asset.body).path).toBe('/_next/static/chunk.js');

        const api = await rawGet(proxyPort, `/api/projects/${ID}/manifest`, {
          host: HOST,
          cookie: COOKIE,
        });
        expect(echoed(api.body).path).toBe(`/api/projects/${ID}/manifest`);
      },
    );
    rt.server.close();
  });

  it('is idempotent — an already-prefixed path is not double-prefixed', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, `/p/${ID}/versions`, { host: HOST, cookie: COOKIE });
        expect(echoed(res.body).path).toBe(`/p/${ID}/versions`);
      },
    );
    rt.server.close();
  });

  it('preserves the public Host so the runtime builds correct absolute URLs', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', { host: HOST, cookie: COOKIE });
        expect(echoed(res.body).host).toBe(HOST);
      },
    );
    rt.server.close();
  });

  it('rewrites a Location redirect back to the clean public URL', async () => {
    // What the runtime actually does after burning the handoff: 307 to the same
    // URL minus ?token. Unrewritten, the user lands on /p/<id> — the ugly URL the
    // per-project host exists to remove.
    const rt = await startRuntime((req, res) => {
      if (req.url?.startsWith(`/p/${ID}`) && req.url.includes('token=')) {
        res.writeHead(307, { location: `https://${HOST}/p/${ID}` });
        res.end();
        return true;
      }
      return false;
    });
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/?token=handoff', { host: HOST });
        expect(res.status).toBe(307);
        expect(res.headers.location).toBe(`https://${HOST}/`);
      },
    );
    rt.server.close();
  });
});

describe('preview proxy — admin lane session cookie forwarding', () => {
  // THE per-project-host bug (P1, 2026-08-05): the general header allowlist drops
  // `cookie`, so the runtime saw every request as session-less and 307'd it to
  // /unauthorized?reason=session — even though the browser was holding the very
  // cookie the handoff had just minted. The shared `admin-panel.<suffix>` host
  // never hit it: nginx proxies that one straight to :3200.
  it('forwards the session cookie to the runtime', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', { host: HOST, cookie: COOKIE });
        expect(res.status).toBe(200);
        expect(echoed(res.body).cookie).toContain(COOKIE);
      },
    );
    rt.server.close();
  });

  it('forwards the session cookie to the runtime API routes too', async () => {
    // These are the panel's own save/publish/rollback calls. They read the same
    // cookie, and they arrive UNPREFIXED — a fix that only covered `/p/<id>`
    // would leave every mutation 401ing.
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, `/api/projects/${ID}/content`, {
          host: HOST,
          cookie: COOKIE,
        });
        expect(echoed(res.body).cookie).toContain(COOKIE);
      },
    );
    rt.server.close();
  });

  it('forwards x-forwarded-proto so the runtime marks the cookie Secure', async () => {
    // nginx sends it to the shared host already; without it here the runtime sees
    // plain http on loopback and sets the session cookie without `Secure`.
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', {
          host: HOST,
          cookie: COOKIE,
          'x-forwarded-proto': 'https',
        });
        expect(echoed(res.body).proto).toBe('https');
      },
    );
    rt.server.close();
  });

  it('keeps cookies OFF the default allowlist — a sandbox must never see them', () => {
    // The admin runtime is ours; a generated app is not. Widening the shared
    // allowlist instead of this lane-scoped set would hand every sandbox the
    // browser's `.microdolphin.com` cookies, preview token included.
    const incoming = { host: HOST, cookie: COOKIE, 'x-forwarded-proto': 'https' };
    expect(buildPreviewProxyHeaders(incoming)['cookie']).toBeUndefined();
    expect(buildPreviewProxyHeaders(incoming)['x-forwarded-proto']).toBeUndefined();
    const admin = buildPreviewProxyHeaders(incoming, ADMIN_LANE_FORWARDED_HEADERS);
    expect(admin['cookie']).toBe(COOKIE);
    expect(admin['x-forwarded-proto']).toBe('https');
    expect(admin['host']).toBe(HOST);
  });
});

describe('preview proxy — admin lane auth re-entry', () => {
  it('bounces a cookie-less bookmark to the dashboard to re-mint a handoff', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', { host: HOST, accept: 'text/html' });
        expect(res.status).toBe(302);
        expect(res.headers.location).toBe(`${APP}/projects/${ID}?admin=1`);
        // The bounce carries no secret — safe to log, and it is not a grant.
        expect(res.headers.location).not.toContain('token');
      },
    );
    rt.server.close();
  });

  it('does NOT bounce when the handoff token is present — that IS the grant', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/?token=a-handoff', {
          host: HOST,
          accept: 'text/html',
        });
        expect(res.status).toBe(200);
        expect(echoed(res.body).path).toBe(`/p/${ID}?token=a-handoff`);
      },
    );
    rt.server.close();
  });

  it('does NOT bounce when a session cookie is present — the runtime revalidates', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', {
          host: HOST,
          accept: 'text/html',
          cookie: COOKIE,
        });
        expect(res.status).toBe(200);
      },
    );
    rt.server.close();
  });

  it('does NOT bounce assets or XHR — they must reach the runtime 401/404', async () => {
    // Redirecting an XHR to the dashboard turns a clean "session expired" into a
    // CORS error the panel cannot explain to the user.
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const xhr = await rawGet(proxyPort, `/api/projects/${ID}/manifest`, {
          host: HOST,
          accept: 'application/json',
        });
        expect(xhr.status).toBe(200);
        const asset = await rawGet(proxyPort, '/_next/static/chunk.js', { host: HOST });
        expect(asset.status).toBe(200);
      },
    );
    rt.server.close();
  });

  it('falls through to the runtime when no dashboard URL is configured', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) =>
        ({
          ...makeConfig(p, r),
          adminPanel: { enabled: true, runtimePort: r, frontendUrl: '', runtimeUrl: '' },
        }) as unknown as AppConfig,
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', { host: HOST, accept: 'text/html' });
        expect(res.status).toBe(200);
      },
    );
    rt.server.close();
  });
});

describe('preview proxy — admin lane guards', () => {
  it('503s when the admin panel is disabled rather than proxying to a dead port', async () => {
    await withProxy(
      (p, r) => makeConfig(p, r, false),
      65000,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', { host: HOST, cookie: COOKIE });
        expect(res.status).toBe(503);
        expect(failure(res.body).reason).toBe('not_registered');
      },
    );
  });

  it('does not claim the legacy shared host admin-panel.<suffix>', async () => {
    // It would otherwise resolve as a project literally named "panel".
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        const res = await rawGet(proxyPort, '/', { host: `admin-panel${SUFFIX}` });
        expect(res.status).toBe(404);
        expect(failure(res.body).reason).toBe('not_preview');
      },
    );
    rt.server.close();
  });

  it('leaves the api- and mobile- lanes unclaimed', async () => {
    const rt = await startRuntime();
    await withProxy(
      (p, r) => makeConfig(p, r),
      rt.port,
      async (proxyPort) => {
        // No webLookup wired, so both must 503 — proving the admin branch did not
        // swallow a host it has no business handling.
        for (const host of [`api-${ID}${SUFFIX}`, `mobile-${ID}${SUFFIX}`]) {
          const res = await rawGet(proxyPort, '/', { host });
          expect(res.status).toBe(503);
        }
      },
    );
    rt.server.close();
  });
});

describe('admin lane path helpers', () => {
  it('maps public paths onto the runtime subtree', () => {
    expect(adminLaneUpstreamPath('/', ID)).toBe(`/p/${ID}`);
    expect(adminLaneUpstreamPath('/pages/home', ID)).toBe(`/p/${ID}/pages/home`);
    expect(adminLaneUpstreamPath('/?a=1', ID)).toBe(`/p/${ID}?a=1`);
    expect(adminLaneUpstreamPath(undefined, ID)).toBe(`/p/${ID}`);
  });

  it('leaves runtime-root paths alone', () => {
    for (const p of ['/_next/static/a.js', '/api/x', '/unauthorized?reason=session', '/favicon.ico']) {
      expect(adminLaneUpstreamPath(p, ID)).toBe(p);
    }
  });

  it('is idempotent on already-prefixed paths', () => {
    expect(adminLaneUpstreamPath(`/p/${ID}`, ID)).toBe(`/p/${ID}`);
    expect(adminLaneUpstreamPath(`/p/${ID}/versions`, ID)).toBe(`/p/${ID}/versions`);
  });

  it('strips the prefix from redirect Locations, absolute and relative', () => {
    expect(adminLaneRewriteLocation(`https://${HOST}/p/${ID}`, ID)).toBe(`https://${HOST}/`);
    expect(adminLaneRewriteLocation(`https://${HOST}/p/${ID}/pages/x?y=1`, ID)).toBe(
      `https://${HOST}/pages/x?y=1`,
    );
    expect(adminLaneRewriteLocation(`/p/${ID}/versions`, ID)).toBe('/versions');
  });

  it('leaves foreign and unprefixed Locations untouched', () => {
    expect(adminLaneRewriteLocation('https://elsewhere.example/p/other', ID)).toBe(
      'https://elsewhere.example/p/other',
    );
    expect(adminLaneRewriteLocation('/unauthorized?reason=session', ID)).toBe(
      '/unauthorized?reason=session',
    );
  });
});
