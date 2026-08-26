// TASK 1.1 — dev-server self-heal in the preview proxy.
//
// Covers the three behaviors ported from the earlier sandbox.routes self-heal:
//   1. Connection-level errors are classified as "dev server unreachable".
//   2. An unreachable upstream serves a self-refreshing interstitial (HTML
//      navigations) / retryable 503 (assets/RSC/XHR) instead of a dead-end 502,
//      and fires the heal hook.
//   3. createPreviewHealer debounces via Redis SET NX so a page load that fires
//      dozens of refused requests triggers at most one resume per window.

import { describe, it, expect, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isUpstreamConnError, previewInterstitialHtml, proxyHttp } from './preview-proxy.util.js';
import { createPreviewHealer } from './preview-proxy.server.js';

describe('isUpstreamConnError', () => {
  it('classifies connection-level error codes as unreachable', () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH']) {
      expect(isUpstreamConnError(Object.assign(new Error('x'), { code }))).toBe(true);
    }
  });
  it('classifies "socket hang up" message as unreachable', () => {
    expect(isUpstreamConnError(new Error('socket hang up'))).toBe(true);
  });
  it('does NOT classify an application-level error (no conn code) as unreachable', () => {
    expect(isUpstreamConnError(new Error('upstream returned garbage'))).toBe(false);
    expect(isUpstreamConnError(null)).toBe(false);
  });
});

describe('previewInterstitialHtml', () => {
  it('is a self-refreshing HTML document (meta refresh + JS reload)', () => {
    const html = previewInterstitialHtml();
    expect(html).toContain('<meta http-equiv="refresh"');
    expect(html).toContain('location.reload()');
    expect(html.toLowerCase()).toContain('<!doctype html>');
  });
});

// Drive proxyHttp at an upstream port with nothing listening (guaranteed
// ECONNREFUSED) and assert the proxy's response + that the heal hook fired.
async function probeUnreachable(accept: string): Promise<{ status: number; ct: string; body: string; healed: number }> {
  let healed = 0;
  const DEAD_PORT = 1; // privileged + unbound → connect refused immediately
  const server: Server = createServer((req, res) => {
    proxyHttp(req, res, {
      upstreamHost: '127.0.0.1',
      upstreamPort: DEAD_PORT,
      onUpstreamUnreachable: () => {
        healed += 1;
      },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/`, { headers: { accept } });
    const body = await resp.text();
    return { status: resp.status, ct: resp.headers.get('content-type') ?? '', body, healed };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('proxyHttp self-heal on unreachable upstream', () => {
  it('serves the self-refreshing interstitial + fires heal for HTML navigations', async () => {
    const r = await probeUnreachable('text/html,application/xhtml+xml');
    expect(r.status).toBe(503);
    expect(r.ct).toContain('text/html');
    expect(r.body).toContain('<meta http-equiv="refresh"');
    expect(r.healed).toBe(1);
  });

  it('serves a retryable JSON 503 + fires heal for asset/XHR fetches', async () => {
    const r = await probeUnreachable('application/json');
    expect(r.status).toBe(503);
    expect(r.ct).toContain('application/json');
    expect(JSON.parse(r.body)).toMatchObject({ error: 'preview_dev_server_booting', retryable: true });
    expect(r.healed).toBe(1);
  });
});

describe('createPreviewHealer (debounce)', () => {
  const log = { warn: vi.fn() } as never;

  it('resumes only when the Redis NX lock is acquired (one per window)', async () => {
    const resume = vi.fn().mockResolvedValue(undefined);
    // First kick acquires ('OK'); subsequent kicks in-window do not (null).
    const set = vi.fn().mockResolvedValueOnce('OK').mockResolvedValue(null);
    const healer = createPreviewHealer({ redis: { set } as never, resume, log });

    healer.kick('proj-1');
    healer.kick('proj-1');
    healer.kick('proj-1');
    await new Promise((r) => setTimeout(r, 10)); // let the fire-and-forget async settle

    expect(set).toHaveBeenCalledTimes(3);
    expect(set).toHaveBeenCalledWith('preview:heal:proj-1', '1', 'EX', 45, 'NX');
    expect(resume).toHaveBeenCalledTimes(1); // debounced to a single resume
  });

  it('skips (never resumes) when Redis errors — no un-debounced storm', async () => {
    const resume = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn().mockRejectedValue(new Error('redis down'));
    const healer = createPreviewHealer({ redis: { set } as never, resume, log });

    healer.kick('proj-2');
    await new Promise((r) => setTimeout(r, 10));

    expect(resume).not.toHaveBeenCalled();
  });
});
