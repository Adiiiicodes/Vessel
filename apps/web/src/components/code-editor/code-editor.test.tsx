/**
 * The remote-editing listeners — T079 defect 1.
 *
 * Monaco calls `onMount` AFTER the first render, so the effects that attach the
 * socket listeners used to run once with a null editor ref, return, and never
 * run again: a ref is not reactive. Everything looked fine — the editor
 * rendered, edits went OUT — and nothing anyone else typed ever came in.
 *
 * So the test that matters is not "does the handler work" but "is it attached
 * at all, once the editor exists". Monaco itself is replaced by a stub that
 * calls `onMount` the way the real one does; what is under test is this
 * component's wiring, not theirs.
 *
 * T081 added the second half of the same question: attached, and applied to
 * WHAT. A remote edit used to go through `editor.executeEdits`, which monaco
 * refuses outright on a read-only editor — the state of everyone who does not
 * hold the file's lock, which is to say every observer. It goes to the model
 * now, and the last case below is the one two browsers found.
 */
import { render, act, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ServerEvents,
  type CursorUpdateBroadcastPayload,
  type FileChangedPayload,
} from '@vessel/contract';

import { createFakeSocket } from '@/test/fake-socket';

import { CodeEditor } from './index';
import { updateCursor } from './service/cursor-service';

const stub = vi.hoisted(() => {
  const editor = {
    updateOptions: vi.fn(),
    executeEdits: vi.fn(),
    getValue: vi.fn(() => ''),
    // T086 registers a focus listener to decide which editor group is active.
    onDidFocusEditorWidget: vi.fn(() => ({ dispose: vi.fn() })),
  };
  // The open file's model. Remote edits land here, not on the editor.
  const model = { pushEditOperations: vi.fn() };
  class Range {
    constructor(
      readonly startLineNumber: number,
      readonly startColumn: number,
      readonly endLineNumber: number,
      readonly endColumn: number,
    ) {}
  }
  return { editor, model, monaco: { Range }, mounts: { count: 0 } };
});

// Only `getModel` is replaced. The registry's real disposal bookkeeping still
// runs, because this component retains and releases it on mount and unmount and
// a stub for that would test the stub.
vi.mock('./model-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./model-registry')>();
  return {
    ...actual,
    getModel: (path: string | null) =>
      path === 'src/app.ts' ? stub.model : undefined,
  };
});

// The real package fetches the whole of monaco-editor at runtime. As far as
// this component is concerned the contract is one `onMount(editor, monaco)`
// delivered after the first render, which is the part that matters here.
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
        stub.mounts.count += 1;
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

afterEach(() => {
  cleanup();
  stub.mounts.count = 0;
  vi.clearAllMocks();
});

const FILE = 'src/app.ts';
const REMOTE_EVENTS = [
  ServerEvents.FileContent,
  ServerEvents.FileChanged,
  ServerEvents.CursorUpdate,
  ServerEvents.SelectionUpdate,
  ServerEvents.PresenceLeft,
];

function remoteChange(): FileChangedPayload {
  return {
    path: FILE,
    revision: 4,
    edits: [
      { start: { line: 1, column: 1 }, end: { line: 1, column: 1 }, text: 'hello' },
    ],
    userId: 'u2',
    connectionId: 'c2',
  };
}

function renderEditor(socket: ReturnType<typeof createFakeSocket>) {
  return render(
    <CodeEditor
      groupId="left"
      monacoRef={vi.fn()}
      editorRef={vi.fn()}
      cursorPosition={vi.fn()}
      setCode={vi.fn()}
      socket={socket.socket}
      currentFile={FILE}
    />,
  );
}

describe('CodeEditor remote listeners', () => {
  it('attaches once the editor has mounted, exactly one handler each', () => {
    const fake = createFakeSocket();
    renderEditor(fake);

    expect(stub.mounts.count).toBe(1);
    for (const event of REMOTE_EVENTS) {
      expect(fake.handlerCount(event), `handlers for ${event}`).toBe(1);
    }
  });

  it('applies a remote edit to the open file’s model', () => {
    const fake = createFakeSocket();
    renderEditor(fake);

    act(() => fake.dispatch(ServerEvents.FileChanged, remoteChange()));

    expect(stub.model.pushEditOperations).toHaveBeenCalledTimes(1);
    const [before, edits] = stub.model.pushEditOperations.mock.calls[0] as [
      unknown,
      Array<{ text: string; range: { startLineNumber: number } }>,
    ];
    expect(before).toBeNull();
    expect(edits).toHaveLength(1);
    expect(edits[0].text).toBe('hello');
    expect(edits[0].range.startLineNumber).toBe(1);
    // And NOT through the editor, which is the thing that used to be true and
    // is the reason an observer never saw anybody else type.
    expect(stub.editor.executeEdits).not.toHaveBeenCalled();
  });

  it('applies a remote edit even when the editor is read-only', () => {
    // THE T081 REGRESSION. `readOnly` is set for exactly one reason: somebody
    // else holds this file's lock. `editor.executeEdits` returns false without
    // doing anything in that state ("read only editor cannot be modified"), so
    // the person watching — the only person who cannot type — was also the only
    // person who never saw a remote edit arrive. A model has no readOnly.
    const fake = createFakeSocket();
    render(
      <CodeEditor
        groupId="left"
        monacoRef={vi.fn()}
        editorRef={vi.fn()}
        cursorPosition={vi.fn()}
        setCode={vi.fn()}
        socket={fake.socket}
        currentFile={FILE}
        readOnly
      />,
    );

    act(() => fake.dispatch(ServerEvents.FileChanged, remoteChange()));

    expect(stub.editor.updateOptions).toHaveBeenCalledWith({ readOnly: true });
    expect(stub.model.pushEditOperations).toHaveBeenCalledTimes(1);
  });

  it('ignores an edit to a file that is not open', () => {
    const fake = createFakeSocket();
    renderEditor(fake);

    act(() =>
      fake.dispatch(ServerEvents.FileChanged, {
        path: 'src/other.ts',
        revision: 9,
        edits: [
          { start: { line: 1, column: 1 }, end: { line: 1, column: 1 }, text: 'x' },
        ],
        userId: 'u2',
        connectionId: 'c2',
      } satisfies FileChangedPayload),
    );

    expect(stub.model.pushEditOperations).not.toHaveBeenCalled();
  });

  it('draws a remote caret', () => {
    const fake = createFakeSocket();
    renderEditor(fake);

    act(() =>
      fake.dispatch(ServerEvents.CursorUpdate, {
        userId: 'u2',
        username: 'ada',
        connectionId: 'c2',
        path: FILE,
        position: { line: 3, column: 7 },
      } satisfies CursorUpdateBroadcastPayload),
    );

    expect(vi.mocked(updateCursor)).toHaveBeenCalledTimes(1);
    const [userId, cursor] = vi.mocked(updateCursor).mock.calls[0];
    expect(userId).toBe('u2');
    expect(cursor.slice(0, 2)).toEqual([3, 7]);
  });

  it('detaches every handler on unmount', () => {
    const fake = createFakeSocket();
    const view = renderEditor(fake);

    view.unmount();

    for (const event of REMOTE_EVENTS) {
      expect(fake.handlerCount(event), `handlers for ${event}`).toBe(0);
    }
  });
});
