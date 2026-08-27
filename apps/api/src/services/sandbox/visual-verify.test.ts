// Mirrors clean-build-gate.test.ts's framing: most of these tests exist to
// guard against two failure modes pulling in opposite directions — reporting
// a broken page as clean, and reporting a genuinely working page as broken
// (which burns a repair attempt and the user's credits on nothing). A large
// share of the coverage below is specifically about the FIRST one, because
// that is the one this module exists to prevent (see the file header).

import { describe, it, expect } from 'vitest';
import {
  buildProbeCommand,
  parseProbeReport,
  evaluateVisualVerify,
  renderVisionPrompt,
  parseVisionVerdict,
  renderVisualRepairPrompt,
  visualVerifyRequired,
  PAGE_PROBE_SCRIPT_PATH,
  DEFAULT_SCROLL_FRACTIONS,
  DEFAULT_SHOTS_DIR,
  PROBE_OUTER_TIMEOUT_S,
  MAX_VISUAL_FINDINGS,
  type ProbeReport,
  type VisualVerifyResult,
  type VisionVerdict,
} from './visual-verify.js';

/** A fully-populated, entirely clean probe report — the baseline every test
 * below mutates from, so each test only states what it changes. */
function okReport(overrides: Partial<ProbeReport> = {}): ProbeReport {
  return {
    ok: true,
    error: null,
    parseError: null,
    url: 'http://127.0.0.1:3000/',
    durationMs: 1234,
    navigation: { finalUrl: 'http://127.0.0.1:3000/', status: 200, timedOut: false },
    console: { entries: [], truncated: false, count: 0 },
    network: { requests: [], truncated: false, count: 0, sameOriginFailures: 0, thirdPartyFailures: 0 },
    webgl: { contextCreated: false, contextTypes: [], contextLost: false, contextRestored: false },
    canvases: [],
    layout: {
      scrollHeight: 2000,
      viewportWidth: 1280,
      viewportHeight: 800,
      hasVisibleText: true,
      visibleTextChars: 500,
      horizontalOverflowElements: 0,
    },
    screenshots: [{ fraction: 0, path: '/tmp/shots/shot-0-0.png', width: 1280, height: 800 }],
    ...overrides,
  };
}

describe('buildProbeCommand', () => {
  it('uses the defaults when nothing is overridden', () => {
    const cmd = buildProbeCommand({ url: 'http://127.0.0.1:3000/' });
    expect(cmd).toContain(`node ${PAGE_PROBE_SCRIPT_PATH}`);
    expect(cmd).toContain(JSON.stringify('http://127.0.0.1:3000/'));
    expect(cmd).toContain(JSON.stringify(DEFAULT_SCROLL_FRACTIONS.join(',')));
    expect(cmd).toContain(JSON.stringify(DEFAULT_SHOTS_DIR));
    expect(cmd).toContain(`timeout ${PROBE_OUTER_TIMEOUT_S}s`);
  });

  it('honours custom scroll fractions and out dir', () => {
    const cmd = buildProbeCommand({ url: 'http://x/', scrollFractions: [0, 1], outDir: '/tmp/custom' });
    expect(cmd).toContain(JSON.stringify('0,1'));
    expect(cmd).toContain(JSON.stringify('/tmp/custom'));
  });

  it('falls back to the default scroll fractions on an empty array', () => {
    const cmd = buildProbeCommand({ url: 'http://x/', scrollFractions: [] });
    expect(cmd).toContain(JSON.stringify(DEFAULT_SCROLL_FRACTIONS.join(',')));
  });

  it('redirects stderr so combined-output exec plumbing never mixes noise into the JSON line', () => {
    expect(buildProbeCommand({ url: 'http://x/' })).toMatch(/2>\/dev\/null$/);
  });

  it('shell-quotes the url so it survives as a single argv token', () => {
    const cmd = buildProbeCommand({ url: 'http://x/?a=1&b=2' });
    expect(cmd).toContain(JSON.stringify('http://x/?a=1&b=2'));
  });
});

