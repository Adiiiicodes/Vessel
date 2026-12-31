/**
 * An xterm.js stand-in for jsdom.
 *
 * The real emulator measures a character cell to decide how many columns fit,
 * which needs a layout engine jsdom does not have — so what a component test
 * can check is the WIRING, not the emulation: which bytes reach `write()`, that
 * a keystroke becomes one `terminal:input` frame, that a resize becomes one
 * `terminal:resize` frame and not two. The emulation itself — a cursor-
 * positioning redraw overwriting the rows it drew before — is asserted against
 * the real xterm in a browser, because that is the only place it exists.
 *
 * `written` is an array rather than a concatenated string on purpose: "one
 * write per chunk, containing only the new bytes" is a claim about the calls,
 * and joining them would hide a component that re-wrote the whole buffer every
 * time.
 */

export interface FakeTerminal {
  written: string[];
  cols: number;
  rows: number;
  disposed: boolean;
  opened: HTMLElement | null;
  addons: unknown[];
  /** What the real emulator exposes as its live options: font, theme. */
  options: Record<string, unknown>;
  clears: number;
  resets: number;
  focused: number;
  onData(handler: (data: string) => void): { dispose(): void };
  onResize(handler: (size: { cols: number; rows: number }) => void): { dispose(): void };
  loadAddon(addon: unknown): void;
  open(element: HTMLElement): void;
  write(data: string): void;
  clear(): void;
  reset(): void;
  focus(): void;
  dispose(): void;
  buffer: { active: { length: number; getLine(y: number): undefined } };
  /** Test-side: the user typed. */
  type(data: string): void;
  /** Test-side: the box changed size and the emulator recomputed its grid. */
  emitResize(cols: number, rows: number): void;
}

export function createFakeTerminal(): FakeTerminal {
  const dataHandlers = new Set<(data: string) => void>();
  const resizeHandlers = new Set<(size: { cols: number; rows: number }) => void>();

  const term: FakeTerminal = {
    written: [],
    cols: 80,
    rows: 24,
    disposed: false,
    opened: null,
    addons: [],
    options: {},
    clears: 0,
    resets: 0,
    focused: 0,
    onData(handler) {
      dataHandlers.add(handler);
      return { dispose: () => void dataHandlers.delete(handler) };
    },
    onResize(handler) {
      resizeHandlers.add(handler);
      return { dispose: () => void resizeHandlers.delete(handler) };
    },
    loadAddon(addon) {
      term.addons.push(addon);
    },
    open(element) {
      term.opened = element;
    },
    write(data) {
      term.written.push(data);
    },
    clear() {
      term.clears += 1;
      term.written = [];
    },
    reset() {
      term.resets += 1;
    },
    focus() {
      term.focused += 1;
    },
    dispose() {
      term.disposed = true;
    },
    buffer: { active: { length: 0, getLine: () => undefined } },
    type(data) {
      for (const handler of [...dataHandlers]) handler(data);
    },
    emitResize(cols, rows) {
      term.cols = cols;
      term.rows = rows;
      for (const handler of [...resizeHandlers]) handler({ cols, rows });
    },
  };

  return term;
}
