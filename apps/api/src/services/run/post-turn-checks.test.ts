// The entry point a thread turn calls. What is pinned here is the contract a
// caller on the turn's own path depends on: it never throws, it comes back
// inside its budget, and a check that did not run says so instead of passing.

import { describe, it, expect, vi } from 'vitest';

import {
  capturePagesBeforeTurn,
  runPostTurnChecks,
  type PostTurnChecksDeps,
} from './post-turn-checks.js';
import { detectStack, type StackDetection } from '../sandbox/stack-detector.js';

const NEXT = detectStack({
  files: new Set(['package.json', 'app/page.tsx']),
  packageJson: { scripts: { dev: 'next dev', build: 'next build' }, dependencies: { next: '15.0.0' } },
});
const PYTHON = detectStack({
  files: new Set(['requirements.txt', 'main.py']),
  packageJson: null,
  manifests: { requirementsTxt: 'fastapi' },
});

const scanLine = (over: Record<string, unknown> = {}): string =>
  `@@VESSEL_SOURCE_CHECKS@@${JSON.stringify({ ast: true, inconclusive: false, files: 3, nestedForm: [], actionResult: [], unicodeEscape: [], ...over })}`;

interface World {
  pages?: string;
  scan?: string;
  host?: string | null;
  stack?: StackDetection | null;
  /** path → response; anything else is a plain 200. */
  serve?: Record<string, { status: number; body: string }>;
}

function harness(world: World = {}): {
  deps: PostTurnChecksDeps;
  execs: Array<{ user: string | undefined; cmd: string }>;
  fetched: string[];
} {
  const execs: Array<{ user: string | undefined; cmd: string }> = [];
  const fetched: string[] = [];
  const deps: PostTurnChecksDeps = {
    log: { info: vi.fn(), warn: vi.fn() },
    container: {
      getContainerEndpoints: async () => (world.host === null ? null : { host: world.host ?? '172.18.0.5' }),
    },
    makeExec: (_containerId, user) => async (cmd) => {
      execs.push({ user, cmd });
      if (cmd.includes('find app src/app')) return world.pages ?? 'app/page.tsx\napp/about/page.tsx\n';
      if (cmd.includes('node -e')) return world.scan ?? scanLine();
      return '';
    },
    detectWorkspaceStack: async () => (world.stack === undefined ? NEXT : world.stack),
    fetchImpl: (async (url: URL) => {
      fetched.push(String(url));
      const hit = world.serve?.[url.pathname];
      return new Response(hit?.body ?? '<html>ok</html>', { status: hit?.status ?? 200 });
    }) as unknown as typeof fetch,
    sweepPlan: { maxRoutes: 25, budgetMs: 60_000, concurrency: 1, retry5xxMs: 0 },
  };
  return { deps, execs, fetched };
}

const INPUT = { workspaceId: 'ws-1', containerId: 'c-1' };

