// Phase 3 batch C: inspect_preview. The report in __fixtures__/probe-broken-page.json was recorded from the real probe
// (sandbox-base/page-probe.mjs --smoke --audit, run in a sandbox-base container with no network) against __fixtures__/broken-page.html.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { makeHarness } from '../__fixtures__/testkit.js';
import net from 'node:net';
import { createInspectPreviewTool, formatInspections, inspect, isOfflineStockImage, parseProbeOutput, previewReachable, routeUrl, runProbe, type ProbeRunner } from './index.js';

const fixturePath = (name: string): string => fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url));
const recorded = fs.readFileSync(fixturePath('probe-broken-page.json'), 'utf8').trim();

describe('parseProbeOutput', () => {
  it('takes the last JSON object line and ignores noise', () => {
    expect(parseProbeOutput(`warning\n{"ok":false}\nnot json {\n${recorded}\n`)?.ok).toBe(true);
    expect(parseProbeOutput('')).toBeNull();
    expect(parseProbeOutput('[1,2]\n{broken')).toBeNull();
  });
});

describe('inspect + format on the recorded broken page', () => {
  const text = formatInspections([inspect('/', parseProbeOutput(recorded))]);
  it('reports what is wrong, as text', () => {
    expect(text).toContain('/: ');
    expect(text).toMatch(/console error: boom from fixture/);
    expect(text).toMatch(/failed request GET http:\/\/127\.0\.0\.1:3000\/missing\.png \(HTTP 404\)/);
    expect(text).toMatch(/broken image: http:\/\/127\.0\.0\.1:3000\/missing\.png/);
    expect(text).toMatch(/horizontal overflow at 375px: the page is 525px wider.*div\.wide/);
    expect(text).not.toMatch(/horizontal overflow at 1280px/);
    expect(text).toMatch(/1 image\(s\) without an alt attribute/);
    expect(text).toMatch(/empty section\(s\): section\.empty/);
    expect(text).toMatch(/low-contrast text: 1 element.*1\.92:1/);
    expect(text).toContain('missing <title>');
    expect(text).toContain('missing <meta name="description">');
    expect(text).toMatch(/LCP 1532ms/);
  });
  it('does not report the offline stock photo as a problem, only as a note', () => {
    expect(text).not.toMatch(/failed request.*unsplash/);
    expect(text).not.toMatch(/broken image: https:\/\/images\.unsplash/);
    expect(text).toMatch(/1 stock-photo request\(s\).*expected/);
  });
  it('is capped', () => {
    const many = { ok: true, console: { entries: Array.from({ length: 200 }, (_, i) => ({ type: 'error', text: `e${i} ${'x'.repeat(400)}` })) }, audit: {} };
    expect(formatInspections([inspect('/', many)]).length).toBeLessThan(6100);
  });
});

describe('"could not inspect" is never a clean bill of health', () => {
  it('no output, or ok:false, is NOT INSPECTED with no problems listed', () => {
    for (const report of [null, { ok: false, error: 'chromium devtools endpoint did not come up in time' }]) {
      const result = inspect('/', report);
      expect(result.reached).toBe(false);
      expect(formatInspections([result])).toContain('/: NOT INSPECTED');
      expect(formatInspections([result])).not.toContain('no problems found');
    }
  });
  it('a reached page with nothing wrong says so, and an old image without --audit is flagged', () => {
    const clean = { ok: true, navigation: { status: 200 }, console: { entries: [] }, audit: { title: 't', description: 'd', viewportMeta: 'w', h1: 1, overflow: { desktop: { overflowPx: 0 }, mobile: { overflowPx: 0 } } } };
    expect(formatInspections([inspect('/', clean)])).toContain('no problems found by the automatic checks');
    expect(formatInspections([inspect('/', { ok: true, navigation: { status: 200 } })])).toContain('predates page-probe --audit');
  });
  it('a 500 page is reported; a bare "Failed to load resource" is hidden only when every failure was a stock photo', () => {
    expect(formatInspections([inspect('/x', { ok: true, navigation: { status: 500 }, audit: {} })])).toContain('HTTP 500 for the page itself');
    const stockOnly = {
      ok: true,
      navigation: { status: 200 },
      network: { requests: [{ url: 'https://images.pexels.com/a.jpg', failed: true }, { url: 'http://h/_next/image?url=https%3A%2F%2Fimages.unsplash.com%2Fx&w=640', failed: true }] },
      console: { entries: [{ type: 'error', text: 'Failed to load resource: net::ERR_X' }] },
      audit: {},
    };
    expect(formatInspections([inspect('/', stockOnly)])).not.toMatch(/console error/);
    const mixed = { ...stockOnly, network: { requests: [...stockOnly.network.requests, { url: 'http://h/api/x', failed: true, failureReason: 'HTTP 500' }] } };
    expect(formatInspections([inspect('/', mixed)])).toMatch(/console error: Failed to load resource/);
  });
});

