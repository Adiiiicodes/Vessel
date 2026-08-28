/**
 * Who may open the settings sheet, given that only one of them exists.
 *
 * THERE WERE TWO SHEETS. `title-bar.tsx` renders `<Toolbar/>` and
 * `<SettingsButton/>` side by side, and each mounted its own `<SettingsSheet/>`
 * with its own ref — so the application carried two complete settings panels,
 * two `<EditorConfig/>` instances each reading every Monaco option on mount,
 * and two theme pickers whose `editorTheme` state could disagree with one
 * another. The gear opened one; Ctrl+, and the File menu opened the other.
 *
 * Deleting one of them means the other's opener has to be reachable from a
 * component that does not render it, which is what this is: a single-slot
 * registration, not an event bus. There is exactly one settings sheet, so
 * exactly one opener, and a second registration replacing the first is the
 * correct behaviour rather than a conflict to resolve.
 */

type Opener = () => void;

let opener: Opener | null = null;

/** Called by the component that owns the sheet. Returns its disposer. */
export function registerSettingsOpener(open: Opener): () => void {
  opener = open;
  return () => {
    if (opener === open) opener = null;
  };
}

/** Open the settings sheet, wherever it is mounted. */
export function openSettings(): void {
  opener?.();
}

/** Whether anything can answer `openSettings` right now. */
export function hasSettingsSheet(): boolean {
  return opener !== null;
}
