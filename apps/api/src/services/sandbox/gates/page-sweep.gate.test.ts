// The page sweep: what counts as a page, what counts as a broken one, and the
// three ways a sweep must NOT produce a finding — a healthy 200 that happens to
// contain Next's not-found boilerplate, a 5xx that is `next dev` mid-recompile,
// and a dev server that never answered at all.

import { describe, it, expect, vi } from 'vitest';

import {
  MAX_PAGE_BODY_BYTES,
  declaredPages,
  declaredPagesCommand,
  fetchTenantPage,
  fitsPattern,
  lostPages,
  pageError,
  pageSet,
  pageSweepGate,
  sameOriginLinks,
  sweepPages,
  sweepWorkspacePages,
  type PageSweepPlan,
} from './page-sweep.gate.js';
import type { GateContext } from './gate.js';
import { detectStack } from '../stack-detector.js';

const PLAN: PageSweepPlan = { maxRoutes: 25, budgetMs: 60_000, concurrency: 1, retry5xxMs: 0 };
const ok = (body = '<html><body>fine</body></html>'): { status: number; body: string } => ({ status: 200, body });

const NEXT_RECIPE = detectStack({
  files: new Set(['package.json', 'app/page.tsx']),
  packageJson: { scripts: { dev: 'next dev', build: 'next build' }, dependencies: { next: '15.0.0' } },
}).verification;
const VITE_RECIPE = detectStack({
  files: new Set(['package.json', 'index.html', 'vite.config.ts']),
  packageJson: { scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '7.0.0' } },
}).verification;

const ctx = (over: Partial<GateContext>): GateContext => ({
  workDir: '/app',
  exec: async () => '',
  recipe: NEXT_RECIPE,
  ...over,
});

describe('declaredPages', () => {
  it('maps page files to URLs, keeping dynamic routes apart and not inventing a root page', () => {
    const pages = declaredPages([
      'app/about/page.tsx',
      'src/app/(marketing)/pricing/page.jsx',
      'app/blog/[slug]/page.tsx',
      'app/docs/[[...path]]/page.mdx',
      'app/@modal/login/page.tsx',
      'app/(.)photo/page.tsx',
      'app/_lib/page.ts',
      'app/layout.tsx',
      '',
    ]);
    expect(pages.routes).toEqual(['/about', '/pricing']);
    expect(pages.dynamic).toEqual(['/blog/[slug]', '/docs/[[...path]]']);
  });

  it('reads the root page as /', () => {
    expect(declaredPages(['app/page.tsx']).routes).toEqual(['/']);
  });

  it('lists the page files with one bounded find that cannot fail the exec', () => {
    const cmd = declaredPagesCommand('/app');
    expect(cmd).toContain('find app src/app');
    expect(cmd).toContain('| head -200 || true');
  });
});

describe('fitsPattern', () => {
  it('matches concrete paths to dynamic patterns', () => {
    expect(fitsPattern('/blog/hello?x=1', '/blog/[slug]')).toBe(true);
    expect(fitsPattern('/blog', '/blog/[slug]')).toBe(false);
    expect(fitsPattern('/docs/a/b', '/docs/[...path]')).toBe(true);
    expect(fitsPattern('/docs', '/docs/[...path]')).toBe(false);
    expect(fitsPattern('/docs', '/docs/[[...path]]')).toBe(true);
    expect(fitsPattern('/shop/x', '/blog/[slug]')).toBe(false);
  });
});

describe('lostPages — the no-regression check', () => {
  it('reports pages that were declared before and are not now, dynamic ones included', () => {
    const before = pageSet(['app/page.tsx', 'app/about/page.tsx', 'app/blog/[slug]/page.tsx']);
    const after = pageSet(['app/page.tsx', 'app/contact/page.tsx']);
    expect(lostPages(before, after)).toEqual(['/about', '/blog/[slug]']);
  });

  it('gives no verdict when the tree declares nothing now — a failed read is not "everything was deleted"', () => {
    expect(lostPages(['/', '/about'], [])).toBeNull();
    expect(lostPages([], ['/'])).toBeNull();
  });
});

