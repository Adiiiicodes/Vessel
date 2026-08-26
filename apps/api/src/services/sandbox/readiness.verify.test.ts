// TASK 1.2 (part 1) — framework-aware dev-server readiness verification.

import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { deriveFrameworkHint, appHealthPath } from './dev-server.strategy.js';
import { ReadinessService } from './readiness.service.js';

describe('deriveFrameworkHint', () => {
  it('detects Next.js from deps', () => {
    expect(deriveFrameworkHint('npm-dev', { dependencies: { next: '15' } })).toBe('nextjs');
  });
  it('detects Vite from devDependencies', () => {
    expect(deriveFrameworkHint('npm-dev', { devDependencies: { vite: '5' } })).toBe('vite');
  });
  it('falls back to react for an unknown framework with a dev script', () => {
    expect(deriveFrameworkHint('npm-dev', { dependencies: { react: '18' } })).toBe('react');
  });
  it('returns none for static-html / no strategy (no framework gate)', () => {
    expect(deriveFrameworkHint('static-html', null)).toBe('none');
    expect(deriveFrameworkHint('none', null)).toBe('none');
  });
});

describe('appHealthPath', () => {
  it('maps each framework to its health gate', () => {
    expect(appHealthPath('nextjs')).toBe('/_next/static');
    expect(appHealthPath('vite')).toBe('/__vite_ping');
    expect(appHealthPath('react')).toBeNull();
    expect(appHealthPath('none')).toBeNull();
  });
});

describe('ReadinessService.verifyPreviewServing (two-gate)', () => {
  let server: Server | null = null;
  // verifyPreviewServing only touches fetch — the other deps are unused here.
  const svc = new ReadinessService({} as never);

  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
  });

  async function listen(handler: (path: string) => number): Promise<number> {
    server = createServer((req, res) => {
      res.writeHead(handler(req.url ?? '/'));
      res.end();
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (typeof addr !== 'object' || addr === null) throw new Error('server not listening on a port');
    return addr.port;
  }

  it('nextjs: ready only when BOTH / and /_next/static answer <500', async () => {
    const port = await listen((p) => (p === '/' ? 200 : p.startsWith('/_next/static') ? 404 : 200));
    const r = await svc.verifyPreviewServing(port, 'nextjs');
    expect(r).toMatchObject({ ready: true, stage: 'app-health' });
  });

  it('nextjs: NOT ready when / is up but the framework path 5xxs (still compiling)', async () => {
    const port = await listen((p) => (p === '/' ? 200 : 503));
    const r = await svc.verifyPreviewServing(port, 'nextjs');
    expect(r.ready).toBe(false);
    expect(r.stage).toBe('app-health');
  });

  it('nextjs: NOT ready when GET / 5xxs (server up but route crashing)', async () => {
    const port = await listen(() => 502);
    const r = await svc.verifyPreviewServing(port, 'nextjs');
    expect(r).toMatchObject({ ready: false, stage: 'http', status: 502 });
  });

  it('react/none: GET / <500 is authoritative (no second gate)', async () => {
    const port = await listen(() => 200);
    const r = await svc.verifyPreviewServing(port, 'react');
    expect(r).toMatchObject({ ready: true, stage: 'http' });
  });

  it('reports unreachable when nothing is listening', async () => {
    const r = await svc.verifyPreviewServing(1, 'nextjs', 1_000); // port 1: connect refused
    expect(r).toMatchObject({ ready: false, stage: 'http' });
  });
});
