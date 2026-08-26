// Regression tests for the wave-2 ReDoS findings.
//
// These gates scan MODEL-AUTHORED source on the host's single Node event loop
// (pipeline.service.ts cat's up to 400 generated files with no per-file byte
// cap). A superlinear pattern here does not just slow one generation down — it
// pins a PM2 worker, so every tenant routed to it stalls and any SSE stream on
// it stops heartbeating.
//
// Each test below asserts BOTH halves of the fix:
//   1. behaviour is unchanged on realistic input (the gate still catches what it
//      caught, and still ignores what it ignored), and
//   2. the pathological input completes in well under a second.
//
// The time bounds are deliberately loose (1s against measured pre-fix times of
// 6-25s) so these do not turn into flaky CI failures on a loaded machine, while
// still failing hard if quadratic/exponential behaviour is ever reintroduced.

import { describe, it, expect } from 'vitest';
import { checkComposeEnforcement, checkOfflineAssets } from './motion-gates.js';
import { splitDrizzleDdl } from './schema-apply.js';

// The gates return a MotionGateResult ({ ok, findings, scanned }); these helpers
// keep the assertions below about the findings themselves.
const compose = (content: string, path = 'app/page.tsx'): unknown[] =>
  checkComposeEnforcement([{ path, content }]).findings;
const offline = (content: string, path = 'app/page.tsx'): unknown[] =>
  checkOfflineAssets([{ path, content }]).findings;

const BUDGET_MS = 1000;