describe('parseProbeReport', () => {
  it('parses a fully-formed report', () => {
    const report = okReport({ error: null });
    const parsed = parseProbeReport(JSON.stringify(report));
    expect(parsed.parseError).toBeNull();
    expect(parsed.ok).toBe(true);
    expect(parsed.layout.hasVisibleText).toBe(true);
    expect(parsed.screenshots).toHaveLength(1);
  });

  it('degrades empty output to a parse error, never throws', () => {
    const parsed = parseProbeReport('');
    expect(parsed.parseError).toBe('probe produced no output');
    expect(parsed.ok).toBe(false);
  });

  it('degrades non-JSON garbage to a parse error, never throws', () => {
    expect(() => parseProbeReport('not json at all {{{')).not.toThrow();
    const parsed = parseProbeReport('not json at all {{{');
    expect(parsed.parseError).not.toBeNull();
  });

  it('degrades a JSON array (not an object) to a parse error', () => {
    const parsed = parseProbeReport('[1,2,3]');
    expect(parsed.parseError).not.toBeNull();
  });

  it('finds the JSON line even with noise BEFORE it', () => {
    const report = okReport();
    const raw = ['[chromium] some startup chatter', 'another stray line', JSON.stringify(report)].join('\n');
    const parsed = parseProbeReport(raw);
    expect(parsed.parseError).toBeNull();
    expect(parsed.ok).toBe(true);
  });

  it('finds the JSON line even with noise AFTER it (e.g. a shell timeout message)', () => {
    const report = okReport();
    const raw = [JSON.stringify(report), 'Terminated'].join('\n');
    const parsed = parseProbeReport(raw);
    expect(parsed.parseError).toBeNull();
    expect(parsed.ok).toBe(true);
  });

  it('never throws on wrong-typed fields — everything degrades to a safe default', () => {
    const raw = JSON.stringify({
      ok: 'yes', // should be boolean
      error: 42, // should be string|null
      durationMs: 'fast', // should be number
      navigation: 'nope', // should be object
      console: { entries: 'not-an-array', truncated: 'nope', count: 'zero' },
      network: { requests: [{ method: 123, url: null, status: 'ok', sameOrigin: 'yes', failed: 'no' }] },
      webgl: { contextCreated: 'yes', contextTypes: 'not-an-array' },
      canvases: [{ index: 'zero', width: null, variance: 'huge', uniform: 'maybe', sampled: 1 }],
      layout: { hasVisibleText: 'yes' },
      screenshots: 'nope',
    });
    let parsed: ProbeReport | undefined;
    expect(() => {
      parsed = parseProbeReport(raw);
    }).not.toThrow();
    expect(parsed?.ok).toBe(false); // fallback default
    expect(parsed?.error).toBeNull(); // wrong type -> null, not a throw
    expect(parsed?.durationMs).toBe(0);
    expect(parsed?.navigation).toEqual({ finalUrl: null, status: null, timedOut: false });
    expect(parsed?.console.entries).toEqual([]);
    expect(parsed?.network.requests[0]).toEqual({
      method: 'GET', // 123 was not a string -> fallback
      url: '', // null was not a string -> fallback
      status: null,
      sameOrigin: false,
      failed: false,
      failureReason: null,
    });
    expect(parsed?.webgl.contextCreated).toBe(false);
    expect(parsed?.webgl.contextTypes).toEqual([]);
    expect(parsed?.canvases[0]).toEqual({ index: 0, width: 0, height: 0, variance: null, uniform: null, sampled: false });
    expect(parsed?.layout.hasVisibleText).toBeNull();
    expect(parsed?.screenshots).toEqual([]);
  });

  it('caps console entries at the probe-side cap regardless of a lying truncated:false', () => {
    const entries = Array.from({ length: 200 }, (_, i) => ({ type: 'error', text: `err ${i}` }));
    const raw = JSON.stringify(okReport({ console: { entries, truncated: false, count: entries.length } }));
    const parsed = parseProbeReport(raw);
    expect(parsed.console.entries.length).toBeLessThanOrEqual(50);
  });

  it('caps network entries at the probe-side cap', () => {
    const requests = Array.from({ length: 500 }, (_, i) => ({
      method: 'GET',
      url: `http://x/${i}`,
      status: 200,
      sameOrigin: true,
      failed: false,
      failureReason: null,
    }));
    const raw = JSON.stringify(
      okReport({ network: { requests, truncated: false, count: requests.length, sameOriginFailures: 0, thirdPartyFailures: 0 } }),
    );
    const parsed = parseProbeReport(raw);
    expect(parsed.network.requests.length).toBeLessThanOrEqual(200);
  });

  it('defaults missing top-level sections entirely rather than throwing', () => {
    const parsed = parseProbeReport(JSON.stringify({ ok: true }));
    expect(parsed.ok).toBe(true);
    expect(parsed.parseError).toBeNull();
    expect(parsed.console).toEqual({ entries: [], truncated: false, count: 0 });
    expect(parsed.canvases).toEqual([]);
  });
});