describe('isOfflineStockImage / routeUrl', () => {
  it('matches stock hosts and the Next optimizer wrapping them, nothing else', () => {
    expect(isOfflineStockImage('https://images.unsplash.com/photo-1')).toBe(true);
    expect(isOfflineStockImage('https://images.pexels.com/photos/1/a.jpeg')).toBe(true);
    expect(isOfflineStockImage('http://127.0.0.1:3000/_next/image?url=https%3A%2F%2Fimages.pexels.com%2Fa.jpg&w=1')).toBe(true);
    expect(isOfflineStockImage('http://127.0.0.1:3000/_next/image?url=%2Flocal.png&w=1')).toBe(false);
    expect(isOfflineStockImage('https://evil-unsplash.com.example/x')).toBe(false);
    expect(isOfflineStockImage('http://127.0.0.1:3000/missing.png')).toBe(false);
  });
  it('only ever points the browser at the preview origin', () => {
    expect(routeUrl('http://127.0.0.1:3000', '/pricing?x=1')).toBe('http://127.0.0.1:3000/pricing?x=1');
    for (const bad of ['//evil.example', 'http://evil.example/', 'pricing', '/\\evil.example', '']) expect(routeUrl('http://127.0.0.1:3000', bad)).toBeNull();
  });
});

describe('runProbe (real spawn of a stand-in probe script)', () => {
  it('runs `node <probe> <url> --smoke --audit --out <tmp>` with the secrets scrubbed from its env', async () => {
    const out = await runProbe({ url: 'http://127.0.0.1:3000/a', env: { ...process.env, SOME_API_KEY: 'k', ASTRA_BROKER_TOKEN: 't' }, probePath: fixturePath('fake-probe.mjs'), signal: new AbortController().signal });
    const report = parseProbeOutput(out) as unknown as { argv: string[]; sawSecret: boolean };
    expect(report.argv.slice(0, 3)).toEqual(['http://127.0.0.1:3000/a', '--smoke', '--audit']);
    expect(report.sawSecret).toBe(false);
  });
  it('a missing probe file is a failed run the tool reports as not inspected', async () => {
    const tool = createInspectPreviewTool({ env: { ...process.env, PAGE_PROBE_PATH: '/nonexistent/page-probe.mjs' } });
    const result = await tool.run({}, makeHarness().ctx);
    expect(result.output).toContain('NOT INSPECTED');
  });
});

describe('the tool', () => {
  const recordedRun: ProbeRunner = async () => recorded;
  it('inspects each route in order, one at a time, and totals the problems', async () => {
    const seen: string[] = [];
    let active = 0;
    let maxActive = 0;
    const tool = createInspectPreviewTool({
      env: { ASTRA_PREVIEW_URL: 'http://127.0.0.1:4000' },
      run: async (input) => {
        seen.push(input.url);
        maxActive = Math.max(maxActive, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        return recorded;
      },
    });
    const result = await tool.run({ routes: ['/', '/pricing'] }, makeHarness().ctx);
    expect(seen).toEqual(['http://127.0.0.1:4000/', 'http://127.0.0.1:4000/pricing']);
    expect(maxActive).toBe(1);
    expect(result.output).toContain('/pricing: ');
    expect((result.metadata as { problems: number }).problems).toBeGreaterThan(8);
  });
  it('refuses more than 3 routes and anything that is not a path on the preview', async () => {
    const tool = createInspectPreviewTool({ env: {}, run: recordedRun });
    const { ctx } = makeHarness();
    await expect(tool.run({ routes: ['/a', '/b', '/c', '/d'] }, ctx)).rejects.toThrow(/at most 3/);
    await expect(tool.run({ routes: ['http://evil.example/'] }, ctx)).rejects.toThrow(/not a route/);
  });
});

describe('tools.failFast: nothing listens, so answer at once (doc 36, T2s47)', () => {
  it('previewReachable is true for a listening port and false for a closed one, in well under a second', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    expect(await previewReachable(`http://127.0.0.1:${port}`)).toBe(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const t0 = Date.now();
    expect(await previewReachable(`http://127.0.0.1:${port}`)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(await previewReachable('not a url')).toBe(true); // cannot judge: let the probe report
  });

  it('with no dev server it never starts the probe and says what is true, per route', async () => {
    let probes = 0;
    const tool = createInspectPreviewTool({ env: { ASTRA_PREVIEW_URL: 'http://127.0.0.1:4000' }, failFast: true, reachable: async () => false, run: async () => { probes++; return recorded; } });
    const result = await tool.run({ routes: ['/', '/pricing'] }, makeHarness().ctx);
    expect(probes).toBe(0);
    expect(result.output).toContain('/: NOT INSPECTED');
    expect(result.output).toContain('/pricing: NOT INSPECTED');
    expect(result.output).toContain('no dev server is listening on http://127.0.0.1:4000');
    expect(result.output).not.toContain('no problems found');
    expect(result.metadata).toMatchObject({ problems: 0, notInspected: 2, noPreview: true });
  });

  it('with a dev server up it runs the probe as before, and with the flag unset it never checks', async () => {
    let probes = 0;
    const run: ProbeRunner = async () => { probes++; return recorded; };
    const up = createInspectPreviewTool({ env: {}, failFast: true, reachable: async () => true, run });
    expect((await up.run({}, makeHarness().ctx)).output).toContain('console error: boom from fixture');
    expect(probes).toBe(1);
    const off = createInspectPreviewTool({ env: {}, reachable: async () => { throw new Error('must not be asked'); }, run });
    await off.run({}, makeHarness().ctx);
    expect(probes).toBe(2);
  });
});
