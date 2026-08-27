// A REGISTERED preview target is routed by its STRATEGY, not by the mere fact that
// it exists in Redis.
//
// Resume republishes `preview:target:{id}` for every project it brings back (P3), so
// the registry is no longer "DAX/Expo only". If any registry hit kept taking the open
// native lane, a resumed WEB preview would come back (a) ungated — the project-bound
// preview token stops being checked — and (b) invisible to the keep-alive path, since
// only the web/backend lanes refresh the container-state TTL and bump last_active_at.
// The second one bites hardest: the inactivity reaper would stop the container out
// from under a user who is actively looking at the preview.

import { describe, it, expect, vi } from 'vitest';
import http, { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PreviewProxyServer, type WebPreviewLookup } from './preview-proxy.server.js';
import type { PreviewRegistry } from './preview.registry.js';
import type { PreviewTarget } from './preview.types.js';
import type { AppConfig } from '../../config/index.js';
import { freePort } from './test-ports.js';

const SUFFIX = '.testing.preview.microdolphin.com';
const ID = '550e8400-e29b-41d4-a716-446655440000';


/** Raw http.request so the Host header survives (fetch rewrites it). */
function rawGet(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/', method: 'GET', headers: { host } },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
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

function makeTarget(strategy: string, upstreamPort: number): PreviewTarget {
  return {
    projectId: ID,
    containerIp: '127.0.0.1',
    // private = preview-token gated, which is the DEFAULT and what a web
    // preview must be. Only an explicitly public port skips the gate.
    ports: [
      { name: 'web', port: upstreamPort, visibility: 'private' },
      { name: 'mobile', port: upstreamPort, visibility: 'private' },
    ],
    strategy,
    status: 'ready',
    updatedAt: Date.now(),
  };
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

/** Upstream that answers anything with a 200 so a proxied hit is unambiguous. */
async function startUpstream(): Promise<{ port: number; stop: () => Promise<void> }> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ served: true }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe('preview proxy — a registered target is routed by strategy', () => {
  it("gates a 'web' target on the preview token, exactly like the synthesized one", async () => {
    const registry = {
      get: vi.fn().mockResolvedValue(makeTarget('web', 8123)),
      touch: vi.fn().mockResolvedValue(undefined),
    } as unknown as PreviewRegistry;
    const webLookup: WebPreviewLookup = {
      getState: vi.fn().mockResolvedValue({ status: 'running', port: 8123 }),
      touch: vi.fn().mockResolvedValue(undefined),
      touchActivityThrottled: vi.fn().mockResolvedValue(undefined),
    };
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(
      registry,
      makeConfig(proxyPort, 'gates-the-web-lane'),
      log,
      webLookup,
    );
    await proxy.start();
    try {
      const r = await rawGet(proxyPort, `${ID}${SUFFIX}`);
      expect(r.status).toBe(401);
    } finally {
      await proxy.stop();
    }
  });

  it("keeps a 'web' target's container alive on live traffic (TTL + inactivity clock)", async () => {
    const up = await startUpstream();
    const registry = {
      get: vi.fn().mockResolvedValue(makeTarget('web', up.port)),
      touch: vi.fn().mockResolvedValue(undefined),
    } as unknown as PreviewRegistry;
    const touch = vi.fn().mockResolvedValue(undefined);
    const touchActivityThrottled = vi.fn().mockResolvedValue(undefined);
    const webLookup: WebPreviewLookup = {
      getState: vi.fn().mockResolvedValue({ status: 'running', port: up.port }),
      touch,
      touchActivityThrottled,
    };
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(registry, makeConfig(proxyPort), log, webLookup);
    await proxy.start();
    try {
      const r = await rawGet(proxyPort, `${ID}${SUFFIX}`);
      expect(r.status).toBe(200);
      // Without these the reaper stops a container the user is actively viewing.
      expect(touch).toHaveBeenCalledWith(ID);
      expect(touchActivityThrottled).toHaveBeenCalledWith(ID);
    } finally {
      await proxy.stop();
      await up.stop();
    }
  });

  it("leaves an 'expo*' target OPEN — a phone in Expo Go carries no cookie", async () => {
    const up = await startUpstream();
    const registry = {
      get: vi.fn().mockResolvedValue(makeTarget('expo-proxy', up.port)),
      touch: vi.fn().mockResolvedValue(undefined),
    } as unknown as PreviewRegistry;
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(
      registry,
      makeConfig(proxyPort, 'gates-the-web-lane'),
      log,
      undefined,
    );
    await proxy.start();
    try {
      const r = await rawGet(proxyPort, `${ID}${SUFFIX}`);
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toMatchObject({ served: true });
    } finally {
      await proxy.stop();
      await up.stop();
    }
  });
});
