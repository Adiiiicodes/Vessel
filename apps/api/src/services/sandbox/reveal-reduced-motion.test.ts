// Regression guard for TWO opposite defects in Reveal/RevealGroup, both of which
// ship green (perfect server HTML, clean `tsc`, clean `next build`) and are only
// visible in a browser.
//
// 1. CONTENT INVISIBLE (app→web conversion run-004/run-005, P2 run-006 fix C3'):
//    under `prefers-reduced-motion: reduce` the Steps section rendered at
//    `opacity: 0` forever. `whileInView` only outranks `animate` once the
//    element's viewport condition is ACTIVE; before that Motion falls back to
//    `animate`, so leaving `animate` unset stranded the element on `initial`.
//    Fix: `useForceVisible` folds the reduced-motion case into `animate`.
//
// 2. NO MOTION AT ALL (this file's second describe block): the same backstop was
//    implemented as a 1500ms `setTimeout` that flipped EVERY reveal visible.
//    Because `animate` applies whenever `whileInView` is inactive — i.e. to
//    everything the user has not scrolled to yet — that completed every
//    off-screen reveal 1.5s after load. A visitor then scrolled through a site
//    whose content had already faded in off-screen and saw nothing move: the
//    entire scroll-reveal layer silently deleted from every generated site.
//
// A timer cannot distinguish "not scrolled to YET" from "never will be", so the
// backstop must be a CAPABILITY probe (is there an IntersectionObserver at all),
// and the stranding it guards against is prevented at the source by the
// `amount: 'some'` / `margin: '0px'` defaults — a threshold of 0 that any
// element intersecting the viewport by one pixel satisfies.
//
// These are STATIC content assertions over the real template files (baked into
// the sandbox image), not a live boot — same pattern as template-egress-proxy.test.ts.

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

function readReveal(template: string): string {
    return readFileSync(join(TEMPLATES_DIR, template, 'components', 'motion', 'Reveal.tsx'), 'utf-8');
}

/**
 * The file with every comment removed. The "no timer" assertions below have to
 * run against CODE: the source deliberately EXPLAINS the timer it replaced, so a
 * naive scan of the whole file matches its own documentation.
 */
function codeOf(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// Every web template that ships the Reveal/RevealGroup primitive. Conversions
// (app→web) stage web-blank or web-crud-db; web-dashboard and web-experience are
// composer-selected tiers. All four must carry the same behaviour, or a
// conversion (and any non-motion-tier build) can silently regress again.
const WEB_TEMPLATES = ['web-blank', 'web-crud-db', 'web-dashboard', 'web-experience'];

describe('Reveal reduced-motion fix — present in every web template', () => {
    it.each(WEB_TEMPLATES)('%s ships useForceVisible and threads it into animate', (template) => {
        const src = readReveal(template);
        // The backstop hook itself.
        expect(src, `${template} should define useForceVisible`).toMatch(/function useForceVisible\(/);
        // Reduced motion forces it true immediately.
        expect(src).toMatch(/return reduced \|\| unobservable;/);
        // Both Reveal and RevealGroup must call the hook and fold it into `animate`
        // — `whileInView` alone only outranks `initial` once the element actually
        // scrolls into view, which is exactly what stays permanently false under
        // reduced motion.
        const forceVisibleCalls = (src.match(/const forceVisible = useForceVisible\(reduced\);/g) ?? []).length;
        expect(forceVisibleCalls, `${template} should call useForceVisible in both Reveal and RevealGroup`).toBe(2);
        const animateBindings = (src.match(/animate: forceVisible \? \{ opacity: 1, x: 0, y: 0 \} : undefined,/g) ?? [])
            .length;
        expect(animateBindings, `${template} should bind animate in both Reveal and RevealGroup`).toBe(2);
        // The motion-props type must actually carry 'animate', or the JSX spread
        // silently drops it.
        expect(src).toMatch(
            /type RevealMotionProps = Pick<MotionElementProps, 'initial' \| 'animate' \| 'whileInView' \| 'viewport' \| 'transition'>;/,
        );
        // RevealGroup's useMemo must depend on forceVisible, or a reduced-motion
        // preference detected after the first render never recomputes the
        // choreography (stale closure over the pre-fix `false`).
        expect(src).toMatch(/delay,\s*forceVisible,\s*once,/);
    });

    it.each(WEB_TEMPLATES)('%s never collapses the motion props to an empty object under reduced motion', (template) => {
        const src = readReveal(template);
        // Regression: an earlier shape collapsed motionProps to `{}` when
        // reduced, which strands the element at opacity:0 with no animation
        // left to run (Motion snapshots the prop SHAPE via useConstant on first
        // render). `initial` must always be present with a real value.
        expect(src).toMatch(/initial: \{ opacity: 0, x: reduced \? 0 : offset\.x, y: reduced \? 0 : offset\.y \}/);
    });
});

describe('Reveal scroll-reveals survive — the backstop must not be time-based', () => {
    it.each(WEB_TEMPLATES)('%s forces visibility from a capability probe, never a timer', (template) => {
        const src = readReveal(template);
        const code = codeOf(src);
        // THE regression this block exists for. `animate` applies whenever
        // `whileInView` is inactive, so any unconditional timer that sets
        // forceVisible completes every below-the-fold reveal on the page and
        // the site reads as fully static on scroll.
        expect(code, `${template} Reveal.tsx must not arm a timer`).not.toMatch(/setTimeout/);
        expect(code).not.toMatch(/REVEAL_FALLBACK_MS/);
        // What replaced it: force visible only where no scroll trigger can ever
        // arrive, i.e. the environment has no IntersectionObserver.
        expect(src).toMatch(/typeof IntersectionObserver === 'undefined'/);
        expect(src).toMatch(/const \[unobservable, setUnobservable\] = React\.useState\(false\);/);
    });

    it.each(WEB_TEMPLATES)('%s keeps the unreachable-threshold guarantee in its defaults', (template) => {
        const src = readReveal(template);
        // With the timer gone, these defaults ARE the anti-stranding guarantee:
        // threshold 0 with no shrunken root, so anything that ever intersects
        // the viewport fires. A positive `amount` is unreachable for a target
        // taller than ~3.3 viewports; a negative bottom `margin` is unreachable
        // for an element that comes to rest in the last strip of the page.
        // Both appear twice — once in Reveal, once in RevealGroup.
        expect((src.match(/^\s*amount = 'some',$/gm) ?? []).length, `${template} amount default`).toBe(2);
        expect((src.match(/^\s*margin = '0px',$/gm) ?? []).length, `${template} margin default`).toBe(2);
    });
});