describe('evaluateVisualVerify — unverified must never read as a pass', () => {
  it('a parse error is unverified AND not clean', () => {
    const report = parseProbeReport('garbage');
    const result = evaluateVisualVerify(report);
    expect(result.verified).toBe(false);
    expect(result.clean).toBe(false);
    expect(result.unverifiedReason).not.toBeNull();
    expect(result.findings).toEqual([]);
  });

  it('ok:false with a reason is unverified AND not clean, and the reason is preserved', () => {
    const result = evaluateVisualVerify(okReport({ ok: false, error: 'chromium devtools endpoint did not come up in time' }));
    expect(result.verified).toBe(false);
    expect(result.clean).toBe(false);
    expect(result.unverifiedReason).toBe('chromium devtools endpoint did not come up in time');
  });

  it('ok:false with NO reason still reports unverified, never falls back to a pass', () => {
    // THE regression this structure exists to prevent: an infra failure with
    // nothing else to say about it must not default to "clean". This is the
    // visual-verify equivalent of clean-build-gate.test.ts's "flags a dead
    // dev server instead of reporting the build clean".
    const result = evaluateVisualVerify(okReport({ ok: false, error: null }));
    expect(result.verified).toBe(false);
    expect(result.clean).toBe(false);
    expect(result.unverifiedReason).not.toBeNull();
  });

  it('it is structurally impossible for clean to be true while verified is false', () => {
    const unverifiedCases: VisualVerifyResult[] = [
      evaluateVisualVerify(parseProbeReport('')),
      evaluateVisualVerify(parseProbeReport('not json')),
      evaluateVisualVerify(okReport({ ok: false, error: 'boom' })),
      evaluateVisualVerify(okReport({ ok: false, error: null })),
    ];
    for (const r of unverifiedCases) {
      expect(r.verified).toBe(false);
      expect(r.clean).toBe(false);
    }
  });
});

describe('evaluateVisualVerify — a genuinely clean page', () => {
  it('passes a page with no findings', () => {
    const result = evaluateVisualVerify(okReport());
    expect(result.verified).toBe(true);
    expect(result.clean).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.unverifiedReason).toBeNull();
  });
});

describe('evaluateVisualVerify — console', () => {
  it('flags an uncaught exception', () => {
    const result = evaluateVisualVerify(
      okReport({ console: { entries: [{ type: 'exception', text: 'TypeError: x is undefined' }], truncated: false, count: 1 } }),
    );
    expect(result.clean).toBe(false);
    expect(result.findings[0]).toEqual({ stage: 'console', message: 'Uncaught exception: TypeError: x is undefined' });
  });

  it('flags a console.error', () => {
    const result = evaluateVisualVerify(
      okReport({ console: { entries: [{ type: 'error', text: 'failed to fetch' }], truncated: false, count: 1 } }),
    );
    expect(result.clean).toBe(false);
    expect(result.findings[0]?.message).toContain('console.error: failed to fetch');
  });

  it('does NOT flag a console.warn — too many legitimate warnings to treat every one as a defect', () => {
    const result = evaluateVisualVerify(
      okReport({ console: { entries: [{ type: 'warning', text: 'deprecated API' }], truncated: false, count: 1 } }),
    );
    expect(result.clean).toBe(true);
    expect(result.findings).toEqual([]);
  });
});