describe('pageError', () => {
  it('does not read Next not-found boilerplate inside a healthy 200 as a missing page', () => {
    // next dev inlines the router's not-found text into the flight payload of ordinary pages.
    const body = '<html><h2>Find us</h2><script>self.__next_f.push("This page could not be found.")</script></html>';
    expect(pageError(200, body)).toBeNull();
  });

  it('reports a real 404 and any 4xx that is not a sign-in wall', () => {
    expect(pageError(404, '')).toBe('HTTP 404: this route does not exist');
    expect(pageError(422, '')).toBe('HTTP 422 from the running app');
    expect(pageError(401, '')).toBeNull();
    expect(pageError(403, '')).toBeNull();
  });

  it('carries the first line of the error out of a framework error page', () => {
    const body =
      '<script id="__NEXT_DATA__">{"err":{"name":"Error","message":"Cannot read properties of undefined (reading \'map\')\\n    at Page (app/page.tsx:4:20)"}}</script>';
    expect(pageError(500, body)).toBe("HTTP 500: Cannot read properties of undefined (reading 'map')");
    expect(pageError(503, 'nope')).toBe('HTTP 503 from the running app');
  });

  it('reports an error overlay served with a 200', () => {
    expect(pageError(200, '<html id="__next_error__"><h2>headers() was called outside a request</h2></html>')).toBe(
      '__next_error__: headers() was called outside a request',
    );
  });
});

describe('sameOriginLinks', () => {
  it('keeps document links of this app and drops everything else', () => {
    const body = `
      <a href="/blog/hello">post</a>
      <a class="x" href='pricing?plan=pro#top'>pricing</a>
      <a href="https://evil.example/x">off origin</a>
      <a href="//evil.example/y">protocol relative</a>
      <a href="/api/logout">api</a>
      <a href="/files/report.pdf">asset</a>
      <a href="/export" download>download</a>
      <a href="/reset?token=abc">credential</a>
      <a href="#section">hash</a>
      <a href="mailto:a@b.c">mail</a>
      <a title="see href=/fake >" href="/real">quoted</a>
      <script>var s = '<a href="/from-script">x</a>';</script>
      <!-- <a href="/commented">x</a> -->`;
    expect(sameOriginLinks(body, '/docs/', 40)).toEqual(['/blog/hello', '/docs/pricing?plan=pro', '/real']);
  });

  it('stops at the cap', () => {
    const body = Array.from({ length: 10 }, (_, i) => `<a href="/p${i}">x</a>`).join('');
    expect(sameOriginLinks(body, '/', 3)).toHaveLength(3);
  });
});

describe('a hostile body — these scans run on the API event loop', () => {
  // Each of these took 2.6–75 s before the scans were made linear, with every
  // timer (the sweep budget included) and every other tenant's request stalled.
  const SIZE = 512 * 1024;
  const fill = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
  const timed = (fn: () => unknown): number => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  };

  it.each(['<!--', '<script>', '<script ', '<a ', '<a "', "<a href='"])('extracts links from 512 KB of %j in well under a second', (unit) => {
    expect(timed(() => sameOriginLinks(fill(unit), '/', 25))).toBeLessThan(1000);
  });

  it.each(['<h2 ', '<h2>', '"message":"', '"message" ', 'Error:', 'Error: \n'])('reads the error line out of 512 KB of %j in well under a second', (unit) => {
    expect(timed(() => pageError(500, fill(unit)))).toBeLessThan(1000);
  });

  it('still strips scripts and comments, whatever their case, and an unterminated one to the end', () => {
    const html =
      '<a href="/a">a</a><SCRIPT type="x">"<a href=\'/in-script\'>"</Script ><a href="/b">b</a>' +
      '<!-- <a href="/in-comment">x</a> --><a href="/c">c</a><script>var s = "<a href=\'/cut\'>"';
    expect(sameOriginLinks(html, '/', 25)).toEqual(['/a', '/b', '/c']);
  });

  it('still reads an <h2> error line past its attributes', () => {
    expect(pageError(500, '<h2 class="err" style="color:red">Database is down</h2>')).toBe('HTTP 500: Database is down');
  });
});