describe('runPostTurnChecks', () => {
  it('runs every check on a healthy Next.js workspace and finds nothing', async () => {
    const { deps, fetched } = harness();
    const res = await runPostTurnChecks(deps, { ...INPUT, pagesBefore: ['/', '/about'] });
    expect([...res.ran].sort()).toEqual(['nested-form', 'page-regression', 'page-sweep', 'unguarded-action-result', 'unicode-escape']);
    expect(res.findings).toEqual([]);
    expect(res.skipped).toEqual([]);
    // The preview is dialled on the container's bridge IP and the fixed in-container port.
    expect(fetched).toEqual(['http://172.18.0.5:3000/', 'http://172.18.0.5:3000/about']);
  });

  it('reports a page that throws as an error, with its route', async () => {
    const { deps } = harness({ serve: { '/about': { status: 500, body: 'Error: headers() failed\n at About' } } });
    const res = await runPostTurnChecks(deps, INPUT);
    expect(res.findings).toEqual([
      { check: 'page-sweep', severity: 'error', message: '/about → HTTP 500: headers() failed', route: '/about' },
    ]);
  });

  it('reports a page that is gone after the turn as advisory — it cannot know the user asked for that', async () => {
    const { deps } = harness({ pages: 'app/page.tsx\n' });
    const res = await runPostTurnChecks(deps, { ...INPUT, pagesBefore: ['/', '/pricing', '/blog/[slug]'] });
    const lost = res.findings.filter((f) => f.check === 'page-regression');
    expect(lost.map((f) => [f.route, f.severity])).toEqual([
      ['/pricing', 'advisory'],
      ['/blog/[slug]', 'advisory'],
    ]);
    expect(res.ran).toContain('page-regression');
  });

  it('skips the no-regression check without a baseline, or when the page list reads empty now', async () => {
    const none = await runPostTurnChecks(harness().deps, INPUT);
    expect(none.skipped).toContainEqual({ check: 'page-regression', reason: expect.stringContaining('before the turn') as string });
    const empty = await runPostTurnChecks(harness({ pages: '' }).deps, { ...INPUT, pagesBefore: ['/', '/about'] });
    expect(empty.ran).not.toContain('page-regression');
    expect(empty.findings).toEqual([]);
  });

  it('turns the source scan into findings with a file and a severity', async () => {
    const { deps } = harness({
      scan: scanLine({
        nestedForm: [{ file: 'app/edit.tsx', line: 6, outerLine: 3 }],
        actionResult: [{ file: 'app/signup.tsx', line: 5, variable: 'result' }],
        unicodeEscape: [{ file: 'components/hero.tsx', line: 4, escape: '\\u00b7' }],
      }),
    });
    const res = await runPostTurnChecks(deps, INPUT);
    expect(res.findings.map((f) => [f.check, f.severity, f.file])).toEqual([
      ['nested-form', 'error', 'app/edit.tsx'],
      ['unguarded-action-result', 'error', 'app/signup.tsx'],
      ['unicode-escape', 'advisory', 'components/hero.tsx'],
    ]);
    expect(res.findings[0]?.message).toMatch(/^app\/edit\.tsx:6 — /);
  });

  it('skips the sweep, not fails it, when no preview answers', async () => {
    const { deps } = harness();
    deps.fetchImpl = (async () => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch;
    const res = await runPostTurnChecks(deps, INPUT);
    expect(res.ran).not.toContain('page-sweep');
    expect(res.skipped).toContainEqual({ check: 'page-sweep', reason: expect.stringContaining('never answered') as string });
    expect(res.findings).toEqual([]);
  });

  it('never dials loopback: with no bridge address, or in host-port mode, the sweep is skipped', async () => {
    for (const host of [null, '127.0.0.1']) {
      const { deps, fetched } = harness({ host });
      const res = await runPostTurnChecks(deps, INPUT);
      expect(fetched).toEqual([]);
      expect(res.skipped.map((s) => s.check)).toContain('page-sweep');
      expect(res.ran).toContain('nested-form');
    }
  });

  it('skips the page checks on a stack it does not understand, and everything when the stack is unreadable', async () => {
    const python = await runPostTurnChecks(harness({ stack: PYTHON }).deps, INPUT);
    expect(python.ran).toEqual([]);
    expect(python.skipped.map((s) => s.check).sort()).toEqual([
      'nested-form', 'page-regression', 'page-sweep', 'unguarded-action-result', 'unicode-escape',
    ]);
    const unreadable = await runPostTurnChecks(harness({ stack: null }).deps, INPUT);
    expect(unreadable.ran).toEqual([]);
    expect(unreadable.skipped).toHaveLength(5);
  });

  it('says which dynamic routes it could not request', async () => {
    const { deps } = harness({ pages: 'app/page.tsx\napp/blog/[slug]/page.tsx\n' });
    const res = await runPostTurnChecks(deps, INPUT);
    expect(res.ran).toContain('page-sweep');
    expect(res.skipped).toContainEqual({ check: 'page-sweep', reason: expect.stringMatching(/^partial: .*\/blog\/\[slug\]/) as string });
  });

  it('execs as the workspace user with the secrets unset', async () => {
    const { deps, execs } = harness();
    await runPostTurnChecks(deps, INPUT);
    expect(execs.length).toBeGreaterThanOrEqual(2);
    for (const e of execs) {
      expect(e.user).toBe('vessel');
      expect(e.cmd).toMatch(/^unset .*OPENROUTER_API_KEY.*ASTRA_SERVER_PASSWORD/);
    }
  });

  it('never throws, whatever its dependencies do', async () => {
    const deps: PostTurnChecksDeps = {
      log: { info: vi.fn(), warn: vi.fn() },
      container: { getContainerEndpoints: () => Promise.reject(new Error('docker down')) },
      makeExec: () => () => Promise.reject(new Error('container gone')),
      detectWorkspaceStack: async () => NEXT,
    };
    const res = await runPostTurnChecks(deps, INPUT);
    expect(res.ran).toEqual([]);
    expect(res.findings).toEqual([]);
    expect(res.skipped.map((s) => s.check).sort()).toEqual([
      'nested-form', 'page-regression', 'page-sweep', 'unguarded-action-result', 'unicode-escape',
    ]);

    const broken = { ...deps, makeExec: () => { throw new Error('no docker'); } };
    await expect(runPostTurnChecks(broken, INPUT)).resolves.toMatchObject({ ran: [] });
  });

  it('comes back at its budget with the unfinished checks marked skipped', async () => {
    const { deps } = harness();
    // The source scan hangs forever; the page checks are fine.
    const inner = deps.makeExec.bind(deps);
    deps.makeExec = (id, user) => (cmd) => (cmd.includes('node -e') ? new Promise<string>(() => undefined) : inner(id, user)(cmd));
    deps.budgetMs = 150;
    const started = Date.now();
    const res = await runPostTurnChecks(deps, { ...INPUT, pagesBefore: ['/'] });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.ran).toEqual(expect.arrayContaining(['page-sweep', 'page-regression']));
    expect(res.skipped).toContainEqual({ check: 'nested-form', reason: 'the post-turn time budget ran out' });
    expect(res.skipped).toContainEqual({ check: 'unguarded-action-result', reason: 'the post-turn time budget ran out' });
  });

  it('cuts the sweep to the time it has left, so the sweep ends on its own and says what it did not reach', async () => {
    const { deps, fetched } = harness({
      pages: Array.from({ length: 12 }, (_, i) => `app/p${i}/page.tsx`).join('\n'),
    });
    const instant = deps.fetchImpl as typeof fetch;
    deps.fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return instant(...args);
    }) as typeof fetch;
    // 12 pages × 60 ms is 720 ms of sweep inside a 400 ms call. The plan's own
    // 60 s budget would let the outer deadline cut it off with no verdict.
    deps.budgetMs = 400;
    const res = await runPostTurnChecks(deps, INPUT);
    expect(res.ran).toContain('page-sweep');
    expect(res.skipped).toContainEqual({
      check: 'page-sweep',
      reason: 'partial: 0 page(s) did not answer and the time budget ran out with pages still queued',
    });
    expect(fetched.length).toBeLessThan(12);
  });

  it('keeps the findings of a sweep the deadline cut off', async () => {
    const { deps } = harness({
      pages: 'app/a/page.tsx\napp/b/page.tsx\n',
      serve: { '/a': { status: 500, body: 'Error: headers() failed' } },
    });
    const answer = deps.fetchImpl as typeof fetch;
    // /b never answers (until aborted), so the sweep is still running at the deadline.
    deps.fetchImpl = ((url: URL, init?: RequestInit) =>
      url.pathname === '/b'
        ? new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
        : answer(url, init)) as unknown as typeof fetch;
    deps.budgetMs = 200;
    const res = await runPostTurnChecks(deps, INPUT);
    expect(res.findings).toEqual([
      { check: 'page-sweep', severity: 'error', message: '/a → HTTP 500: headers() failed', route: '/a' },
    ]);
    expect(res.ran).toContain('page-sweep');
    expect(res.skipped).toContainEqual({
      check: 'page-sweep',
      reason: 'partial: the post-turn time budget ran out before every page was requested',
    });
  });

  it('stops when the turn is cancelled', async () => {
    const { deps, fetched } = harness();
    const abort = new AbortController();
    abort.abort();
    const res = await runPostTurnChecks(deps, { ...INPUT, abortSignal: abort.signal });
    expect(fetched).toEqual([]);
    expect(res.ran).not.toContain('page-sweep');
  });
});

describe('capturePagesBeforeTurn', () => {
  it('returns the declared pages, static and dynamic', async () => {
    const { deps, execs } = harness({ pages: 'app/page.tsx\nsrc/app/(shop)/cart/page.tsx\napp/blog/[slug]/page.tsx\n' });
    expect(await capturePagesBeforeTurn(deps, INPUT)).toEqual(['/', '/cart', '/blog/[slug]']);
    expect(execs[0]?.user).toBe('vessel');
    expect(execs[0]?.cmd).toMatch(/^unset /);
  });

  it('returns null rather than throwing when the list cannot be read', async () => {
    const { deps } = harness();
    deps.makeExec = () => () => Promise.reject(new Error('container gone'));
    expect(await capturePagesBeforeTurn(deps, INPUT)).toBeNull();
  });
});
