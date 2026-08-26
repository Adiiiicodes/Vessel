// DUAL mobile lane (D-007) — the preview proxy routes `mobile-<projectId>.<suffix>`
// to the container's SECOND dev server (Expo web, container :3001), registered in
// the container state as `mobilePort`. Mirrors the `api-<projectId>` companion-
// backend lane's host-prefix mechanism, but — unlike that OPEN lane — this one is
// preview-token GATED, exactly like the bare `<projectId>` web host it sits beside.

import { describe, it, expect, vi } from 'vitest';
import http, { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { PreviewProxyServer, type WebPreviewLookup } from './preview-proxy.server.js';
import type { PreviewRegistry } from './preview.registry.js';
import type { AppConfig } from '../../config/index.js';

const SUFFIX = '.testing.preview.microdolphin.com';
const ID = '550e8400-e29b-41d4-a716-446655440000';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

// Raw http.request so we can set the Host header explicitly (undici fetch
// overrides it with the connection host, which would defeat host-based routing).
function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** `previewTokenSecret: ''` ⇒ the web gate fails OPEN (local-dev direct previews). */
function makeConfig(proxyPort: number, previewTokenSecret = ''): AppConfig {
  return {
    preview: { proxyEnabled: true, proxyPort, hostSuffix: SUFFIX, publicScheme: 'https' },
    server: { host: '127.0.0.1' },
    docker: { previewTokenSecret, containerTtlMinutes: 30 },
  } as unknown as AppConfig;
}

const noopRegistry = {
  get: vi.fn().mockResolvedValue(null),
  touch: vi.fn().mockResolvedValue(undefined),
} as unknown as PreviewRegistry;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

describe('preview proxy — dual mobile- lane', () => {
  it('routes mobile-<id> to mobilePort, NOT to the web preview port', async () => {
    // Two distinct upstreams so a mis-routed request is unambiguous.
    const mobile: Server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ lane: 'mobile', path: req.url }));
    });
    const web: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ lane: 'web' }));
    });
    await new Promise<void>((r) => mobile.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => web.listen(0, '127.0.0.1', () => r()));
    const mobilePort = (mobile.address() as AddressInfo).port;
    const port = (web.address() as AddressInfo).port;

    const touch = vi.fn().mockResolvedValue(undefined);
    const touchActivityThrottled = vi.fn().mockResolvedValue(undefined);
    const webLookup: WebPreviewLookup = {
      getState: vi.fn().mockResolvedValue({ status: 'running', port, mobilePort }),
      touch,
      touchActivityThrottled,
    };
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(noopRegistry, makeConfig(proxyPort), log, webLookup);
    await proxy.start();
    try {
      const mob = await rawGet(proxyPort, '/tabs', { host: `mobile-${ID}${SUFFIX}` });
      expect(mob.status).toBe(200);
      expect(JSON.parse(mob.body)).toMatchObject({ lane: 'mobile', path: '/tabs' });

      // The bare host must still serve the WEBSITE — the two lanes coexist.
      const site = await rawGet(proxyPort, '/', { host: `${ID}${SUFFIX}` });
      expect(JSON.parse(site.body)).toMatchObject({ lane: 'web' });

      // Both lanes keep the container-state TTL + inactivity clock warm, so an
      // actively-viewed Mobile tab can't be reaped out from under the user.
      expect(touch).toHaveBeenCalledWith(ID);
      expect(touchActivityThrottled).toHaveBeenCalledWith(ID);
    } finally {
      await proxy.stop();
      await new Promise<void>((r) => mobile.close(() => r()));
      await new Promise<void>((r) => web.close(() => r()));
    }
  });

  it('503s mobile-<id> for a single-engine project (no mobilePort)', async () => {
    const webLookup: WebPreviewLookup = {
      getState: vi.fn().mockResolvedValue({ status: 'running', port: 8123 }), // no mobilePort
      touch: vi.fn().mockResolvedValue(undefined),
      touchActivityThrottled: vi.fn().mockResolvedValue(undefined),
    };
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(noopRegistry, makeConfig(proxyPort), log, webLookup);
    await proxy.start();
    try {
      const r = await rawGet(proxyPort, '/', { host: `mobile-${ID}${SUFFIX}` });
      expect(r.status).toBe(503);
      expect(JSON.parse(r.body)).toMatchObject({ reason: 'not_registered' });
    } finally {
      await proxy.stop();
    }
  });

  it('503s mobile-<id> once the lane is cleared (mobilePort 0 after a resume)', async () => {
    // finalizeGeneration / the resume path zero out a stale mobilePort so the proxy
    // can never forward to a port a previous container owned.
    const webLookup: WebPreviewLookup = {
      getState: vi.fn().mockResolvedValue({ status: 'running', port: 8123, mobilePort: 0 }),
      touch: vi.fn().mockResolvedValue(undefined),
      touchActivityThrottled: vi.fn().mockResolvedValue(undefined),
    };
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(noopRegistry, makeConfig(proxyPort), log, webLookup);
    await proxy.start();
    try {
      const r = await rawGet(proxyPort, '/', { host: `mobile-${ID}${SUFFIX}` });
      expect(r.status).toBe(503);
    } finally {
      await proxy.stop();
    }
  });

  it('is preview-token GATED (401 without a token) — unlike the open api- lane', async () => {
    const webLookup: WebPreviewLookup = {
      getState: vi.fn().mockResolvedValue({ status: 'running', port: 8123, mobilePort: 8124 }),
      touch: vi.fn().mockResolvedValue(undefined),
      touchActivityThrottled: vi.fn().mockResolvedValue(undefined),
    };
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(
      noopRegistry,
      makeConfig(proxyPort, 'gates-the-web-and-mobile-lanes'),
      log,
      webLookup,
    );
    await proxy.start();
    try {
      const r = await rawGet(proxyPort, '/', { host: `mobile-${ID}${SUFFIX}` });
      expect(r.status).toBe(401);
    } finally {
      await proxy.stop();
    }
  });

  // ── Metro's HMR socket through the lane ────────────────────────────────────
  //
  // The dual mobile preview rendered but never hydrated, with the browser console
  // repeating `Unexpected token 'o', "[object Blob]" is not valid JSON`. That string
  // is `JSON.parse` on a Blob — which is what a browser hands `onmessage` when the
  // frame arrived BINARY. Metro sends TEXT; the proxy was re-framing it, because
  // `ws` delivers every frame as a Buffer and `send(buffer)` autodetects binary.
  // The frame type has to be relayed, not re-derived from the payload's JS type.
  describe('HMR websocket relay', () => {
    /** Decode a ws payload without relying on Object's default stringification. */
    const asText = (data: RawData): string =>
      Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]).toString('utf8');


    /**
     * Upstream that echoes each frame back, preserving its text/binary type.
     * `stop` tears the sockets down before closing the server — `server.close()`
     * waits on live connections, and the proxy holds one open to us.
     */
    async function startEchoUpstream(): Promise<{
      port: number;
      stop: () => Promise<void>;
    }> {
      const server = createServer();
      const wss = new WebSocketServer({ server });
      wss.on('connection', (ws) => {
        ws.on('message', (data, isBinary) => ws.send(data, { binary: isBinary }));
        // Metro greets a fresh HMR client immediately, before it says anything.
        ws.send(JSON.stringify({ type: 'bundle-registered' }));
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      return {
        port: (server.address() as AddressInfo).port,
        stop: async () => {
          for (const c of wss.clients) c.terminate();
          await new Promise<void>((r) => wss.close(() => r()));
          await new Promise<void>((r) => server.close(() => r()));
        },
      };
    }

    async function withLane(
      fn: (proxyPort: number) => Promise<void>,
      mobilePort: number,
    ): Promise<void> {
      const webLookup: WebPreviewLookup = {
        getState: vi.fn().mockResolvedValue({ status: 'running', port: 1, mobilePort }),
        touch: vi.fn().mockResolvedValue(undefined),
        touchActivityThrottled: vi.fn().mockResolvedValue(undefined),
      };
      const proxyPort = await freePort();
      const proxy = new PreviewProxyServer(noopRegistry, makeConfig(proxyPort), log, webLookup);
      await proxy.start();
      try {
        await fn(proxyPort);
      } finally {
        await proxy.stop();
      }
    }

    it('relays a TEXT frame as text — Metro HMR JSON must not reach the browser as a Blob', async () => {
      const up = await startEchoUpstream();
      try {
        await withLane(async (proxyPort) => {
          const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/hot`, {
            headers: { host: `mobile-${ID}${SUFFIX}` },
          });
          const frames = await new Promise<Array<{ text: string; isBinary: boolean }>>(
            (resolve, reject) => {
              const seen: Array<{ text: string; isBinary: boolean }> = [];
              ws.on('open', () => ws.send(JSON.stringify({ type: 'register-entrypoints' })));
              ws.on('message', (data, isBinary) => {
                seen.push({ text: asText(data), isBinary });
                if (seen.length === 2) resolve(seen);
              });
              ws.on('error', reject);
              setTimeout(() => reject(new Error(`only ${seen.length} frame(s)`)), 5000);
            },
          );
          ws.terminate();

          // Metro's unsolicited greeting AND the echo of what we sent both arrive as
          // TEXT. isBinary true here is the production bug: the browser would surface
          // that frame as a Blob and Metro's `JSON.parse` would throw on every one.
          for (const f of frames) expect(f.isBinary).toBe(false);
          expect(frames.map((f) => JSON.parse(f.text) as { type: string })).toEqual([
            { type: 'bundle-registered' },
            { type: 'register-entrypoints' },
          ]);
        }, up.port);
      } finally {
        await up.stop();
      }
    });

    it('still relays a BINARY frame as binary', async () => {
      const up = await startEchoUpstream();
      try {
        await withLane(async (proxyPort) => {
          const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/hot`, {
            headers: { host: `mobile-${ID}${SUFFIX}` },
          });
          const echoed = await new Promise<{ bytes: Buffer; isBinary: boolean }>((resolve, reject) => {
            ws.on('open', () => ws.send(Buffer.from([0x00, 0x01, 0x02]), { binary: true }));
            ws.on('message', (data, isBinary) => {
              // Skip Metro's text greeting; we want the echo of our binary frame.
              if (!isBinary) return;
              resolve({ bytes: data as Buffer, isBinary });
            });
            ws.on('error', reject);
            setTimeout(() => reject(new Error('no binary echo')), 5000);
          });
          ws.terminate();
          expect(echoed.isBinary).toBe(true);
          expect([...echoed.bytes]).toEqual([0x00, 0x01, 0x02]);
        }, up.port);
      } finally {
        await up.stop();
      }
    });

    // The browser's socket opens a round trip BEFORE ours to the dev server, and
    // Metro's client sends `register-entrypoints` the instant its side opens. Those
    // first frames used to be dropped (the client listener was only attached inside
    // the upstream's `open`), so the entry point was never registered.
    it('does not drop the frames the client sends before the upstream connects', async () => {
      const up = await startEchoUpstream();
      try {
        await withLane(async (proxyPort) => {
          const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/hot`, {
            headers: { host: `mobile-${ID}${SUFFIX}` },
          });
          // Send the moment OUR socket is open — the upstream handshake is still
          // in flight at this point.
          const echoed = await new Promise<string[]>((resolve, reject) => {
            const seen: string[] = [];
            ws.on('open', () => {
              ws.send(JSON.stringify({ type: 'register-entrypoints' }));
              ws.send(JSON.stringify({ type: 'log-opt-in' }));
            });
            ws.on('message', (data) => {
              const msg = JSON.parse(asText(data)) as { type: string };
              if (msg.type === 'bundle-registered') return; // upstream's greeting
              seen.push(msg.type);
              if (seen.length === 2) resolve(seen);
            });
            ws.on('error', reject);
            setTimeout(() => reject(new Error(`only got ${JSON.stringify(seen)}`)), 5000);
          });
          ws.terminate();
          expect(echoed).toEqual(['register-entrypoints', 'log-opt-in']);
        }, up.port);
      } finally {
        await up.stop();
      }
    });
  });

  it('leaves single-engine + api- routing untouched', async () => {
    const backend: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ lane: 'backend' }));
    });
    await new Promise<void>((r) => backend.listen(0, '127.0.0.1', () => r()));
    const backendPort = (backend.address() as AddressInfo).port;

    const webLookup: WebPreviewLookup = {
      getState: vi.fn().mockResolvedValue({ status: 'running', backendPort }),
      touch: vi.fn().mockResolvedValue(undefined),
      touchActivityThrottled: vi.fn().mockResolvedValue(undefined),
    };
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(noopRegistry, makeConfig(proxyPort), log, webLookup);
    await proxy.start();
    try {
      const r = await rawGet(proxyPort, '/items', { host: `api-${ID}${SUFFIX}` });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toMatchObject({ lane: 'backend' });
    } finally {
      await proxy.stop();
      await new Promise<void>((r) => backend.close(() => r()));
    }
  });
});
