/**
 * THE WHOLE CLIENT CHAIN FOR ONE REMOTE KEYSTROKE — T081c, defect (iii).
 *
 * The hub relays `file:changed` (T081b). Three files on this side answer it,
 * and until now the third undid the first:
 *
 *   1. `code-editor` pushes the frame's edits into the Monaco model.
 *   2. `use-workspace-socket` files the frame in the store.
 *   3. the editor's content-sync effect notices the model and the store
 *      disagreeing and makes the model match the store.
 *
 * Step 2 used to record the REVISION and not the TEXT, which left the store's
 * copy one revision behind the model and turned step 3 — whose entire job is
 * to fix disagreement — into the thing that deleted the remote edit. The bug
 * lives in the SEAM, so a test of any one file cannot see it: the editor's own
 * suite passes with the defect present, because nothing there updates the
 * store.
 *
 * So this mounts BOTH halves against ONE fake socket — the real hook, the real
 * store, the real component — and dispatches real frames at it. Two of them,
 * because one edit is not enough to show the flush: the failure needs a second
 * frame arriving after the first has already been thrown away.
 *
 * Monaco is a stub, but the MODEL is not a spy: `pushEditOperations` really
 * applies its edits, because "the text contains both remote edits" is the
 * assertion and a `vi.fn()` cannot make it. `setValue` is the spy, because
 * "the sync effect did not flush" is the same statement as "setValue was never
 * called".
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ServerEvents, type FileChangedPayload } from '@vessel/contract';

import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';
import { applyTextEdits } from '@/lib/text-edits';
import { useWorkspaceStore } from '@/stores/workspace';

const FILE = 'src/app.ts';

// ── the model, which really holds text ───────────────────────────────────────

const stub = vi.hoisted(() => {
  const model = {
    value: '',
    setValue: vi.fn(),
    getValue: () => model.value,
    isDisposed: () => false,
    dispose: vi.fn(),
    // Monaco-shaped operations in, applied text out. The ranges arrive as
    // `Range` instances built by the component, so they are unpacked back into
    // the contract's shape and handed to the same helper the store uses.
    pushEditOperations: vi.fn(
      (
        _before: unknown,
        ops: Array<{
          range: {
            startLineNumber: number;
            startColumn: number;
            endLineNumber: number;
            endColumn: number;
          };
          text: string;
        }>,
      ) => {
        model.value = applyTextEdits(
          model.value,
          ops.map((op) => ({
            start: { line: op.range.startLineNumber, column: op.range.startColumn },
            end: { line: op.range.endLineNumber, column: op.range.endColumn },
            text: op.text,
          })),
        );
        return null;
      },
    ),
  };

  let attached: unknown = null;
  const editor = {
    getModel: () => attached,
    setModel: vi.fn((next: unknown) => {
      attached = next;
    }),
    saveViewState: vi.fn(() => null),
    restoreViewState: vi.fn(),
    updateOptions: vi.fn(),
    getValue: () => model.value,
    setValue: vi.fn(),
    focus: vi.fn(),
    trigger: vi.fn(),
    getSelection: () => null,
    addAction: vi.fn(() => ({ dispose: vi.fn() })),
    addCommand: vi.fn(),
    executeEdits: vi.fn(),
    onDidFocusEditorWidget: vi.fn(() => ({ dispose: vi.fn() })),
    onDidChangeCursorSelection: vi.fn(() => ({ dispose: vi.fn() })),
    onDidScrollChange: vi.fn(() => ({ dispose: vi.fn() })),
    onDidChangeModelContent: vi.fn(() => ({ dispose: vi.fn() })),
  };

  class Range {
    constructor(
      readonly startLineNumber: number,
      readonly startColumn: number,
      readonly endLineNumber: number,
      readonly endColumn: number,
    ) {}
  }

  return {
    model,
    editor,
    monaco: { Range, KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 } },
    socket: null as FakeSocket | null,
    reset() {
      attached = null;
      model.value = '';
    },
  };
});

// The registry needs a real monaco namespace to make a real model. The model is
// the fixture here, so the registry hands it over and keeps its own bookkeeping
// out of the way.
vi.mock('./model-registry', () => ({
  acquireModel: () => stub.model,
  getModel: (path: string | null) => (path === FILE ? stub.model : undefined),
  isManaged: () => true,
  reconcile: vi.fn(),
  retainRegistry: vi.fn(),
  releaseRegistry: vi.fn(),
}));

vi.mock('@monaco-editor/react', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    default: function MockEditor(props: {
      onMount?: (editor: unknown, monaco: unknown) => void;
    }) {
      const mounted = useRef(false);
      useEffect(() => {
        if (mounted.current) return;
        mounted.current = true;
        props.onMount?.(stub.editor, stub.monaco);
      });
      return <div data-testid="monaco" />;
    },
  };
});

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }));
vi.mock('@/components/ai/AISuggestions', () => ({ AISuggestions: () => null }));
vi.mock('./service/editor-service', () => ({
  handleBeforeMount: vi.fn(),
  handleOnMount: vi.fn(),
  handleOnChange: vi.fn(),
}));
vi.mock('./service/cursor-service', () => ({
  updateCursor: vi.fn(),
  removeCursor: vi.fn(),
}));

// ── the hook's half ──────────────────────────────────────────────────────────

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useParams: () => ({ projectId: 'ws-1' }),
}));

vi.mock('@/lib/api-client', () => ({
  api: {
    get: vi.fn(async () => ({
      id: 'ws-1',
      title: 'demo',
      status: 'ready',
      engine: 'web',
      platform: null,
      container: { status: 'running', previewUrl: null, port: 3000 },
    })),
  },
  getToken: () => 'a-token',
}));

vi.mock('@/lib/init-editor-theme', () => ({ initEditorTheme: vi.fn() }));
vi.mock('@/lib/socket', () => ({
  connectSocket: () => stub.socket!.socket,
  disconnectSocket: vi.fn(),
}));

import { CodeEditor } from './index';
import { useWorkspaceSocket } from '@/hooks/use-workspace-socket';

/** Both halves of the client, on one connection, the way the workbench has them. */
function Workbench() {
  useWorkspaceSocket('ws-1');
  return (
    <CodeEditor
      groupId="left"
      monacoRef={vi.fn()}
      editorRef={vi.fn()}
      cursorPosition={vi.fn()}
      setCode={vi.fn()}
      socket={stub.socket!.socket}
      currentFile={FILE}
      withSuggestions={false}
    />
  );
}