describe('evaluateVisualVerify — network', () => {
  it('flags a same-origin request failure as a finding', () => {
    const result = evaluateVisualVerify(
      okReport({
        network: {
          requests: [{ method: 'GET', url: 'http://127.0.0.1:3000/api/data', status: 404, sameOrigin: true, failed: true, failureReason: 'HTTP 404' }],
          truncated: false,
          count: 1,
          sameOriginFailures: 1,
          thirdPartyFailures: 0,
        },
      }),
    );
    expect(result.clean).toBe(false);
    expect(result.findings[0]).toEqual({ stage: 'network', message: 'GET http://127.0.0.1:3000/api/data → HTTP 404' });
    expect(result.thirdPartyNetworkIssues).toBe(0);
  });

  it('counts a third-party failure but does NOT turn it into a finding', () => {
    const result = evaluateVisualVerify(
      okReport({
        network: {
          requests: [{ method: 'GET', url: 'https://ads.example.com/px.gif', status: null, sameOrigin: false, failed: true, failureReason: 'blocked' }],
          truncated: false,
          count: 1,
          sameOriginFailures: 0,
          thirdPartyFailures: 1,
        },
      }),
    );
    expect(result.clean).toBe(true); // nothing the app's own code can fix
    expect(result.findings).toEqual([]);
    expect(result.thirdPartyNetworkIssues).toBe(1);
  });

  it('a successful request is never a finding', () => {
    const result = evaluateVisualVerify(
      okReport({
        network: {
          requests: [{ method: 'GET', url: 'http://x/api', status: 200, sameOrigin: true, failed: false, failureReason: null }],
          truncated: false,
          count: 1,
          sameOriginFailures: 0,
          thirdPartyFailures: 0,
        },
      }),
    );
    expect(result.clean).toBe(true);
  });
});

describe('evaluateVisualVerify — webgl', () => {
  it('flags a lost WebGL context', () => {
    const result = evaluateVisualVerify(
      okReport({ webgl: { contextCreated: true, contextTypes: ['webgl2'], contextLost: true, contextRestored: false } }),
    );
    expect(result.clean).toBe(false);
    expect(result.findings.some((f) => f.stage === 'webgl')).toBe(true);
  });

  it('a page that never uses WebGL at all is not flagged for it', () => {
    const result = evaluateVisualVerify(
      okReport({ webgl: { contextCreated: false, contextTypes: [], contextLost: false, contextRestored: false } }),
    );
    expect(result.clean).toBe(true);
  });
});

describe('evaluateVisualVerify — canvas liveness (the black-void signal)', () => {
  it('flags a sampled, uniform canvas as likely blank', () => {
    const result = evaluateVisualVerify(
      okReport({ canvases: [{ index: 0, width: 800, height: 600, variance: 0.5, uniform: true, sampled: true }] }),
    );
    expect(result.clean).toBe(false);
    expect(result.findings[0]?.stage).toBe('canvas');
    expect(result.findings[0]?.message).toContain('Canvas #0');
    expect(result.findings[0]?.message).toContain('800x600');
  });

  it('does not flag a canvas with real variance', () => {
    const result = evaluateVisualVerify(
      okReport({ canvases: [{ index: 0, width: 800, height: 600, variance: 1500, uniform: false, sampled: true }] }),
    );
    expect(result.clean).toBe(true);
  });

  it('does not flag a canvas that was never sampled, even if uniform happens to be set', () => {
    // Defensive: `sampled: false` must win regardless of what `uniform` says.
    const result = evaluateVisualVerify(
      okReport({ canvases: [{ index: 0, width: 800, height: 600, variance: null, uniform: true, sampled: false }] }),
    );
    expect(result.clean).toBe(true);
  });
});

