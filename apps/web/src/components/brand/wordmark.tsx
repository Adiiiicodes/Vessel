/**
 * The Vessel mark and wordmark.
 *
 * INLINE SVG, NOT `<Image src="/images/…">`. The mark is two elements; a file
 * request for it costs a round trip, cannot inherit `currentColor`, and renders
 * after the header it belongs to. The copies under `public/images/` and
 * `src/app/icon.svg` still exist for the places that need a URL rather than a
 * component (Open Graph, the manifest, the browser tab).
 *
 * The word is text in the page's own display face rather than paths, so it is
 * selectable, searchable, and reads correctly to a screen reader without an
 * `aria-label` repeating it.
 */

import { cn } from '@/lib/utils';

/**
 * A hull at the waterline.
 *
 * The bar is the waterline, drawn in whatever ink the surrounding text uses;
 * the half-disc under it is the part of a vessel you do not see from the quay,
 * which is the part this product is: the container under the editor. It is the
 * accent colour, flat. Two shapes, no gradient, so it survives sixteen pixels.
 */
export function VesselMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      className={cn('size-7 shrink-0', className)}
      aria-hidden="true"
      focusable="false"
    >
      <rect x="2.5" y="8.4" width="27" height="4.2" rx="2.1" fill="currentColor" />
      <path d="M5.2 15.4h21.6a10.8 10.8 0 0 1-21.6 0Z" fill="var(--vessel-accent)" />
    </svg>
  );
}

/** The mark and the name, set the way the product is signed. */
export function VesselWordmark({
  className,
  markClassName,
}: {
  className?: string;
  markClassName?: string;
}) {
  return (
    <span className={cn('inline-flex items-center gap-2 text-vessel-text', className)}>
      <VesselMark className={markClassName} />
      <span className="display text-[1.6rem] leading-none">Vessel</span>
    </span>
  );
}
