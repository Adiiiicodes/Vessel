/**
 * One theme for the whole workbench, loaded when it is chosen.
 *
 * TWO DEFECTS, AND THEY ARE THE SAME DEFECT.
 *
 * The first is cost. `editor-service.handleBeforeMount` used to `require` all
 * fifty-odd `monaco-themes` JSON files and `defineTheme` every one of them,
 * synchronously, before Monaco was allowed to appear — so opening a file paid
 * for forty-nine themes the user had not picked and would never pick. Worse, it
 * was paid EVERY time the editor mounted, which is why the file-locked overlay
 * was called out in T085 for unmounting Monaco: dismissing it re-registered all
 * sixty.
 *
 * The second is reach. A theme changed the EDITOR and left the workbench in the
 * dark palette around it: pick Solarized Light and you got a light editor in a
 * near-black shell, with a light-on-light status bar. The old code did gesture
 * at this — `init-editor-theme.ts` set `--toolbar-bg-primary`,
 * `--panel-background` and four more — but those variables are not the ones the
 * workbench is built from. T093 replaced the whole palette with `--vessel-*`
 * and nothing updated this file, so the variables it wrote were read by nobody.
 *
 * Both are the same mistake: the theme was treated as a property of the editor
 * widget rather than of the application. It is the application's.
 *
 * HOW THE MAPPING WORKS. A `monaco-themes` file is a converted TextMate theme,
 * so it reliably carries `editor.background`, `editor.foreground` and a cursor
 * colour, and only sometimes carries VS Code's workbench keys. So the workbench
 * keys are used WHEN PRESENT and derived otherwise, by mixing the foreground
 * into the background in fixed proportions — which is what gives a surface that
 * is legibly distinct from the editor without inventing a hue the theme does
 * not have.
 */

import type { Monaco } from '@monaco-editor/react';
import themeList from 'monaco-themes/themes/themelist.json';

/** The shape of a `monaco-themes` JSON file, as much of it as is used here. */
export interface MonacoThemeData {
  base: 'vs' | 'vs-dark' | 'hc-black';
  inherit?: boolean;
  rules?: unknown[];
  colors?: Record<string, string>;
}

export type ThemeMode = 'dark' | 'light';

/** Monaco's own, which need no file and must never be `defineTheme`d. */
const BUILT_IN: Record<string, ThemeMode> = {
  'vs-dark': 'dark',
  vs: 'light',
  light: 'light',
  'hc-black': 'dark',
};

export const isBuiltIn = (key: string): boolean => key in BUILT_IN;

export const THEME_STORAGE_KEY = 'editorTheme';

