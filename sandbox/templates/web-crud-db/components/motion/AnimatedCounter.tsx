'use client';

import * as React from 'react';
import { useInView } from 'motion/react';

import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';
import { cn } from '@/lib/utils';

/**
 * `useLayoutEffect` in the browser, `useEffect` on the server — lets the counter
 * arm itself before the first paint without tripping React's SSR warning.
 */
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? React.useEffect : React.useLayoutEffect;

/** Synchronous read of the OS setting, for decisions that must happen before paint. */
function prefersReducedMotionNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Fast start, long glide — the curve that makes a count-up feel intentional. */
function easeOutExpo(progress: number): number {
  return progress >= 1 ? 1 : 1 - Math.pow(2, -10 * progress);
}

/** How many decimal places `value` is written with, so 12.5 never renders as 13. */
function decimalsOf(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const text = String(value);
  const dot = text.indexOf('.');
  if (dot === -1) return 0;
  return Math.min(text.length - dot - 1, 4);
}

/**
 * Locale-free number formatting. Deliberately NOT `toLocaleString` — that resolves
 * differently on the server and in the browser, which would cause a hydration
 * mismatch on the very first render.
 */
function formatNumber(value: number, decimals: number, separator: string): string {
  if (!Number.isFinite(value)) return '0';

  const places = Math.max(0, Math.min(Math.round(decimals), 10));
  const fixed = Math.abs(value).toFixed(places);
  const dot = fixed.indexOf('.');
  const whole = dot === -1 ? fixed : fixed.slice(0, dot);
  const fraction = dot === -1 ? '' : fixed.slice(dot + 1);
  const grouped = separator.length > 0 ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, separator) : whole;
  const sign = value < 0 ? '-' : '';

  return fraction.length > 0 ? `${sign}${grouped}.${fraction}` : `${sign}${grouped}`;
}

/**
 * Visibility threshold for the count-up trigger.
 *
 * `'some'` is an IntersectionObserver threshold of 0 — the counter starts the
 * instant one pixel of it appears — and that is a CORRECTNESS requirement, not
 * a feel choice. This used to be `0.4` (40% of the element visible), which some
 * layouts can never satisfy: a stat block reflowed into a narrow mobile column,
 * a row inside a section taller than the viewport, a figure that comes to rest
 * in the last strip of the page. When the threshold is unreachable `inView`
 * stays false forever and the counter is pinned at `from` (usually 0) with no
 * error — two separate production conversions shipped a stat that read
 * correctly at 1440px and literally `0` at 390px on the same crawl.
 *
 * Never raise this, and never add a negative bottom `margin` to buy a "later"
 * trigger: both reintroduce a threshold an element can fail to reach. The
 * count-up runs for `duration` seconds (1.2s by default) and the element is
 * travelling up the viewport the whole time, so firing at first contact reads
 * correctly anyway.
 */
const IN_VIEW_AMOUNT = 'some' as const;

export interface AnimatedCounterProps
  extends Omit<React.ComponentPropsWithoutRef<'span'>, 'children' | 'prefix'> {
  /** The number to land on. Rendered verbatim on the server. */
  value: number;
  /** Count-up length in seconds. Default `1.2`. Set `0` to snap. */
  duration?: number;
  /** Number to start from. Default `0`. */
  from?: number;
  /** Decimal places. Inferred from `value` when omitted (so `99.9` keeps its `.9`). */
  decimals?: number;
  /** Thousands separator. Pass `''` to switch grouping off. Default `','`. */
  separator?: string;
  /** Rendered before the number — `$`, an icon, anything. */
  prefix?: React.ReactNode;
  /** Rendered after the number — `%`, `k`, `+`, anything. */
  suffix?: React.ReactNode;
  /** Count only the first time it scrolls into view. Default `true`. */
  once?: boolean;
  /** Classes for the wrapping span. */
  className?: string;
}

/**
 * A number that counts up when it scrolls into view.
 *
 * Built to be safe in every situation a landing page will throw at it:
 *
 * - **SSR-safe.** The server renders the FINAL number as plain text, so the markup
 *   is correct for crawlers and there is no hydration mismatch. The count-up is
 *   armed in a layout effect before the first paint, so users never see the final
 *   value flash and then reset.
 * - **Reduced motion.** Renders the final value, no animation, no exceptions.
 * - **No layout jitter.** `tabular-nums` keeps every digit the same width, so the
 *   surrounding layout does not twitch while the number climbs.
 * - **Deterministic formatting.** Grouping is done by hand rather than with
 *   `toLocaleString`, whose output depends on the runtime locale.
 *
 * @example
 * // Zero config.
 * <AnimatedCounter value={1240} />
 *
 * @example
 * // A stat block.
 * <div className="text-center">
 *   <p className="text-5xl font-semibold tracking-tight">
 *     <AnimatedCounter value={99.9} suffix="%" />
 *   </p>
 *   <p className="text-sm text-muted-foreground">Uptime, last 12 months</p>
 * </div>
 *
 * @example
 * // Currency, no grouping, slower.
 * <AnimatedCounter value={48000} prefix="$" separator="" duration={2} className="text-primary" />
 */
export function AnimatedCounter({
  value,
  duration = 1.2,
  from = 0,
  decimals,
  separator = ',',
  prefix,
  suffix,
  once = true,
  className,
  ...rest
}: AnimatedCounterProps) {
  const reduced = usePrefersReducedMotion();
  const ref = React.useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once, amount: IN_VIEW_AMOUNT });
  const [display, setDisplay] = React.useState<number>(value);
  // Last-resort backstop: an environment with no IntersectionObserver has
  // nothing to make `inView` true, so the count-up would never start and the
  // number would sit at `from` forever.
  //
  // This is deliberately NOT a timer. It used to be a 1500ms `setTimeout` that
  // started every counter regardless of visibility — which also started every
  // counter BELOW THE FOLD 1.5s after load, so by the time the user scrolled
  // to a stats band it had already finished counting and the number just sat
  // there. A timeout cannot tell "not scrolled to yet" from "will never be
  // seen"; the unreachable-threshold bug it was covering for is fixed at the
  // source by IN_VIEW_AMOUNT above.
  const [unobservable, setUnobservable] = React.useState(false);
  React.useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      setUnobservable(true);
    }
  }, []);

  const places = decimals === undefined ? decimalsOf(value) : decimals;

  // Arm the counter before the first paint, so the final value is never flashed.
  useIsomorphicLayoutEffect(() => {
    if (prefersReducedMotionNow()) return;
    setDisplay(from);
  }, [from, value]);

  React.useEffect(() => {
    if (reduced || duration <= 0) {
      setDisplay(value);
      return;
    }

    if (!inView && !unobservable) return;

    let frame = 0;
    let start: number | null = null;

    const tick = (now: number) => {
      if (start === null) start = now;
      const progress = Math.min((now - start) / 1000 / duration, 1);
      setDisplay(from + (value - from) * easeOutExpo(progress));
      if (progress < 1) {
        frame = requestAnimationFrame(tick);
      }
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [inView, unobservable, reduced, value, from, duration]);

  return (
    <span {...rest} ref={ref} className={cn('tabular-nums', className)}>
      {prefix}
      {formatNumber(display, places, separator)}
      {suffix}
    </span>
  );
}