describe('evaluateVisualVerify — layout / visible text', () => {
  it('flags a page with definitively no visible text', () => {
    const result = evaluateVisualVerify(okReport({ layout: { ...okReport().layout, hasVisibleText: false } }));
    expect(result.clean).toBe(false);
    expect(result.findings.some((f) => f.stage === 'layout')).toBe(true);
  });

  it('does NOT flag when visible-text is unknown (null) — unknown must never become a false finding', () => {
    const result = evaluateVisualVerify(okReport({ layout: { ...okReport().layout, hasVisibleText: null } }));
    expect(result.clean).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it('does not flag a page with visible text', () => {
    const result = evaluateVisualVerify(okReport({ layout: { ...okReport().layout, hasVisibleText: true } }));
    expect(result.clean).toBe(true);
  });
});

describe('evaluateVisualVerify — bookkeeping passthrough', () => {
  it('passes navigationTimedOut through unchanged', () => {
    const result = evaluateVisualVerify(okReport({ navigation: { finalUrl: 'http://x/', status: null, timedOut: true } }));
    expect(result.navigationTimedOut).toBe(true);
  });

  it('passes screenshots through unchanged', () => {
    const shots = [{ fraction: 0, path: '/a.png', width: 10, height: 10 }];
    const result = evaluateVisualVerify(okReport({ screenshots: shots }));
    expect(result.screenshots).toEqual(shots);
  });

  it('caps findings at MAX_VISUAL_FINDINGS', () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ type: 'error', text: `err ${i}` }));
    const result = evaluateVisualVerify(okReport({ console: { entries, truncated: false, count: entries.length } }));
    expect(result.findings.length).toBeLessThanOrEqual(MAX_VISUAL_FINDINGS);
  });
});

describe('renderVisionPrompt', () => {
  it('includes the url, screenshot count, and scroll fractions', () => {
    const prompt = renderVisionPrompt({ url: 'http://x/', screenshotCount: 3, scrollFractions: [0, 0.5, 1] });
    expect(prompt).toContain('http://x/');
    expect(prompt).toContain('3 screenshot');
    expect(prompt).toContain('0, 0.5, 1');
  });

  it('falls back to the default scroll fractions when omitted', () => {
    const prompt = renderVisionPrompt({ url: 'http://x/', screenshotCount: 1 });
    expect(prompt).toContain(DEFAULT_SCROLL_FRACTIONS.join(', '));
  });

  it('asks for a strict JSON verdict and nothing else', () => {
    const prompt = renderVisionPrompt({ url: 'http://x/', screenshotCount: 1 });
    expect(prompt).toContain('"looksDesigned"');
    expect(prompt).toMatch(/ONLY a JSON object/);
  });
});

