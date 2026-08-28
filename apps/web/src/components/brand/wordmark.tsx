/**
 * The Vessel mark and wordmark.
 *
 * INLINE SVG, NOT `<Image src="/images/…">`. The mark is eleven elements; a
 * file request for it costs a round trip, cannot inherit `currentColor`, and —
 * the reason the previous brand's logo kept flashing — renders after the header
 * it belongs to. The copy under `public/images/` still exists for the places
 * that need a URL rather than a component (Open Graph, the manifest).
 *
 * The word is real text in the page's own display face rather than paths, so it
 * is selectable, searchable, and reads correctly to a screen reader without an
 * `aria-label` repeating it.
 */

import { cn } from '@/lib/utils';

/**
 * The hull.
 *
 * A V that is also a vessel, with a line across it for what it is carrying. The
 * gradient goes from the accent to its counterweight and is the ONE place in the
 * product those two colours touch, which is what makes it read as a mark rather
 * than as another piece of chrome.
 *
 * `gradientId` exists because two of these on one page would otherwise define
 * the same `<linearGradient id>` twice and the second would silently win.
 */
export function VesselMark({
  className,
  gradientId = 'vessel-mark-hull',
}: {
  className?: string;
  gradientId?: string;
}) {
  return (
    <svg
      viewBox="0 0 32 32"
      className={cn('size-8 shrink-0', className)}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient
          id={gradientId}
          x1="7"
          y1="7"
          x2="25"
          y2="26"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="var(--vessel-accent)" />
          <stop offset="1" stopColor="var(--vessel-accent-2)" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill="var(--vessel-surface)" />
      <path
        d="M7.6 8.4h16.8l-5.1 14.2a3.9 3.9 0 0 1-7.4 0L7.6 8.4Z"
        fill={`url(#${gradientId})`}
      />
      <path
        d="M11 15.2h10"
        stroke="var(--vessel-surface)"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** The mark and the name, set the way the product is signed. */
export function VesselWordmark({
  className,
  markClassName,
  gradientId,
}: {
  className?: string;
  markClassName?: string;
  gradientId?: string;
}) {
  return (
    <span className={cn('inline-flex items-center gap-2.5', className)}>
      <VesselMark className={markClassName} gradientId={gradientId} />
      <span className="font-syne text-lg font-bold tracking-tight text-vessel-text">
        Vessel
      </span>
    </span>
  );
}
