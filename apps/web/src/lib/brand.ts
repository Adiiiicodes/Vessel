/**
 * The palette's literal values, for the handful of consumers that cannot read a
 * CSS variable.
 *
 * EVERY OTHER COLOUR IN THIS APPLICATION IS A TOKEN. `globals.css` defines the
 * Vessel palette and `tailwind.config.ts` exposes it as `bg-vessel-surface`,
 * `text-vessel-muted/60` and so on; `var(--vessel-accent)` covers inline styles.
 * Three things cannot use either:
 *
 *   the web manifest        read by the operating system before a stylesheet
 *                           exists, to paint the splash screen;
 *   `<meta name=theme-color>` same, for the browser's own chrome;
 *   xterm.js                 its `theme` option is parsed by xterm and handed to
 *                           a canvas, and neither resolves `var()`.
 *
 * So these values live here, once, next to the reason they are literals — rather
 * than scattered through the components that need them, which is where all 423
 * of the pre-T093 hexes came from. Change a colour in `globals.css` and change
 * it here; there is no third place.
 */

/** The product's name. One string, read by the title, the manifest and the UI. */
export const BRAND_NAME = 'Vessel';

export const BRAND_COLORS = {
  /** --vessel-bg */
  background: '#090c10',
  /** --vessel-surface */
  surface: '#0d1117',
  /** --vessel-text */
  text: '#e6edf3',
  /** --vessel-muted */
  muted: '#7d8590',
  /** --vessel-accent */
  accent: '#00e5ff',
  /** --vessel-accent-2 */
  accentAlt: '#7c3aed',
} as const;