/** Every selectable theme as `[key, label]`, built-ins first. */
export function themeChoices(): Array<[string, string]> {
  return [
    ['vs-dark', 'Dark (Visual Studio)'],
    ['light', 'Light (Visual Studio)'],
    ...Object.entries(themeList as Record<string, string>),
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Loading
// ─────────────────────────────────────────────────────────────────────────────

const loaded = new Map<string, MonacoThemeData>();
/** Keys already handed to `defineTheme`, so a re-pick does not redefine. */
const defined = new Set<string>();

/**
 * Fetch one theme's JSON, once.
 *
 * A dynamic `import()` rather than the `require()` that was here: `require` in
 * a client module is synchronous and pulls the file into the main bundle, which
 * is most of why registering fifty of them cost what it did. The template
 * literal is deliberate — the bundler turns it into a lazy context over
 * `monaco-themes/themes/*.json`, so each theme is its own chunk and only the
 * chosen one is fetched.
 */
export async function loadTheme(key: string): Promise<MonacoThemeData | null> {
  if (isBuiltIn(key)) return null;

  const cached = loaded.get(key);
  if (cached) return cached;

  const file = (themeList as Record<string, string>)[key];
  if (!file) return null;

  try {
    // Not `module`: Next reserves that identifier in client modules.
    const imported = await import(`monaco-themes/themes/${file}.json`);
    const data = ((imported as { default?: MonacoThemeData }).default ??
      imported) as MonacoThemeData;
    loaded.set(key, data);
    if (typeof window !== 'undefined') {
      (window as unknown as { __vesselThemeCount?: number }).__vesselThemeCount =
        loaded.size;
    }
    return data;
  } catch (error) {
    console.error(`Failed to load theme ${key}:`, error);
    return null;
  }
}

/** Which palette a theme belongs to, without loading it if it is built in. */
export function modeOf(key: string, data: MonacoThemeData | null): ThemeMode {
  if (isBuiltIn(key)) return BUILT_IN[key];
  if (!data) return 'dark';
  return data.base === 'vs' ? 'light' : 'dark';
}

// ─────────────────────────────────────────────────────────────────────────────
// Colour arithmetic
// ─────────────────────────────────────────────────────────────────────────────

type Rgb = [number, number, number];

/** `#rrggbb`, `#rgb` or `#rrggbbaa` to a triple. Alpha is dropped, not blended. */
export function parseHex(value: string | undefined): Rgb | null {
  if (!value) return null;
  const hex = value.trim().replace(/^#/, '');
  if (hex.length === 3) {
    const [r, g, b] = hex.split('');
    return [parseInt(r + r, 16), parseInt(g + g, 16), parseInt(b + b, 16)];
  }
  if (hex.length === 6 || hex.length === 8) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  return null;
}

/** The CSS custom-property form the tokens use: three space-separated channels. */
const triple = (rgb: Rgb): string => rgb.map((c) => Math.round(c)).join(' ');

/** `amount` of `b` mixed into `a`. */
function mix(a: Rgb, b: Rgb, amount: number): Rgb {
  return [
    a[0] + (b[0] - a[0]) * amount,
    a[1] + (b[1] - a[1]) * amount,
    a[2] + (b[2] - a[2]) * amount,
  ];
}

/** Perceived brightness, 0–1. Used only to choose black or white on top. */
function luminance([r, g, b]: Rgb): number {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

// ─────────────────────────────────────────────────────────────────────────────
// Applying
// ─────────────────────────────────────────────────────────────────────────────

/** Every custom property this module sets, so it can take them all back off. */
const OWNED = [
  '--vessel-bg-rgb',
  '--vessel-bg-deep-rgb',
  '--vessel-surface-rgb',
  '--vessel-raised-rgb',
  '--vessel-elevated-rgb',
  '--vessel-text-rgb',
  '--vessel-dim-rgb',
  '--vessel-muted-rgb',
  '--vessel-accent-rgb',
  '--vessel-on-accent-rgb',
  '--vessel-border',
  '--vessel-border-strong',
];

/**
 * The token overrides for one theme.
 *
 * Exported and pure so the mapping can be tested without a browser: the
 * question "does Solarized Light produce a light surface" is arithmetic, and
 * arithmetic should not need a headless Chrome to answer.
 */
export function tokensFor(data: MonacoThemeData): Record<string, string> {
  const colors = data.colors ?? {};
  const dark = data.base !== 'vs';

  const bg = parseHex(colors['editor.background']) ?? (dark ? [9, 12, 16] : [250, 251, 253]);
  const fg = parseHex(colors['editor.foreground']) ?? (dark ? [230, 237, 243] : [15, 23, 32]);

  // The workbench keys when the theme has them, derived otherwise. Mixing the
  // FOREGROUND into the background is what keeps a derived surface in the
  // theme's own hue instead of a grey the theme never chose.
  const surface = parseHex(colors['sideBar.background']) ?? mix(bg, fg, 0.05);
  const raised = parseHex(colors['editorWidget.background']) ?? mix(bg, fg, 0.08);
  const elevated = parseHex(colors['editorHoverWidget.background']) ?? mix(bg, fg, 0.13);
  const deep = parseHex(colors['editorGutter.background']) ?? mix(bg, dark ? [0, 0, 0] : [255, 255, 255], 0.35);

  const accent =
    parseHex(colors['editorCursor.foreground']) ??
    parseHex(colors['editor.selectionBackground']) ??
    fg;

  // Black or white on the accent, whichever the accent can actually carry.
  const onAccent: Rgb = luminance(accent) > 0.55 ? [0, 0, 0] : [255, 255, 255];

  const borderChannel = dark ? '255 255 255' : triple(fg);

  return {
    '--vessel-bg-rgb': triple(bg),
    '--vessel-bg-deep-rgb': triple(deep),
    '--vessel-surface-rgb': triple(surface),
    '--vessel-raised-rgb': triple(raised),
    '--vessel-elevated-rgb': triple(elevated),
    '--vessel-text-rgb': triple(fg),
    // Dim and muted are the foreground walked back toward the background. A
    // theme never states them and every piece of secondary text needs them.
    '--vessel-dim-rgb': triple(mix(fg, bg, 0.25)),
    '--vessel-muted-rgb': triple(mix(fg, bg, 0.45)),
    '--vessel-accent-rgb': triple(accent),
    '--vessel-on-accent-rgb': triple(onAccent),
    '--vessel-border': `rgb(${borderChannel} / ${dark ? 0.09 : 0.12})`,
    '--vessel-border-strong': `rgb(${borderChannel} / ${dark ? 0.17 : 0.22})`,
  };
}

/**
 * Put the workbench into `mode` and either impose the theme's colours or hand
 * the palette back to the stylesheet.
 *
 * `.light` / `.dark` on the root element first, because that is what selects
 * the designed palette in `globals.css` — and it is the ONLY thing that styles
 * anything this module does not explicitly override. The inline properties then
 * layer on top, an inline style beating both `:root` and `.light`.
 *
 * A BUILT-IN theme removes the overrides instead of computing new ones. Vessel
 * has a designed dark palette and a designed light one, and "Dark (Visual
 * Studio)" should show the former rather than a mechanical derivation from
 * `#1e1e1e` that happens to be close to it.
 */
export function applyWorkbenchTheme(key: string, data: MonacoThemeData | null): ThemeMode {
  const mode = modeOf(key, data);
  if (typeof document === 'undefined') return mode;

  const root = document.documentElement;
  root.classList.toggle('light', mode === 'light');
  root.classList.toggle('dark', mode === 'dark');
  root.dataset.editorTheme = key;

  if (!data) {
    for (const property of OWNED) root.style.removeProperty(property);
    return mode;
  }

  const tokens = tokensFor(data);
  for (const [property, value] of Object.entries(tokens)) {
    root.style.setProperty(property, value);
  }
  return mode;
}

/**
 * Choose a theme: load it, teach Monaco about it, repaint the workbench.
 *
 * Returns the mode so the caller can keep `next-themes` in step; the two have
 * to agree because a handful of components still ask `useTheme()` rather than
 * reading the tokens.
 */
export async function selectTheme(
  key: string,
  monaco: Monaco | null,
): Promise<ThemeMode> {
  const data = await loadTheme(key);

  if (monaco) {
    if (data && !defined.has(key)) {
      // `defineTheme` is the expensive half and is now paid once per theme the
      // user actually picks, rather than fifty times per editor mount.
      monaco.editor.defineTheme(key, data as Parameters<typeof monaco.editor.defineTheme>[1]);
      defined.add(key);
    }
    monaco.editor.setTheme(key);
  }

  const mode = applyWorkbenchTheme(key, data);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, key);
  } catch {
    // A private window with storage disabled still gets the theme, just not
    // the memory of it.
  }
  return mode;
}

/** The stored choice, or the one the operating system implies. */
export function preferredThemeKey(): string {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored) return stored;
  } catch {
    // fall through to the system preference
  }
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  return prefersDark ? 'vs-dark' : 'light';
}
