// The web readiness probe, with the HTTP layer mocked (ported from v2).
import { describe, expect, it } from 'vitest';
import {
  MAX_PREVIEW_BODY_BYTES,
  htmlProblem,
  probeWebReady,
  readCappedText,
  sameOriginAssets,
  type PreviewFetch,
} from './preview-ready.js';

interface Reply { status?: number; body?: string; throws?: string; headers?: Record<string, string> }

/** A fake network: path to reply; anything unlisted refuses the connection. */
function net(routes: Record<string, Reply>): { fetchImpl: PreviewFetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: PreviewFetch = async (url, init) => {
    calls.push(url);
    // Every probe request must refuse to follow a tenant's redirect.
    expect(init?.redirect).toBe('manual');
    const reply = routes[new URL(url).pathname];
    if (!reply || reply.throws) throw new Error(reply?.throws ?? 'ECONNREFUSED');
    return {
      status: reply.status ?? 200,
      text: async () => reply.body ?? '',
      headers: { get: (name) => reply.headers?.[name.toLowerCase()] ?? null },
    };
  };
  return { fetchImpl, calls };
}

const HOST = '172.28.0.7';
const PAD = '<div id="root">hello</div>'.padEnd(120, ' ');
const nextPage = `<html><head><link rel="stylesheet" href="/_next/static/css/app.css"/></head><body>${PAD}<script src="/_next/static/chunks/main.js" defer></script></body></html>`;
const probe = (routes: Record<string, Reply>, route?: string): ReturnType<typeof probeWebReady> =>
  probeWebReady(HOST, 3000, { fetchImpl: net(routes).fetchImpl, ...(route ? { route } : {}) });

