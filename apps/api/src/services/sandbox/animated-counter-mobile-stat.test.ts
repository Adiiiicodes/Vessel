// Regression guard for the "count-up stat stuck at 0 on mobile" defect — seen
// twice in production app→web conversions (P2 run-006 and run-007): a home-page
// stat (e.g. "Days") rendered its correct value at 1440px and literally `0` at
// 390px, on the SAME crawl pass. Root cause: AnimatedCounter gated its count-up
// on `useInView` with `amount: 0.4` — 40% of the element visible — a threshold
// some layouts can never satisfy (a stat block reflowed into a narrower mobile
// column, a row inside a section taller than the viewport, a figure that comes
// to rest in the last strip of the page). `inView` then stays false forever and
// the effect's early return never lets the counter advance past `from`.
//
// The fix is at the SOURCE: `amount: 'some'` is an IntersectionObserver
// threshold of 0, which every element that ever appears satisfies.
//
// It is deliberately NOT the 1500ms `setTimeout` that shipped first. That timer
// started every counter regardless of visibility, which also started every
// counter BELOW THE FOLD 1.5s after load — so a stats band had finished counting
// before the user ever scrolled to it and the number just sat there. Same class
// of defect as Reveal's time-based backstop (see reveal-reduced-motion.test.ts):
// a timeout cannot tell "not scrolled to yet" from "will never be seen".
//
// These are STATIC content assertions over the real template files (baked into
// the sandbox image), not a live boot — same pattern as
// reveal-reduced-motion.test.ts / template-agents-rules.test.ts.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMPLATES_DIR = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'sandbox-base',
    'resources',
    'templates',
);

function readAnimatedCounter(template: string): string {
    return readFileSync(join(TEMPLATES_DIR, template, 'components', 'motion', 'AnimatedCounter.tsx'), 'utf-8');
}

/**
 * The file with every comment removed. The "no timer" assertions below have to
 * run against CODE: the source deliberately EXPLAINS the timer it replaced, so a
 * naive scan of the whole file matches its own documentation.
 */
function codeOf(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// Every web template ships AnimatedCounter. Conversions (app→web) stage
// web-blank or web-crud-db; web-dashboard and web-experience are
// composer-selected tiers. All four must carry the same behaviour, or a
// conversion (and any non-motion-tier build) can silently regress again.
const WEB_TEMPLATES = ['web-blank', 'web-crud-db', 'web-dashboard', 'web-experience'];

describe('AnimatedCounter mobile-stuck-at-0 fix — present in every web template', () => {
    it.each(WEB_TEMPLATES)('%s triggers on a threshold every layout can reach', (template) => {
        const src = readAnimatedCounter(template);
        expect(src, `${template} should define IN_VIEW_AMOUNT`).toMatch(
            /const IN_VIEW_AMOUNT = 'some' as const;/,
        );
        expect(src, `${template} should pass it to useInView`).toMatch(
            /const inView = useInView\(ref, \{ once, amount: IN_VIEW_AMOUNT \}\);/,
        );
        // The original defect, spelled out so it cannot creep back in as a
        // literal. Any positive threshold is unreachable for some layout.
        expect(src, `${template} must not use a positive inView threshold`).not.toMatch(/amount: 0\.\d/);
        // A negative bottom margin would reintroduce the same class of
        // unreachable trigger for an element resting near the page bottom.
        expect(src).not.toMatch(/margin:\s*'[^']*-\d/);
    });

    it.each(WEB_TEMPLATES)('%s uses a capability probe, not a timer, as its last resort', (template) => {
        const src = readAnimatedCounter(template);
        const code = codeOf(src);
        expect(code, `${template} must not arm a fallback timer`).not.toMatch(/setTimeout/);
        expect(code).not.toMatch(/IN_VIEW_FALLBACK_MS/);
        expect(src).toMatch(/typeof IntersectionObserver === 'undefined'/);
        expect(src).toMatch(/const \[unobservable, setUnobservable\] = React\.useState\(false\);/);
    });

    it.each(WEB_TEMPLATES)('%s never gates the count-up on inView alone', (template) => {
        const src = readAnimatedCounter(template);
        // The old, buggy guard `if (!inView) return;` must be gone — an
        // environment with no IntersectionObserver would stay stuck at `from`.
        expect(src).not.toMatch(/if \(!inView\) return;/);
        expect(src).toMatch(/if \(!inView && !unobservable\) return;/);
        // The animation effect's dependency array must include the probe, or the
        // fallback resolving after the effect's first run never re-triggers it.
        expect(src).toMatch(/\}, \[inView, unobservable, reduced, value, from, duration\]\);/);
    });
});
