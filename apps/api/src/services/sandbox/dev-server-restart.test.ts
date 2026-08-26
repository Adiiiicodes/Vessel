// Whether a refinement's edits need the dev server restarted, or just reloaded.
//
// The bias under test is asymmetric on purpose. Missing a restart makes a
// change look like it silently did nothing, and the user re-asks and pays
// twice. Restarting unnecessarily costs several seconds of blank preview on
// every ordinary edit — which is nearly all of them. So: never restart for
// page/component work, always restart for the small set of files Next reads
// exactly once.

import { describe, it, expect } from 'vitest';
import { requiresDevServerRestart, ChangedFileTracker } from './dev-server-restart.js';

describe('requiresDevServerRestart — per-process targeting', () => {
  it('restarts the backend for ANY change under server/', () => {
    // The backend is launched as `tsx src/index.ts`, not `tsx watch`, so it
    // reloads nothing. A rewritten route really did get written and the process
    // really did keep serving the old one — which reads to the user as the
    // refinement having silently done nothing.
    const d = requiresDevServerRestart(['/app/server/src/routes/orders.ts']);
    expect(d.restart).toBe(true);
    expect(d.targets).toEqual(['backend']);
  });

  it('does not bounce the frontend for a backend-only change', () => {
    // Bouncing Next costs a blank preview and a full recompile. A change that
    // never touched the frontend must not pay for it.
    const d = requiresDevServerRestart([
      '/app/server/src/index.ts',
      '/app/server/src/db/schema.ts',
    ]);
    expect(d.targets).not.toContain('frontend');
  });

  it('does not mistake Next.js server-side folders for the companion backend', () => {
    // `lib/server/` and route-group `server/` dirs are ordinary Next conventions.
    // Matching `server` anywhere in the path would bounce the Node process on
    // half of all frontend refinements.
    const d = requiresDevServerRestart([
      '/app/lib/server/db.ts',
      '/app/app/(marketing)/server/page.tsx',
      '/app/components/server/Table.tsx',
    ]);
    expect(d.restart).toBe(false);
    expect(d.targets).toEqual([]);
  });

  it('restarts both when a turn touched both halves', () => {
    const d = requiresDevServerRestart([
      '/app/next.config.mjs',
      '/app/server/src/index.ts',
    ]);
    expect(d.targets).toContain('frontend');
    expect(d.targets).toContain('backend');
  });

  it('anchors on the dual-project workspace roots too', () => {
    // A dual project's website lives at /app/website, so its companion backend
    // is /app/website/server — not /app/server.
    expect(requiresDevServerRestart(['/app/website/server/src/index.ts']).targets).toEqual([
      'backend',
    ]);
    expect(requiresDevServerRestart(['server/src/index.ts']).targets).toEqual(['backend']);
  });

  it('reports no targets when nothing needs restarting', () => {
    const d = requiresDevServerRestart(['/app/app/page.tsx']);
    expect(d.restart).toBe(false);
    expect(d.targets).toEqual([]);
    expect(d.reason).toBeNull();
  });
});

describe('requiresDevServerRestart', () => {
  it('does not restart for ordinary page and component edits', () => {
    const d = requiresDevServerRestart([
      '/app/app/page.tsx',
      '/app/components/Hero.tsx',
      '/app/app/globals.css',
      '/app/lib/utils.ts',
      '/app/app/about/page.tsx',
    ]);
    expect(d.restart).toBe(false);
    expect(d.reason).toBeNull();
  });

  it.each([
    ['/app/next.config.mjs', 'next.config.mjs'],
    ['/app/next.config.ts', 'next.config.ts'],
    ['/app/package.json', 'package.json'],
    ['/app/package-lock.json', 'package-lock.json'],
    ['/app/.env', '.env'],
    ['/app/.env.local', '.env.local'],
    ['/app/tailwind.config.ts', 'tailwind.config.ts'],
    ['/app/postcss.config.mjs', 'postcss.config.mjs'],
    ['/app/middleware.ts', 'middleware.ts'],
    ['/app/tsconfig.json', 'tsconfig.json'],
    ['/app/drizzle.config.ts', 'drizzle.config.ts'],
    ['/app/instrumentation.ts', 'instrumentation.ts'],
  ])('restarts for %s', (path, base) => {
    const d = requiresDevServerRestart([path]);
    expect(d.restart).toBe(true);
    expect(d.reason).toContain(base);
  });

  it('finds a trigger buried among ordinary edits', () => {
    const d = requiresDevServerRestart([
      '/app/components/Nav.tsx',
      '/app/app/page.tsx',
      '/app/next.config.mjs',
    ]);
    expect(d.restart).toBe(true);
  });

  it('matches regardless of workspace layout', () => {
    // A dual project keeps the web app at /app/website; the rule is on the
    // basename precisely so it does not need to know that.
    expect(requiresDevServerRestart(['/app/website/next.config.mjs']).restart).toBe(true);
  });

  it('is not fooled by a lookalike filename', () => {
    // These are ordinary source files that merely mention a config name.
    expect(
      requiresDevServerRestart([
        '/app/lib/next.config.helper.ts',
        '/app/components/PackageJsonViewer.tsx',
        '/app/app/env/page.tsx',
      ]).restart,
    ).toBe(false);
  });

  it('says no for an empty change set', () => {
    expect(requiresDevServerRestart([]).restart).toBe(false);
  });
});

describe('ChangedFileTracker', () => {
  const ev = (path: string): string => JSON.stringify({ engine: 'anton', data: { path } });

  it('collects paths off file_write events', () => {
    const t = new ChangedFileTracker();
    t.observe('file_write', ev('/app/app/page.tsx'));
    t.observe('file_write', ev('/app/next.config.mjs'));
    expect(t.list()).toEqual(['/app/app/page.tsx', '/app/next.config.mjs']);
  });

  it('ignores every other event', () => {
    const t = new ChangedFileTracker();
    t.observe('tool_call', ev('/app/x.ts'));
    t.observe('agent_progress', '{"data":{"thinking":"…"}}');
    expect(t.list()).toEqual([]);
  });

  it('de-duplicates a file written several times in a turn', () => {
    const t = new ChangedFileTracker();
    t.observe('file_write', ev('/app/app/page.tsx'));
    t.observe('file_write', ev('/app/app/page.tsx'));
    expect(t.list()).toHaveLength(1);
  });

  it('survives a malformed event', () => {
    const t = new ChangedFileTracker();
    t.observe('file_write', 'not json');
    t.observe('file_write', '{}');
    t.observe('file_write', ev('/app/a.ts'));
    expect(t.list()).toEqual(['/app/a.ts']);
  });

  it('caps itself and admits when the list is incomplete', () => {
    // A "no restart needed" answer read off a truncated list is not
    // authoritative, so the caller has to be able to tell.
    const t = new ChangedFileTracker(2);
    t.observe('file_write', ev('/app/a.ts'));
    t.observe('file_write', ev('/app/b.ts'));
    t.observe('file_write', ev('/app/next.config.mjs'));
    expect(t.list()).toHaveLength(2);
    expect(t.truncated).toBe(true);
  });
});