describe('parseVisionVerdict', () => {
  it('parses a clean JSON verdict', () => {
    const res = parseVisionVerdict(
      JSON.stringify({ looksDesigned: true, confidence: 'high', issues: [], summary: 'Looks intentional.' }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.verdict.looksDesigned).toBe(true);
      expect(res.verdict.confidence).toBe('high');
    }
  });

  it('strips a markdown fence the model added despite being told not to', () => {
    const res = parseVisionVerdict('```json\n{"looksDesigned": false, "confidence": "low", "issues": ["blank hero"], "summary": "broken"}\n```');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.verdict.looksDesigned).toBe(false);
      expect(res.verdict.issues).toEqual(['blank hero']);
    }
  });

  it('extracts a JSON object even with prose wrapped around it', () => {
    const res = parseVisionVerdict('Sure, here is my answer:\n{"looksDesigned": true, "confidence": "medium", "issues": [], "summary": "ok"}\nHope that helps!');
    expect(res.ok).toBe(true);
  });

  it('reports failure — not a default pass — when looksDesigned is missing', () => {
    const res = parseVisionVerdict(JSON.stringify({ confidence: 'high', issues: [], summary: 'x' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/looksDesigned/);
  });

  it('reports failure on empty input, never throws', () => {
    expect(() => parseVisionVerdict('')).not.toThrow();
    const res = parseVisionVerdict('');
    expect(res.ok).toBe(false);
  });

  it('reports failure on non-JSON garbage, never throws', () => {
    expect(() => parseVisionVerdict('the model just chatted instead of answering')).not.toThrow();
    const res = parseVisionVerdict('the model just chatted instead of answering');
    expect(res.ok).toBe(false);
  });

  it('defaults an invalid confidence to "low" rather than failing the whole parse', () => {
    const res = parseVisionVerdict(JSON.stringify({ looksDesigned: true, confidence: 'extremely', issues: [], summary: 'x' }));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.verdict.confidence).toBe('low');
  });

  it('caps issues at 5', () => {
    const issues = Array.from({ length: 20 }, (_, i) => `issue ${i}`);
    const res = parseVisionVerdict(JSON.stringify({ looksDesigned: false, confidence: 'low', issues, summary: 'x' }));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.verdict.issues).toHaveLength(5);
  });
});

describe('renderVisualRepairPrompt', () => {
  const brokenResult: VisualVerifyResult = {
    clean: false,
    verified: true,
    unverifiedReason: null,
    findings: [{ stage: 'canvas', message: 'Canvas #0 (800x600) renders as a single flat colour.' }],
    thirdPartyNetworkIssues: 0,
    navigationTimedOut: false,
    screenshots: [],
  };

  it('forbids deleting the feature to make a finding go away', () => {
    const prompt = renderVisualRepairPrompt(brokenResult, 1, 2);
    expect(prompt).toMatch(/Never delete a feature/i);
    expect(prompt).toMatch(/Do not refactor, rename, restyle/i);
  });

  it('includes attempt bookkeeping', () => {
    const prompt = renderVisualRepairPrompt(brokenResult, 2, 3);
    expect(prompt).toContain('attempt 2 of 3');
  });

  it('gives 3D-specific guidance when a canvas finding is present', () => {
    const prompt = renderVisualRepairPrompt(brokenResult, 1, 2);
    expect(prompt).toMatch(/scene\/camera\/lights/);
  });

  it('includes the vision verdict when it disagrees with the render', () => {
    const verdict: VisionVerdict = { looksDesigned: false, confidence: 'high', issues: ['hero section is blank'], summary: 'Looks unfinished.' };
    const prompt = renderVisualRepairPrompt(brokenResult, 1, 2, verdict);
    expect(prompt).toContain('Looks unfinished.');
    expect(prompt).toContain('hero section is blank');
  });

  it('omits the vision section when the verdict says it looks designed', () => {
    const verdict: VisionVerdict = { looksDesigned: true, confidence: 'high', issues: [], summary: 'Looks great.' };
    const prompt = renderVisualRepairPrompt(brokenResult, 1, 2, verdict);
    expect(prompt).not.toContain('Looks great.');
  });

  it('notes a navigation timeout when present', () => {
    const timedOut: VisualVerifyResult = { ...brokenResult, navigationTimedOut: true };
    const prompt = renderVisualRepairPrompt(timedOut, 1, 2);
    expect(prompt).toMatch(/never finished loading/);
  });

  it('separates console, network, webgl, canvas, and layout findings into their own sections', () => {
    const mixed: VisualVerifyResult = {
      ...brokenResult,
      findings: [
        { stage: 'console', message: 'Uncaught exception: boom' },
        { stage: 'network', message: 'GET /api/x → HTTP 500' },
        { stage: 'webgl', message: 'context lost' },
        { stage: 'layout', message: 'no visible text' },
      ],
    };
    const prompt = renderVisualRepairPrompt(mixed, 1, 2);
    expect(prompt).toContain('Uncaught exception: boom');
    expect(prompt).toContain('GET /api/x → HTTP 500');
    expect(prompt).toContain('context lost');
    expect(prompt).toContain('no visible text');
  });
});