describe('fetchTenantPage', () => {
  const ORIGIN = 'http://172.18.0.5:3000';

  it('never requests an off-origin redirect target', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/latest' } }));
    const res = await fetchTenantPage(ORIGIN, '/go', { timeoutMs: 1000, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res).toEqual({ status: 307, body: '' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((fetchImpl.mock.calls[0] as unknown as [URL, RequestInit])[1].redirect).toBe('manual');
  });

  it('follows a same-origin redirect to the page it lands on', async () => {
    const fetchImpl = vi.fn(async (url: URL) =>
      url.pathname === '/' ? new Response(null, { status: 308, headers: { location: '/en' } }) : new Response('<p>en</p>', { status: 200 }),
    );
    const res = await fetchTenantPage(ORIGIN, '/', { timeoutMs: 1000, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res).toEqual({ status: 200, body: '<p>en</p>' });
    expect(String((fetchImpl.mock.calls[1] as unknown as [URL])[0])).toBe(`${ORIGIN}/en`);
  });

  it('gives up on a redirect loop as the 3xx it is', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: '/loop' } }));
    const res = await fetchTenantPage(ORIGIN, '/loop', { timeoutMs: 1000, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.status).toBe(302);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('refuses a path that resolves outside the preview, before any request', async () => {
    const fetchImpl = vi.fn();
    await expect(
      fetchTenantPage(ORIGIN, '//evil.example/x', { timeoutMs: 1000, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('cuts a body that never ends', async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent++;
        controller.enqueue(new Uint8Array(64 * 1024).fill(97));
      },
    });
    const fetchImpl = async (): Promise<Response> => new Response(endless, { status: 200 });
    const res = await fetchTenantPage(ORIGIN, '/', { timeoutMs: 5000, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.body.length).toBe(MAX_PAGE_BODY_BYTES);
    expect(sent).toBeLessThan(20);
  });
});

describe('sweepPages', () => {
  it('asks a 5xx route once more and drops the finding when it then renders', async () => {
    const calls: string[] = [];
    const sweep = await sweepPages({
      routes: ['/'],
      plan: PLAN,
      probe: async (path) => {
        calls.push(path);
        return calls.length === 1 ? { status: 500, body: "Error: Cannot read properties of null (reading 'useContext')" } : ok();
      },
    });
    expect(sweep.findings).toEqual([]);
    expect(sweep.recovered).toEqual(['/']);
    expect(calls).toEqual(['/', '/']);
  });

  it('reports a route that answers 5xx twice, with its status and error line', async () => {
    const probe = vi.fn(async () => ({ status: 500, body: 'Error: relation "posts" does not exist\n at query' }));
    const sweep = await sweepPages({ routes: ['/posts'], plan: PLAN, probe });
    expect(sweep.findings).toEqual([
      { route: '/posts', status: 500, error: 'HTTP 500: relation "posts" does not exist', linkedFrom: undefined },
    ]);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('follows links one level to reach a dynamic route, and no further', async () => {
    const pages: Record<string, string> = {
      '/': '<a href="/blog/hello">post</a>',
      '/blog/hello': '<a href="/blog/second">next post</a>',
    };
    const requested: string[] = [];
    const sweep = await sweepPages({
      routes: ['/'],
      dynamic: ['/blog/[slug]', '/shop/[id]'],
      plan: PLAN,
      probe: async (path) => {
        requested.push(path);
        return path === '/blog/hello' ? { status: 404, body: '' } : ok(pages[path]);
      },
    });
    expect(requested).toEqual(['/', '/blog/hello']);
    expect(sweep.findings).toEqual([
      { route: '/blog/hello', status: 404, error: 'HTTP 404: this route does not exist', linkedFrom: '/' },
    ]);
    // /shop/[id] was never linked, so nothing could be asked for: said, not hidden.
    expect(sweep.skippedDynamic).toEqual(['/shop/[id]']);
  });

  it('requests every link of a lone root page, with the planned requests in flight', async () => {
    // One declared page and three workers: the two idle workers used to walk the
    // cursor past the end and quit, so the first two links were never requested.
    const home = ['/blog/a', '/about', '/c', '/d'].map((h) => `<a href="${h}">x</a>`).join('');
    let inFlight = 0;
    let peak = 0;
    const sweep = await sweepPages({
      routes: ['/'],
      dynamic: ['/blog/[slug]'],
      plan: { ...PLAN, concurrency: 3 },
      probe: async (path) => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return ok(path === '/' ? home : undefined);
      },
    });
    expect([...sweep.requested].sort()).toEqual(['/', '/about', '/blog/a', '/c', '/d']);
    expect(sweep.skippedDynamic).toEqual([]);
    expect(sweep.budgetExhausted).toBe(false);
    expect(peak).toBe(3);
  });

  it('does not retry a 5xx when the retry would run past the budget, and hands each finding out as it is found', async () => {
    let t = 0;
    const seen: string[] = [];
    const probe = vi.fn(async () => {
      t += 80;
      return { status: 500, body: 'Error: boom' };
    });
    const sweep = await sweepPages({
      routes: ['/'],
      plan: { ...PLAN, budgetMs: 100, retry5xxMs: 50 },
      now: () => t,
      probe,
      onFinding: (f) => seen.push(f.route),
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(sweep.findings.map((f) => f.route)).toEqual(['/']);
    expect(seen).toEqual(['/']);
  });

  it('never requests more than maxRoutes pages', async () => {
    const links = Array.from({ length: 30 }, (_, i) => `<a href="/p${i}">x</a>`).join('');
    const probe = vi.fn(async () => ok(links));
    const sweep = await sweepPages({ routes: ['/', '/a'], plan: { ...PLAN, maxRoutes: 5 }, probe });
    expect(sweep.requested).toHaveLength(5);
    expect(probe).toHaveBeenCalledTimes(5);
  });

  it('stops at its time budget and says so', async () => {
    let t = 0;
    const sweep = await sweepPages({
      routes: ['/', '/a', '/b'],
      plan: { ...PLAN, budgetMs: 100 },
      now: () => t,
      probe: async () => {
        t += 80;
        return ok();
      },
    });
    expect(sweep.requested).toEqual(['/', '/a']);
    expect(sweep.budgetExhausted).toBe(true);
  });

  it('retries a route that missed its timeout while the server was answering others', async () => {
    let cold = true;
    const sweep = await sweepPages({
      routes: ['/', '/slow'],
      plan: PLAN,
      probe: async (path) => {
        if (path === '/slow' && cold) {
          cold = false;
          throw new Error('timeout');
        }
        return ok();
      },
    });
    expect(sweep.unanswered).toEqual([]);
    expect(sweep.findings).toEqual([]);
  });
});

describe('sweepWorkspacePages — the three outcomes', () => {
  const exec = async (): Promise<string> => 'app/page.tsx\napp/about/page.tsx\n';

  it('is skipped, never passed, when the preview does not answer', async () => {
    const res = await sweepWorkspacePages(ctx({ exec, probe: async () => Promise.reject(new Error('ECONNREFUSED')) }), { plan: PLAN });
    expect(res.status).toBe('skipped');
    expect(res.skippedKind).toBe('error');
    expect(res.findings).toEqual([]);
  });

  it('is skipped when there is no preview to ask, or no page to ask for', async () => {
    expect((await sweepWorkspacePages(ctx({ exec }))).status).toBe('skipped');
    const none = await sweepWorkspacePages(ctx({ exec: async () => '', probe: async () => ok() }), { plan: PLAN });
    expect(none.status).toBe('skipped');
    expect(none.skippedKind).toBe('not-applicable');
  });

  it('fails with the route as the finding location', async () => {
    const res = await sweepWorkspacePages(
      ctx({ exec, probe: async (path) => (path === '/about' ? { status: 500, body: 'Error: boom' } : ok()) }),
      { plan: PLAN },
    );
    expect(res.status).toBe('failed');
    expect(res.findings).toEqual([
      { gate: 'route', file: '/about', message: '/about → HTTP 500: boom', raw: '/about → HTTP 500: boom' },
    ]);
  });

  it('passes when every page renders', async () => {
    const res = await sweepWorkspacePages(ctx({ exec, probe: async () => ok() }), { plan: PLAN });
    expect(res.status).toBe('passed');
    expect(res.sweep?.requested).toEqual(['/', '/about']);
  });

  it('applies to a Next.js workspace and to nothing else', () => {
    expect(pageSweepGate.applies(NEXT_RECIPE)).toBe(true);
    expect(pageSweepGate.applies(VITE_RECIPE)).toBe(false);
  });
});