function timed(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

// ---------------------------------------------------------------------------
// Finding 1 — MODULE_SPECIFIER_SOURCE: `\s*\(?\s*` was O(n^2)
// ---------------------------------------------------------------------------

describe('module specifier scanning (ReDoS finding 1)', () => {
  it('still resolves ordinary import/require forms', () => {
    // Behaviour guard: gsap is a blocked bare specifier under the compose gate,
    // so each of these must still produce a finding — proving the narrowed
    // separator did not stop matching real code.
    for (const line of [
      `import gsap from 'gsap';`,
      `const gsap = require('gsap');`,
      `const gsap = require ( 'gsap' );`,
      `export { x } from "gsap";`,
      `const m = import('gsap');`,
    ]) {
      const findings = compose(line);
      expect(findings.length, `expected a finding for: ${line}`).toBeGreaterThan(0);
    }
  });

  it('does not match `from`/`require` embedded in a longer identifier', () => {
    const findings = compose(`const a = informationFrom('gsap'); const b = myrequire('gsap');`);
    expect(findings).toHaveLength(0);
  });

  it('handles a huge whitespace run in linear time', () => {
    // Pre-fix: ~25s for the regex alone at this size. The `require` token is
    // required — the blowup only triggers after one of the leading alternatives.
    const content = `const x = require${' '.repeat(64_000)}`;
    const ms = timed(() => {
      compose(content);
    });
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('handles a huge tab run in linear time', () => {
    const content = `const x = require${'\t'.repeat(64_000)}`;
    const ms = timed(() => {
      compose(content);
    });
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

// ---------------------------------------------------------------------------
// Finding 2 — stripBlockComments: the `/\/\*[\s\S]*?\*\//g` strip was O(n^2)
// ---------------------------------------------------------------------------

describe('block-comment stripping (ReDoS finding 2)', () => {
  it('still strips a terminated inline block comment', () => {
    // The remote URL is inside a comment, so the offline gate must NOT flag it.
    const content = `const a = 1; /* https://cdn.example.com/x.png */ const b = 2;`;
    expect(offline(content)).toHaveLength(0);
  });

  it('still sees code after a terminated block comment', () => {
    const content = `const a = 1; /* note */ const img = "https://cdn.example.com/x.png";`;
    expect(offline(content).length).toBeGreaterThan(0);
  });

  it('leaves an UNTERMINATED block comment in place, exactly as the regex did', () => {
    // Equivalence guard, and a deliberately counter-intuitive one.
    // `/\/\*[\s\S]*?\*\//` requires a closing `*/`, so an unterminated open
    // stripped NOTHING and the URL after it stayed visible to the gate. The
    // replacement scanner reproduces that (`close === -1` → stop, emit the rest
    // verbatim) rather than "helpfully" swallowing to end of line — which would
    // have been a silent behaviour change that hides findings.
    const content = `const a = 1; /* https://cdn.example.com/x.png`;
    expect(offline(content).length).toBeGreaterThan(0);
  });

  it('does NOT truncate long lines — a URL past column 4096 is still flagged', () => {
    // This is the case that ruled out the "just cap the line length" fix. A
    // single-line JSON content/asset manifest is entirely ordinary model output,
    // and blinding the gate past a fixed column is a silently missed finding.
    const content = `{"pad":"${'b'.repeat(8000)}","img":"https://cdn.example.com/x.png"}`;
    expect(offline(content, 'content/site.json').length).toBeGreaterThan(0);
  });

  it('handles many unterminated block-comment opens in linear time', () => {
    // Pre-fix: ~6.5s at 192KB. Note `'/*a'` not `'/*'` — `/*/*/*` contains `*/`
    // at every odd offset and terminates, so it is NOT the pathological shape.
    const content = `const x = 1; ${'/*a'.repeat(64_000)}`;
    const ms = timed(() => {
      offline(content);
    });
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

// ---------------------------------------------------------------------------
// Finding 3 — URL site classification was O(n*k) via slice-from-zero
// ---------------------------------------------------------------------------

describe('URL site classification (ReDoS finding 3)', () => {
  it('still flags a bare build-time remote asset', () => {
    const content = `const u = "https://cdn.example.com/x.png";`;
    expect(offline(content).length).toBeGreaterThan(0);
  });

  it('still exempts an href navigation', () => {
    const content = `<a href="https://cdn.example.com/docs">docs</a>`;
    expect(offline(content)).toHaveLength(0);
  });

  it('classifies by position: a srcset LATER on the line does not excuse an earlier URL', () => {
    // The naive "hoist the srcset test to the whole line" optimisation broke
    // exactly this, turning a build-time URL into `markup` — a false negative.
    const content =
      `const bad = "https://cdn.example.com/payload.png"; <img srcSet="https://images.unsplash.com/a.jpg 1x" />`;
    expect(offline(content).length).toBeGreaterThan(0);
  });

  it('handles thousands of URLs on one line in linear time', () => {
    // Pre-fix: ~9.6s for 16k URLs. This is the most likely to occur by accident
    // of the three — models emit single-line JSON constantly.
    const content = `{"a":[${Array.from({ length: 12_000 }, (_, i) => `"https://cdn.example.com/${i}.png"`).join(',')}]}`;
    const ms = timed(() => {
      offline(content, 'content/site.json');
    });
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

// ---------------------------------------------------------------------------
// Finding 4 — splitDrizzleDdl comment filter was EXPONENTIAL
// ---------------------------------------------------------------------------

describe('splitDrizzleDdl comment filter (ReDoS finding 4)', () => {
  it.each([
    ['single comment line', '-- a', []],
    ['two comment lines', '-- a\n-- b', []],
    ['trailing newline', '-- a\n-- b\n', []],
    ['bare dashes', '--', []],
    ['banner rule only', '----------', []],
    ['comment then statement', '-- a\nCREATE TABLE x', ['-- a\nCREATE TABLE x']],
    ['statement only', 'CREATE TABLE x', ['CREATE TABLE x']],
    // Pre-existing behaviour, preserved deliberately: a blank line between two
    // comments makes the chunk survive the filter. Both old and new reject the
    // "all comments" match here, so the chunk is kept.
    ['blank line between comments', '-- a\n\n-- b', ['-- a\n\n-- b']],
  ])('%s', (_label, input, expected) => {
    expect(splitDrizzleDdl(input)).toEqual(expected);
  });

  it('drops comment-only chunks but keeps statements across a breakpoint', () => {
    const sql = `-- header\n--> statement-breakpoint\nCREATE TABLE "u" ();`;
    expect(splitDrizzleDdl(sql)).toEqual(['CREATE TABLE "u" ();']);
  });

  it('handles a long banner rule followed by a statement in linear time', () => {
    // Pre-fix this was exponential (~1.4x per added dash): 44 dashes took 24s
    // and 48 did not finish in 90s. A banner rule above a CREATE is ordinary SQL.
    const sql = `${'-'.repeat(200)}\nCREATE TABLE "u" ();`;
    let out: string[] = [];
    const ms = timed(() => {
      out = splitDrizzleDdl(sql);
    });
    expect(ms).toBeLessThan(BUDGET_MS);
    // Behaviour: it contains a real statement, so it must be kept.
    expect(out).toHaveLength(1);
  });

  it('handles a very long pure banner rule in linear time', () => {
    const sql = '-'.repeat(100_000);
    let out: string[] = [];
    const ms = timed(() => {
      out = splitDrizzleDdl(sql);
    });
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(out).toEqual([]); // comment-only, correctly dropped
  });
});