/**
 * THE FLAG THAT MEANT THIS FILE HAD NEVER RUN.
 *
 * Every test above proves the module maps a probe report to a verdict correctly.
 * None of them could prove the probe was ever INVOKED, and it was not: the gate
 * sat behind VESSEL_AGENT_VISUAL_VERIFY_ENABLED, which defaults to false, for the
 * whole life of the feature. The 3D tier now runs it unconditionally — that is
 * the one tier whose defining failure (a canvas rendering nothing) is invisible
 * to every other gate — and these four cases are what keeps that true.
 */
describe('visualVerifyRequired — 3D always, everything else behind the flag', () => {
  it('runs on a 3D build with the flag off', () => {
    expect(visualVerifyRequired({ motionLevel: '3d', flagEnabled: false })).toBe(true);
  });

  it('runs on a 3D build with the flag on', () => {
    expect(visualVerifyRequired({ motionLevel: '3d', flagEnabled: true })).toBe(true);
  });

  it('skips the cheaper tiers while the flag is off', () => {
    expect(visualVerifyRequired({ motionLevel: 'animated', flagEnabled: false })).toBe(false);
    expect(visualVerifyRequired({ motionLevel: 'standard', flagEnabled: false })).toBe(false);
    expect(visualVerifyRequired({ flagEnabled: false })).toBe(false);
  });

  it('the flag still turns it on everywhere', () => {
    expect(visualVerifyRequired({ motionLevel: 'animated', flagEnabled: true })).toBe(true);
    expect(visualVerifyRequired({ motionLevel: 'standard', flagEnabled: true })).toBe(true);
    expect(visualVerifyRequired({ flagEnabled: true })).toBe(true);
  });
});

/**
 * A PROBE THAT PHOTOGRAPHED NOTHING IS NOT A PASS.
 *
 * Measured on the first real run of this gate: three probes against a working
 * generated 3D page came back `ok: true` with `screenshots: []` and
 * `canvases: []`, because every `Page.captureScreenshot` had timed out against a
 * SwiftShader-composited WebGL canvas. Every one of them evaluated as
 * `clean: true, verified: true` — and a hero rendering a black void would have
 * evaluated identically, because the check that would have caught it is computed
 * from the images that were never taken.
 */
describe('evaluateVisualVerify — no screenshots means nothing was looked at', () => {
  it('is unverified, not clean, when the probe captured no screenshots', () => {
    const result = evaluateVisualVerify(okReport({ screenshots: [] }));
    expect(result.verified).toBe(false);
    expect(result.clean).toBe(false);
    expect(result.unverifiedReason).toMatch(/no screenshots/);
  });

  it('stays unverified even when every other signal is clean', () => {
    const result = evaluateVisualVerify(
      okReport({
        screenshots: [],
        canvases: [],
        console: { entries: [], truncated: false, count: 0 },
        layout: {
          scrollHeight: 4199,
          viewportWidth: 1280,
          viewportHeight: 800,
          hasVisibleText: true,
          visibleTextChars: 2480,
          horizontalOverflowElements: 0,
        },
      }),
    );
    expect(result.clean).toBe(false);
    expect(result.findings).toEqual([]);
  });

  it('still carries the navigation-timeout flag so a caller can say why', () => {
    const result = evaluateVisualVerify(
      okReport({ screenshots: [], navigation: { finalUrl: 'u', status: 200, timedOut: true } }),
    );
    expect(result.navigationTimedOut).toBe(true);
    expect(result.verified).toBe(false);
  });

  it('one screenshot is enough to be verified', () => {
    const result = evaluateVisualVerify(
      okReport({ screenshots: [{ fraction: 0, path: '/tmp/s.png', width: 1280, height: 800 }] }),
    );
    expect(result.verified).toBe(true);
    expect(result.clean).toBe(true);
  });
});
