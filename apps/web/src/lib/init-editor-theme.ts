/**
 * Put the stored theme on the page as early as possible.
 *
 * WHAT THIS FILE USED TO BE. Two hundred lines that hand-wrote six CSS
 * variables — `--toolbar-bg-primary`, `--panel-background`, and four more — for
 * each of two hard-coded default themes, then did it a third time for custom
 * themes, then did the whole thing again in `applyEditorTheme`. The three
 * copies had drifted. And after T093 replaced the workbench's palette with
 * `--vessel-*`, EVERY variable it wrote was read by nobody: the file was
 * carefully maintaining a vocabulary the application no longer spoke.
 *
 * It also `require`d theme JSON synchronously in three places, each behind its
 * own try/catch that logged and carried on with a half-applied theme.
 *
 * All of that now lives in `workbench-theme.ts` as one mapping with one
 * application point. What is left here is the startup question — which theme,
 * and when — because that genuinely is separate from what a theme means.
 */

import type { Monaco } from '@monaco-editor/react';

import { preferredThemeKey, selectTheme } from './workbench-theme';

/**
 * The Monaco namespace, once it exists.
 *
 * Module-level rather than passed around because the theme is chosen in the
 * settings sheet, applied at startup, and owned by neither — and because there
 * is exactly one Monaco namespace per page however many editors are on it.
 */
let globalMonaco: Monaco | null = null;

/** Hand the namespace over, and paint the stored theme onto it immediately. */
export const registerMonaco = (monaco: Monaco): void => {
  globalMonaco = monaco;
  void selectTheme(preferredThemeKey(), monaco);
};

/**
 * Apply the stored theme to the workbench.
 *
 * Called on workspace join, BEFORE Monaco exists — which is the point. The
 * shell is painted from the theme's tokens while the editor is still loading,
 * so the workbench does not flash the default palette and then correct itself.
 * Monaco picks the same theme up in `registerMonaco` when it arrives.
 */
export const initEditorTheme = (): void => {
  if (typeof window === 'undefined') return;
  void selectTheme(preferredThemeKey(), globalMonaco);
};

/** Choose a theme. Returns 'dark' or 'light' for `next-themes`. */
export const applyEditorTheme = (key: string) => selectTheme(key, globalMonaco);
