// T12-C — the "Preview on your phone" QR endpoint used to be a passthrough to
// the legacy DAX engine's own QR renderer. A dual/Astra project never runs
// DAX, so that fetch threw `TypeError: fetch failed ... ECONNREFUSED` on every
// request (`preview_qr_passthrough_failed`) instead of returning a QR.
//
// `resolvePreviewSource` is the fix's core logic: pick the right source URL
// (legacy DAX registration, or the dual pipeline's mobile lane) with no
// network call at all. It's exported dependency-injected specifically so it
// can be unit-tested without booting a Fastify app — see preview.routes.ts.

import { describe, it, expect } from 'vitest';
import { toString as renderQrCodeSvg } from 'qrcode';
import { resolvePreviewSource, type PreviewSourceDeps } from './preview.routes.js';
import type { PreviewTarget } from '../preview.types.js';

function deps(overrides: Partial<PreviewSourceDeps> = {}): PreviewSourceDeps {
  return {
    previewRegistry: { get: async () => null },
    containerService: { getState: async () => null },
    ...overrides,
  };
}

describe('resolvePreviewSource', () => {
  it('reports none when neither the legacy registry nor container state has anything', async () => {
    const source = await resolvePreviewSource(deps(), 'proj-1');
    expect(source).toEqual({
      status: 'none',
      strategy: null,
      expUrl: null,
      webPreviewUrl: null,
      qrTargetUrl: null,
      updatedAt: null,
    });
  });

  it('prefers the legacy DAX exp:// deep link when a target is registered', async () => {
    const target: PreviewTarget = {
      projectId: 'proj-1',
      containerIp: '172.31.0.7',
      ports: [{ name: 'mobile', port: 8081, visibility: 'public' }],
      expUrl: 'exp://192.168.1.5:8081',
      webUrl: 'https://proj-1.testing.preview.microdolphin.com/',
      strategy: 'expo-proxy',
      status: 'ready',
      updatedAt: 1700000000000,
    };
    const source = await resolvePreviewSource(
      deps({ previewRegistry: { get: async () => target } }),
      'proj-1',
    );
    expect(source.qrTargetUrl).toBe('exp://192.168.1.5:8081');
    expect(source.expUrl).toBe('exp://192.168.1.5:8081');
    expect(source.status).toBe('ready');
    expect(source.strategy).toBe('expo-proxy');
  });

  it('falls back to the dual/Astra mobile lane URL when there is no legacy registration', async () => {
    // This is exactly the T12-C reproduction shape: a dual project with a live
    // mobile-<projectId> lane and NO DAX registration (DAX never ran for it).
    const source = await resolvePreviewSource(
      deps({
        containerService: {
          getState: async () => ({
            status: 'running',
            mobilePreviewUrl: 'https://mobile-0693c3e9.testing.preview.microdolphin.com/',
            startedAt: 1700000000000,
          }),
        },
      }),
      '0693c3e9',
    );
    expect(source.qrTargetUrl).toBe('https://mobile-0693c3e9.testing.preview.microdolphin.com/');
    expect(source.webPreviewUrl).toBe('https://mobile-0693c3e9.testing.preview.microdolphin.com/');
    expect(source.expUrl).toBeNull(); // no native Expo Go deep link for a web-mode mobile lane
    expect(source.status).toBe('ready');
    expect(source.strategy).toBe('dual-mobile-web');
  });

  it('reports "starting" when the mobile lane container state is not yet running', async () => {
    const source = await resolvePreviewSource(
      deps({
        containerService: {
          getState: async () => ({ status: 'building', mobilePreviewUrl: 'https://mobile-x.preview.example/' }),
        },
      }),
      'proj-x',
    );
    expect(source.status).toBe('starting');
    expect(source.qrTargetUrl).toBe('https://mobile-x.preview.example/');
  });

  it('never lets a lookup failure escape — degrades to the next source instead of throwing', async () => {
    const source = await resolvePreviewSource(
      deps({
        previewRegistry: { get: async () => { throw new Error('redis down'); } },
        containerService: {
          getState: async () => ({ status: 'running', mobilePreviewUrl: 'https://mobile-y.preview.example/' }),
        },
      }),
      'proj-y',
    );
    expect(source.qrTargetUrl).toBe('https://mobile-y.preview.example/');
  });

  it('reports none when both lookups fail, instead of throwing', async () => {
    await expect(
      resolvePreviewSource(
        deps({
          previewRegistry: { get: async () => { throw new Error('redis down'); } },
          containerService: { getState: async () => { throw new Error('redis down too'); } },
        }),
        'proj-z',
      ),
    ).resolves.toEqual({
      status: 'none',
      strategy: null,
      expUrl: null,
      webPreviewUrl: null,
      qrTargetUrl: null,
      updatedAt: null,
    });
  });
});

// Smoke-tests the actual library call the qr.svg route makes (T12-C replaced a
// DAX fetch with this in-process render) — confirms the call signature used in
// preview.routes.ts really does produce a scannable SVG, offline, for both
// kinds of target URL resolvePreviewSource can hand it.
describe('in-process QR rendering (qrcode package)', () => {
  it('renders a mobile-lane https:// URL as an SVG', async () => {
    const svg = await renderQrCodeSvg('https://mobile-0693c3e9.testing.preview.microdolphin.com/', {
      type: 'svg',
      margin: 1,
    });
    expect(svg).toContain('<svg');
    expect(svg).toContain('viewBox');
  });

  it('renders an exp:// deep link as an SVG', async () => {
    const svg = await renderQrCodeSvg('exp://192.168.1.5:8081', { type: 'svg', margin: 1 });
    expect(svg).toContain('<svg');
  });
});