describe('probeWebReady', () => {
  it('passes a healthy Next page whose static assets answer 200, dialling the bridge IP on the in-container port', async () => {
    const { fetchImpl, calls } = net({ '/': { body: nextPage }, '/_next/static/chunks/main.js': {}, '/_next/static/css/app.css': {} });
    expect(await probeWebReady(HOST, 3000, { fetchImpl })).toMatchObject({ ok: true });
    expect(calls).toHaveLength(3);
    // ADR-0001: never 127.0.0.1:<hostPort> — from the API container that is the API.
    expect(calls.every((u) => u.startsWith('http://172.28.0.7:3000/'))).toBe(true);
  });

  it('fails when nothing listens (a dead dev server)', async () => {
    expect(await probe({})).toMatchObject({ ok: false, kind: 'down' });
  });

  it('fails a 5xx root: the server itself says the page is broken', async () => {
    expect(await probe({ '/': { status: 500, body: nextPage } })).toMatchObject({ ok: false, kind: 'bad_page', reason: 'GET / answered 500' });
  });

  it('a live server with no document at the route is serving, not broken (a JSON API, an app with no root page, basic auth)', async () => {
    expect(await probe({ '/': { status: 404, body: 'Cannot GET /' } })).toMatchObject({ ok: true });
    expect(await probe({ '/': { status: 401 } })).toMatchObject({ ok: true });
    expect(await probe({ '/': { body: '{"ok":true}', headers: { 'content-type': 'application/json; charset=utf-8' } } })).toMatchObject({ ok: true });
  });

  it('never follows a redirect off the origin, for the document or an asset: no second request is made', async () => {
    const away = { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } };
    const doc = net({ '/': away });
    expect(await probeWebReady(HOST, 3000, { fetchImpl: doc.fetchImpl })).toMatchObject({ ok: true });
    expect(doc.calls).toEqual(['http://172.28.0.7:3000/']);

    const asset = net({ '/': { body: nextPage }, '/_next/static/chunks/main.js': away, '/_next/static/css/app.css': {} });
    await probeWebReady(HOST, 3000, { fetchImpl: asset.fetchImpl });
    expect(asset.calls.every((u) => u.startsWith('http://172.28.0.7:3000/'))).toBe(true);
    expect(asset.calls).toHaveLength(3);
  });

  it('follows ONE same-origin hop by hand and judges the page it lands on', async () => {
    const { fetchImpl, calls } = net({ '/': { status: 307, headers: { location: '/login' } }, '/login': { body: `<html><body>${PAD}<h1>Failed to compile</h1></body></html>` } });
    expect(await probeWebReady(HOST, 3000, { fetchImpl })).toMatchObject({ ok: false, kind: 'bad_page' });
    expect(calls).toEqual(['http://172.28.0.7:3000/', 'http://172.28.0.7:3000/login']);
  });

  it('never buffers more than the cap of a tenant body: the stream is cancelled and the page fails', async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = (): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        pull(c) { pulled += 1; c.enqueue(new Uint8Array(256 * 1024).fill(0x61)); },
        cancel() { cancelled = true; },
      });
    const fetchImpl: PreviewFetch = async () => ({ status: 200, text: async () => { throw new Error('unbounded read'); }, body: endless() });
    expect(await probeWebReady(HOST, 3000, { fetchImpl })).toMatchObject({ ok: false, kind: 'bad_page' });
    expect(cancelled).toBe(true);
    // The cap plus a chunk or two of stream read-ahead, not the endless body.
    expect(pulled * 256 * 1024).toBeLessThan(MAX_PREVIEW_BODY_BYTES * 2);
    // A declared length over the cap is refused before a byte is read.
    const declared = { status: 200, text: async () => 'x', headers: { get: () => String(MAX_PREVIEW_BODY_BYTES + 1) } };
    expect(await readCappedText(declared)).toBeNull();
  });

  it('reports an asset that never answered apart from one that answered non-200 (a bundle still compiling)', async () => {
    const page = `<html><body>${PAD}<script src="/index.bundle"></script></body></html>`;
    expect(await probe({ '/': { body: page }, '/index.bundle': { throws: 'The operation was aborted due to timeout' } }))
      .toMatchObject({ ok: false, kind: 'asset', unanswered: true });
    const missing = await probe({ '/': { body: page }, '/index.bundle': { status: 404 } });
    expect(missing).toMatchObject({ ok: false, kind: 'asset' });
    expect(missing).not.toHaveProperty('unanswered');
  });

  it('extracts assets in linear time from hostile HTML (a megabyte of unclosed tags)', () => {
    for (const tag of ['<link rel="stylesheet" ', '<script ', '<link href="/a.css" ']) {
      const hostile = `<html><body>${tag.repeat(Math.ceil((1024 * 1024) / tag.length))}`;
      const t0 = performance.now();
      expect(sameOriginAssets(hostile, 'http://172.28.0.7:3000/')).toEqual({ scripts: [], styles: [] });
      // One `>` a megabyte away must not be searched for once per tag.
      expect(sameOriginAssets(`${hostile}>`, 'http://172.28.0.7:3000/').scripts).toEqual([]);
      // The old patterns were quadratic/cubic here: seconds at 32 KB, days at 1 MB.
      expect(performance.now() - t0).toBeLessThan(1_000);
    }
  });

  it('fails a 200 with an empty body or no <body>', async () => {
    expect(await probe({ '/': { body: '' } })).toMatchObject({ ok: false, kind: 'bad_page' });
    expect(await probe({ '/': { body: '<html><body></body></html>' } })).toMatchObject({ ok: false, reason: 'the page is an empty shell (26 bytes)' });
  });

  it('fails a framework error page served with a 200', async () => {
    for (const marker of ['<div id="__next_error__"></div>', '<h1>Failed to compile</h1>', '<span> Build Error </span>', 'Application error: a client-side exception has occurred']) {
      expect(await probe({ '/': { body: `<html><body>${PAD}${marker}</body></html>` } })).toMatchObject({ ok: false, kind: 'bad_page' });
    }
  });

  it('does not mistake prose for an error page', () => {
    expect(htmlProblem(`<html><body>${PAD}<p>How to fix a Build Error in your CI, and other application errors.</p></body></html>`)).toBeNull();
  });

  it('fails when a /_next/static chunk 404s: the clobbered .next the HTML hides', async () => {
    expect(await probe({ '/': { body: nextPage }, '/_next/static/chunks/main.js': { status: 404 }, '/_next/static/css/app.css': {} }))
      .toMatchObject({ ok: false, kind: 'asset', reason: '/_next/static/chunks/main.js answered 404' });
  });

  it('prefers the /_next/static script over an earlier unrelated one', async () => {
    const page = `<html><body>${PAD}<script src="/analytics.js"></script><script src="/_next/static/chunks/main.js"></script></body></html>`;
    const { fetchImpl, calls } = net({ '/': { body: page }, '/_next/static/chunks/main.js': {} });
    expect(await probeWebReady(HOST, 3000, { fetchImpl })).toMatchObject({ ok: true });
    expect(calls.some((u) => u.endsWith('/analytics.js'))).toBe(false);
  });

  it('holds a non-Next app (Vite) to its own first script, not to a Next path', async () => {
    const page = `<html><body>${PAD}<script type="module" src="/src/main.tsx"></script></body></html>`;
    expect(await probe({ '/': { body: page }, '/src/main.tsx': {} })).toMatchObject({ ok: true });
    expect(await probe({ '/': { body: page } })).toMatchObject({ ok: false, kind: 'asset' });
  });

  it('accepts a static page that references no assets on its HTML alone', async () => {
    expect(await probe({ '/': { body: `<html><body>${PAD}</body></html>` } })).toMatchObject({ ok: true });
  });

  it('ignores cross-origin assets (a CDN script is not the preview)', () => {
    const page = '<script src="https://cdn.example.com/x.js"></script><script src="/a.js?x=1&amp;y=2"></script><link href="/s.css" rel="stylesheet">';
    expect(sameOriginAssets(page, 'http://172.28.0.7:3000/')).toEqual({
      scripts: ['http://172.28.0.7:3000/a.js?x=1&y=2'],
      styles: ['http://172.28.0.7:3000/s.css'],
    });
  });

  it('judges the route it is told to, and says which route failed', async () => {
    expect(await probe({ '/dashboard': { body: `<html><body>${PAD}</body></html>` } }, '/dashboard')).toMatchObject({ ok: true });
    expect(await probe({ '/': { body: nextPage } }, '/dashboard')).toMatchObject({ ok: false, kind: 'down', reason: 'GET /dashboard did not answer: ECONNREFUSED' });
  });
});