/** One keystroke's worth of frame: an insert at `column`, based on `revision`. */
function keystroke(text: string, line: number, column: number, revision: number): FileChangedPayload {
  return {
    path: FILE,
    revision,
    edits: [{ start: { line, column }, end: { line, column }, text }],
    userId: 'u2',
    connectionId: 'c-ada',
  };
}

async function mount(content: string) {
  stub.socket = createFakeSocket();
  stub.reset();
  stub.model.value = content;

  const view = render(<Workbench />);
  // The hook fetches the project before it connects, and Monaco mounts after
  // the first render.
  await act(async () => {});

  // AFTER the hook has joined, because joining resets the store — the tab is
  // opened by the user, later, on a connection that already exists.
  act(() => {
    const store = useWorkspaceStore.getState();
    store.openFile(FILE);
    store.setFileContent(FILE, content, 1);
  });
  await act(async () => {});
  return view;
}

beforeEach(() => {
  useWorkspaceStore.getState().reset();
  vi.clearAllMocks();
});

afterEach(cleanup);

describe('a remote keystroke', () => {
  it('applies two consecutive file:changed frames and flushes neither', async () => {
    await mount('const a = 1;\n');

    // Ada types ` // ok` at the end of line 1, in two frames, as a person does.
    act(() => stub.socket!.dispatch(ServerEvents.FileChanged, keystroke(' //', 1, 13, 2)));
    await act(async () => {});
    act(() => stub.socket!.dispatch(ServerEvents.FileChanged, keystroke(' ok', 1, 16, 3)));
    await act(async () => {});

    // BOTH edits survive. Before the fix the first one was flushed away by the
    // sync effect and the model read `const a = 1; ok` — the second insert
    // applied to text the first had been deleted from.
    expect(stub.model.getValue()).toBe('const a = 1; // ok\n');

    // The flush itself: the sync effect must not have fired at all, because the
    // store agrees with the model rather than lagging it.
    expect(stub.model.setValue).not.toHaveBeenCalled();

    // The store learned the text AND the revision, in that one write.
    const file = useWorkspaceStore.getState().openFiles[FILE];
    expect(file.content).toBe('const a = 1; // ok\n');
    expect(file.revision).toBe(3);
    // A remote edit is somebody else's work, not our unsaved changes.
    expect(file.dirty).toBe(false);
  });

  it('still lets the sync effect correct a model that genuinely disagrees', async () => {
    await mount('const a = 1;\n');

    // A file:content reply — a NEW load of the file, not an edit — is the case
    // the sync effect exists for, and the fix must not have disabled it.
    act(() =>
      useWorkspaceStore.getState().setFileContent(FILE, 'const b = 2;\n', 9),
    );
    await act(async () => {});

    expect(stub.model.setValue).toHaveBeenCalledWith('const b = 2;\n');
  });
});

describe('applyTextEdits', () => {
  it('treats every range as an offset into the document before any edit', () => {
    // Both ranges are stated against `abcdef`. Applied left to right the second
    // would land in the wrong place; applied simultaneously they do not.
    expect(
      applyTextEdits('abcdef', [
        { start: { line: 1, column: 1 }, end: { line: 1, column: 2 }, text: 'XX' },
        { start: { line: 1, column: 5 }, end: { line: 1, column: 6 }, text: 'YY' },
      ]),
    ).toBe('XXbcdYYf');
  });

  it('addresses lines after the first correctly', () => {
    expect(
      applyTextEdits('one\ntwo\nthree', [
        { start: { line: 2, column: 1 }, end: { line: 2, column: 4 }, text: '2' },
      ]),
    ).toBe('one\n2\nthree');
  });

  it('clamps a position past the end of our copy instead of throwing', () => {
    expect(
      applyTextEdits('short', [
        { start: { line: 9, column: 9 }, end: { line: 9, column: 9 }, text: '!' },
      ]),
    ).toBe('short!');
  });
});
