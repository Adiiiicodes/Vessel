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
  background: '#101a15',
  /** --vessel-bg-deep */
  deep: '#0b130f',
  /** --vessel-surface */
  surface: '#15211b',
  /** --vessel-text */
  text: '#eef4ef',
  /** --vessel-muted */
  muted: '#8fa398',
  /** --vessel-accent */
  accent: '#ff7135',
  /** --vessel-accent-2 */
  accentAlt: '#8ee6c0',
  /** --vessel-field */
  field: '#0e3b2c',
} as const;

/**
 * The sixteen ANSI colours, for xterm, in both themes.
 *
 * A terminal program asks for "red" or "bright blue" by number and the emulator
 * decides what that means; xterm's defaults were chosen for a black screen and
 * read as somebody else's product on a green one. These are the palette's own
 * state colours where one exists (red is `--vessel-danger`, green is
 * `--vessel-ok`, yellow is `--vessel-warn`) and neighbours of them where it
 * does not.
 *
 * Every colour a program writes text in clears 4.5:1 on its theme's `surface`.
 * The one exception is `black` in the dark set, on purpose: it is the colour
 * of the screen, which is what a program that asks for black text on a dark
 * terminal is asking for. On the light set the roles swap, so `white` and
 * `brightWhite` are inks rather than paper.
 */
export const TERMINAL_ANSI = {
  dark: {
    black: '#24362d',
    red: '#ff6b81',
    green: '#5fd992',
    yellow: '#f2c744',
    blue: '#7fb8e6',
    magenta: '#e39ad6',
    cyan: '#8ee6c0',
    white: '#bfcec4',
    brightBlack: '#8fa398',
    brightRed: '#ff8f9f',
    brightGreen: '#8ae8ae',
    brightYellow: '#f7d977',
    brightBlue: '#a3cdf0',
    brightMagenta: '#edb6e3',
    brightCyan: '#b3f0d6',
    brightWhite: '#eef4ef',
  },
  light: {
    black: '#0f1f18',
    red: '#b9113a',
    green: '#106832',
    yellow: '#855606',
    blue: '#1b5c96',
    magenta: '#8a2a7a',
    cyan: '#0b6b4d',
    white: '#506358',
    brightBlack: '#5d7166',
    brightRed: '#c21f48',
    brightGreen: '#167540',
    brightYellow: '#8f6208',
    brightBlue: '#2468a8',
    brightMagenta: '#9b3689',
    brightCyan: '#0d7655',
    brightWhite: '#0f1f18',
  },
} as const;

/**
 * What the editor is painted with, for the two themes Vessel designs itself.
 *
 * Monaco's `defineTheme` takes literals for the same reason xterm does: it
 * parses them into its own colour objects and never sees a stylesheet. The
 * surfaces and the ink are the `--vessel-*` values of the matching theme in
 * `globals.css`; the rest is the syntax palette, which exists nowhere else.
 *
 * The syntax colours are the palette's own families pulled toward the page:
 * orange for the words the language owns, straw for text in quotes, mint for
 * the names of types, sky for calls, rose for values. Every one of them clears
 * 4.5:1 on its `background`.
 */
export const EDITOR_COLORS = {
  dark: {
    background: '#101a15',
    foreground: '#eef4ef',
    widget: '#24362d',
    muted: '#8fa398',
    lineNumber: '#7c9186',
    accent: '#ff7135',
    comment: '#7c9186',
    keyword: '#ff9466',
    string: '#f0d58c',
    number: '#f5a8c8',
    type: '#8ee6c0',
    call: '#9ccbef',
    punctuation: '#bfcec4',
    ok: '#5fd992',
    warn: '#f2c744',
    danger: '#ff6b81',
  },
  light: {
    background: '#ffffff',
    foreground: '#0f1f18',
    widget: '#ffffff',
    muted: '#506358',
    lineNumber: '#5d7166',
    accent: '#b53a09',
    comment: '#5d7166',
    keyword: '#b53a09',
    string: '#775700',
    number: '#a3195b',
    type: '#0b6b4d',
    call: '#1b5c96',
    punctuation: '#3a4d43',
    ok: '#106832',
    warn: '#855606',
    danger: '#b9113a',
  },
} as const;
