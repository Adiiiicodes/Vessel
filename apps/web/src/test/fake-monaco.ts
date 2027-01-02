/**
 * A Monaco stand-in with real MODELS.
 *
 * The editor's model handling is the thing T085 is about, and it is exactly the
 * part a `vi.fn()` cannot check: "the model was retained across a tab switch"
 * is a statement about object identity, and "the cursor came back" is a
 * statement about view state surviving a detach. So this fake keeps a real
 * model registry keyed by URI, a real current-model pointer, and a real
 * cursor/scroll pair that `saveViewState`/`restoreViewState` move in and out.
 *
 * It is NOT a Monaco emulator. Text is a string, there is no tokenizer and
 * `executeEdits` records rather than applies. Everything it does implement is
 * something a test asserts on.
 */

import { vi } from 'vitest';

export interface FakeModel {
  uri: { path: string; toString(): string };
  language: string;
  value: string;
  disposed: boolean;
  getValue(): string;
  setValue(next: string): void;
  getLanguageId(): string;
  isDisposed(): boolean;
  dispose(): void;
  setEOL(): void;
  getValueLengthInRange(): number;
  onDidChangeContent(): { dispose(): void };
  getLineCount(): number;
  getLineMaxColumn(line: number): number;
  /** Plain substring search, multi-line queries included. */
  findMatches(
    query: string,
    ...rest: unknown[]
  ): { range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } }[];
}

export interface FakeViewState {
  uri: string;
  cursor: { line: number; column: number };
  scroll: number;
}

export interface FakeEditor {
  /** Where the caret is. Tests move it directly; view state carries it. */
  cursor: { line: number; column: number };
  scroll: number;
  options: Record<string, unknown>;
  /** Actions registered through `addAction`, by id. */
  actions: Map<string, { id: string; keybindings?: number[]; run: () => void }>;
  edits: Array<{ source: string; edits: unknown[] }>;
  getModel(): FakeModel | null;
  setModel(model: FakeModel | null): void;
  saveViewState(): FakeViewState | null;
  restoreViewState(state: FakeViewState | null): void;
  updateOptions(options: Record<string, unknown>): void;
  getValue(): string;
  setValue(next: string): void;
  focus(): void;
  executeEdits(source: string, edits: unknown[]): void;
  addAction(action: { id: string; keybindings?: number[]; run: () => void }): {
    dispose(): void;
  };
  onDidChangeCursorSelection(): { dispose(): void };
  onDidScrollChange(): { dispose(): void };
  /** T086: focusing an editor makes its group the active one. */
  onDidFocusEditorWidget(listener: () => void): { dispose(): void };
  /** Fire the focus listeners — the test's way of clicking into this group. */
  focusWidget(): void;
  getSelection(): null;
  trigger(): void;
}

export interface FakeMonaco {
  /** The namespace, shaped like `@monaco-editor/react`'s `Monaco`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  monaco: any;
  editor: FakeEditor;
  /** Every model ever created, by URI string — including disposed ones. */
  created: FakeModel[];
  /** Live models, by URI string. */
  models: Map<string, FakeModel>;
}

export function createFakeMonaco(): FakeMonaco {
  const models = new Map<string, FakeModel>();
  const created: FakeModel[] = [];

  const makeModel = (value: string, language: string, uri: FakeModel['uri']): FakeModel => {
    const model: FakeModel = {
      uri,
      language,
      value,
      disposed: false,
      getValue: () => model.value,
      setValue: (next: string) => {
        model.value = next;
      },
      getLanguageId: () => model.language,
      isDisposed: () => model.disposed,
      dispose: () => {
        model.disposed = true;
        models.delete(uri.toString());
      },
      setEOL: () => {},
      getValueLengthInRange: () => 0,
      onDidChangeContent: () => ({ dispose: () => {} }),
      getLineCount: () => model.value.split('\n').length,
      getLineMaxColumn: (line: number) => (model.value.split('\n')[line - 1] ?? '').length + 1,
      findMatches: (query: string) => {
        const at = model.value.indexOf(query);
        if (at < 0) return [];
        const pos = (offset: number) => {
          const before = model.value.slice(0, offset).split('\n');
          return { line: before.length, column: before[before.length - 1].length + 1 };
        };
        const s = pos(at);
        const e = pos(at + query.length);
        return [{ range: { startLineNumber: s.line, startColumn: s.column, endLineNumber: e.line, endColumn: e.column } }];
      },
    };
    models.set(uri.toString(), model);
    created.push(model);
    return model;
  };

  let current: FakeModel | null = null;
  const focusListeners = new Set<() => void>();

  const editor: FakeEditor = {
    cursor: { line: 1, column: 1 },
    scroll: 0,
    options: {},
    actions: new Map(),
    edits: [],
    getModel: () => current,
    setModel: (model) => {
      current = model;
    },
    saveViewState: () =>
      current
        ? { uri: current.uri.toString(), cursor: { ...editor.cursor }, scroll: editor.scroll }
        : null,
    restoreViewState: (state) => {
      if (!state) return;
      editor.cursor = { ...state.cursor };
      editor.scroll = state.scroll;
    },
    updateOptions: (options) => {
      Object.assign(editor.options, options);
    },
    getValue: () => current?.getValue() ?? '',
    setValue: (next) => current?.setValue(next),
    focus: () => {},
    executeEdits: (source, edits) => {
      editor.edits.push({ source, edits });
    },
    addAction: (action) => {
      editor.actions.set(action.id, action);
      return { dispose: () => editor.actions.delete(action.id) };
    },
    onDidChangeCursorSelection: () => ({ dispose: () => {} }),
    onDidScrollChange: () => ({ dispose: () => {} }),
    onDidFocusEditorWidget: (listener: () => void) => {
      focusListeners.add(listener);
      return { dispose: () => focusListeners.delete(listener) };
    },
    focusWidget: () => {
      for (const listener of [...focusListeners]) listener();
    },
    getSelection: () => null,
    trigger: () => {},
  };

  const monaco = {
    Uri: {
      file: (path: string) => ({ path, toString: () => `file://${path}` }),
    },
    Range: class {
      constructor(
        readonly startLineNumber: number,
        readonly startColumn: number,
        readonly endLineNumber: number,
        readonly endColumn: number,
      ) {}
    },
    KeyMod: { CtrlCmd: 2048 },
    KeyCode: { KeyS: 49 },
    editor: {
      createModel: (value: string, language: string, uri: FakeModel['uri']) =>
        makeModel(value, language, uri),
      getModel: (uri: { toString(): string }) => models.get(uri.toString()) ?? null,
      defineTheme: vi.fn(),
      setTheme: vi.fn(),
      EndOfLineSequence: { LF: 0, CRLF: 1 },
    },
    languages: {
      typescript: {
        typescriptDefaults: { setDiagnosticsOptions: vi.fn() },
      },
    },
  };

  return { monaco, editor, created, models };
}
