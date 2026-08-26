/**
 * Media library — the ONLY way to put scroll-scrubbed footage on a page.
 *
 * Two composables, and the choice between them is the whole design decision:
 *
 * | Component | What it is | When |
 * | --- | --- | --- |
 * | `ScrollVideoBackground` | **the default.** The film is the page's fixed BACKGROUND; the entire document scrolls over it and scrubs it end to end | a build that was given footage |
 * | `ScrollVideoSection` | one tall pinned section, scrubbed while it is on screen | a mid-page moment inside an otherwise normal page |
 *
 * ```tsx
 * import { ScrollVideoBackground } from '@/components/media';
 *
 * // app/page.tsx — wrap the WHOLE page. Sections with a solid background hide
 * // the film and are where the reading happens; transparent ones reveal it.
 * <ScrollVideoBackground src="/media/hero">
 *   <section className="min-h-screen">…hero, transparent…</section>
 *   <section className="bg-background py-24">…features, solid…</section>
 * </ScrollVideoBackground>
 * ```
 *
 * > Use ONE painter per page. `ScrollVideoBackground` and a `ScrollVideoSection`
 * > on the same `src` each preload the whole sequence — two copies of the same
 * > few hundred megabytes of decoded bitmaps, for one picture.
 *
 * ## The media contract
 *
 * Footage lives under `public/media/<slot>/` as a poster plus a numbered frame sequence:
 *
 * | File | What it is |
 * | --- | --- |
 * | `manifest.json` | `{ "frameCount": 120, "width": 1600, "ext": "webp" }` |
 * | `poster.webp` | The still shown before (and instead of) the frames |
 * | `frame-0001.webp` … | The sequence, 1-based and zero-padded to four digits |
 *
 * **Those files are produced asynchronously and may not exist when the page is built or
 * first viewed.** That is designed for, not worked around: the section renders the poster,
 * falls back to a code-drawn gradient if even that is missing, keeps asking for the manifest
 * for a couple of minutes, and upgrades itself to scrubbing the moment it appears. Never add
 * a guard, a placeholder or a conditional around it — a page that ships before its footage
 * still looks finished.
 *
 * Everything here is SSR-safe, fetches nothing until the section nears the viewport, respects
 * `prefers-reduced-motion` (poster only, no pinning), and drives the scrub from a
 * `MotionValue` rather than React state — so a scroll never re-renders the tree. Compose
 * these; never hand-roll frame painting or seek a `<video>` from a scroll handler.
 */

// THE DEFAULT — the film behind the whole page.
export { ScrollVideoBackground, default as ScrollVideoBackgroundDefault } from './ScrollVideoBackground';
export type {
  ScrollVideoBackgroundProps,
  ScrollVideoOverlayStrength,
} from './ScrollVideoBackground';

// The alternative — one pinned section, for a mid-page moment.
export { ScrollVideoSection, default as ScrollVideoSectionDefault } from './ScrollVideoSection';
export type { ScrollVideoSectionProps } from './ScrollVideoSection';

// The painter underneath it. Reach for this only when you already own the scroll track.
export { ScrollVideoFrames, default as ScrollVideoFramesDefault } from './ScrollVideoFrames';
export type { ScrollVideoFramesProps, ScrollVideoManifest } from './ScrollVideoFrames';
