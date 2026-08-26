// Open api- backend lane — the preview proxy routes `api-<projectId>.<suffix>` to
// the container's companion backend port, UNGATED (a built APK on a real phone
// must reach it, so no preview token), forwarding Authorization + the body.

import { describe, it, expect, vi } from 'vitest';
import http, { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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

function makeConfig(proxyPort: number): AppConfig {
  return {
    preview: { proxyEnabled: true, proxyPort, hostSuffix: SUFFIX, publicScheme: 'https' },
    server: { host: '127.0.0.1' },
    // A secret is set on purpose — it gates the WEB lane; the backend lane must
    // stay OPEN regardless.
    docker: { previewTokenSecret: 'gates-the-web-lane-only', containerTtlMinutes: 30 },
  } as unknown as AppConfig;
}

const noopRegistry = {
  get: vi.fn().mockResolvedValue(null),
  touch: vi.fn().mockResolvedValue(undefined),
} as unknown as PreviewRegistry;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

describe('preview proxy — open api- backend lane', () => {
  it('routes api-<id> to the backend port, open (no token), forwarding Authorization', async () => {
    const backend: Server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, auth: req.headers['authorization'] ?? null }));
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
      const r = await rawGet(proxyPort, '/items', {
        host: `api-${ID}${SUFFIX}`,
        authorization: 'Bearer tok-123',
      });
      expect(r.status).toBe(200); // OPEN — not 401 despite previewTokenSecret set
      expect(JSON.parse(r.body)).toMatchObject({ ok: true, path: '/items', auth: 'Bearer tok-123' });
    } finally {
      await proxy.stop();
      await new Promise<void>((r) => backend.close(() => r()));
    }
  });

  it('503s api-<id> when the project has no backend port (e.g. a web-only project)', async () => {
    const webLookup: WebPreviewLookup = {
      getState: vi.fn().mockResolvedValue({ status: 'running', port: 8123 }), // no backendPort
      touch: vi.fn().mockResolvedValue(undefined),
      touchActivityThrottled: vi.fn().mockResolvedValue(undefined),
    };
    const proxyPort = await freePort();
    const proxy = new PreviewProxyServer(noopRegistry, makeConfig(proxyPort), log, webLookup);
    await proxy.start();
    try {
      const r = await rawGet(proxyPort, '/', { host: `api-${ID}${SUFFIX}` });
      expect(r.status).toBe(503);
    } finally {
      await proxy.stop();
    }
  });
});
