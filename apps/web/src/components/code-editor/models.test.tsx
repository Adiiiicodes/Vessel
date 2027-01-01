/**
 * One model per open file — T085.
 *
 * An earlier version kept ONE Monaco model and called `setValue` on it for every file
 * open, so a second open destroyed the first file's text, undo stack and
 * cursor. Those are statements about object IDENTITY and about state surviving
 * a detach, which is why `@/test/fake-monaco` keeps a real model registry and a
 * real cursor rather than a pile of `vi.fn()`s.
 *
 * `editor-service` is NOT mocked here. Ctrl+S is a Monaco action registered
 * through `editor.addAction`, and a test that mocked the module registering it
 * could not check that the chord is bound or that running it emits the
 * contract's frame — which is the whole of requirement 3.
 */

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeSocket } from '@/test/fake-socket';
import type { FakeMonaco } from '@/test/fake-monaco';
import { useWorkspaceStore } from '@/stores/workspace';

const holder = vi.hoisted(() => ({
  fake: null as unknown as FakeMonaco,
  onChange: null as null | ((value: string) => void),
}));

vi.mock('@monaco-editor/react', async () => {
  const { useEffect, useRef } = await import('react');
  const { createFakeMonaco } = await import('@/test/fake-monaco');
  return {
    default: function MockEditor(props: {
      onMount?: (e: unknown, m: unknown) => void;
      onChange?: (value: string, ev: unknown) => void;
    }) {
      const mounted = useRef(false);
      holder.onChange = (value: string) => props.onChange?.(value, { changes: [] });
      useEffect(() => {
        if (mounted.current) return;
        mounted.current = true;
        holder.fake = createFakeMonaco();
        props.onMount?.(holder.fake.editor, holder.fake.monaco);
      });
      return <div data-testid="monaco" />;
    },
  };
});

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }));
vi.mock('@/components/ai/AISuggestions', () => ({ AISuggestions: () => null }));
vi.mock('./service/cursor-service', () => ({
  updateCursor: vi.fn(),
  removeCursor: vi.fn(),
}));

import { EditorPanel } from '@/components/workbench/editor-panel';
import { disposeAll, getModel, modelCount } from './model-registry';

const A = 'src/a.ts';
const B = 'src/b.css';

function seed() {
  const socket = createFakeSocket();
  act(() => {
    const s = useWorkspaceStore.getState();
    s.setSocket(socket.socket);
    s.setIdentity({ userId: 'u1', username: 'me' }, 'c-me');
    s.openFile(A);
    s.setFileContent(A, 'const a = 1;\n', 3);
    s.openFile(B);
    s.setFileContent(B, 'body { margin: 0 }\n', 1);
    s.setActivePath(A);
  });
  return socket;
}

const activate = (path: string) =>
  act(() => useWorkspaceStore.getState().setActivePath(path));

beforeEach(() => {
  useWorkspaceStore.getState().reset();
  disposeAll();
});

afterEach(() => {
  cleanup();
  disposeAll();
  vi.restoreAllMocks();
});

describe('per-file models', () => {
  it('gives each file its own model, at a URI Monaco can resolve imports against', () => {
    seed();
    render(<EditorPanel />);

    const modelA = getModel(A);
    expect(modelA).toBeDefined();
    expect(modelA?.uri.path).toBe('/app/src/a.ts');
    expect(modelA?.getValue()).toBe('const a = 1;\n');
    expect(modelA?.getLanguageId()).toBe('typescript');

    activate(B);

    const modelB = getModel(B);
    expect(modelB?.uri.path).toBe('/app/src/b.css');
    expect(modelB?.getLanguageId()).toBe('css');
    expect(modelB).not.toBe(modelA);
    expect(holder.fake.editor.getModel()).toBe(modelB);
  });

  it('RETAINS the model across a tab switch — the same object comes back', () => {
    seed();
    render(<EditorPanel />);

    const first = getModel(A);
    activate(B);
    activate(A);

    expect(getModel(A)).toBe(first);
    expect(first?.isDisposed()).toBe(false);
    expect(holder.fake.editor.getModel()).toBe(first);
    // Two files open, two models. An earlier version had one.
    expect(modelCount()).toBe(2);
  });

  it('restores the cursor and scroll position of the tab you return to', () => {
    seed();
    render(<EditorPanel />);
    const editor = holder.fake.editor;

    // Read a while into a.ts…
    editor.cursor = { line: 42, column: 7 };
    editor.scroll = 900;

    activate(B);
    // …the other tab starts where it was, not where a.ts was.
    editor.cursor = { line: 2, column: 1 };
    editor.scroll = 0;

    activate(A);

    expect(editor.cursor).toEqual({ line: 42, column: 7 });
    expect(editor.scroll).toBe(900);
  });

  it('disposes the model when the tab closes, and only that one', () => {
    seed();
    render(<EditorPanel />);
    const modelA = getModel(A);
    const modelB = (activate(B), getModel(B));
    activate(A);

    act(() => useWorkspaceStore.getState().closeFile(B));

    expect(modelB?.isDisposed()).toBe(true);
    expect(getModel(B)).toBeUndefined();
    expect(modelA?.isDisposed()).toBe(false);
    expect(modelCount()).toBe(1);
  });

  it('detaches rather than holding a disposed model when the last tab closes', () => {
    seed();
    render(<EditorPanel />);

    act(() => {
      useWorkspaceStore.getState().closeFile(A);
      useWorkspaceStore.getState().closeFile(B);
    });

    expect(holder.fake.editor.getModel()).toBeNull();
    expect(modelCount()).toBe(0);
  });

  it('does not overwrite a dirty buffer when the server sends content', () => {
    seed();
    render(<EditorPanel />);

    act(() => holder.onChange?.('const a = 2; // mine\n'));
    expect(useWorkspaceStore.getState().openFiles[A].dirty).toBe(true);
    getModel(A)?.setValue('const a = 2; // mine\n');

    // A `file:changed` from someone else lands as a new baseline.
    act(() => useWorkspaceStore.getState().setFileRevision(A, 4));

    expect(getModel(A)?.getValue()).toBe('const a = 2; // mine\n');
  });
});

describe('a file someone else holds', () => {
  it('is read-only, with a banner, and does NOT unmount Monaco', () => {
    seed();
    render(<EditorPanel />);
    const editorBefore = holder.fake.editor;

    act(() =>
      useWorkspaceStore
        .getState()
        .setFileLockedBy(A, { userId: 'u2', username: 'ada' }),
    );

    expect(holder.fake.editor.options.readOnly).toBe(true);
    expect(screen.getByTestId('file-locked-banner').textContent).toContain('ada');
    // The same editor instance, still mounted. An earlier version replaced <CodeEditor/>
    // with a full-screen overlay, which unmounted Monaco and re-registered all
    // sixty monaco-themes themes when the overlay was dismissed.
    expect(screen.getByTestId('monaco')).not.toBeNull();
    expect(holder.fake.editor).toBe(editorBefore);

    act(() => useWorkspaceStore.getState().setFileLockedBy(A, null));
    expect(holder.fake.editor.options.readOnly).toBe(false);
    expect(screen.queryByTestId('file-locked-banner')).toBeNull();
    expect(holder.fake.editor).toBe(editorBefore);
  });
});

describe('Ctrl/Cmd+S', () => {
  it('is bound to exactly one action, and it is a workspace save', () => {
    const socket = seed();
    render(<EditorPanel />);

    const action = holder.fake.editor.actions.get('save-file');
    expect(action).toBeDefined();
    // CtrlCmd | KeyS, from the fake namespace's constants.
    expect(action?.keybindings).toEqual([2048 | 49]);

    // The download the toolbar's second Ctrl+S handler used to perform.
    const createObjectURL = vi.fn(() => 'blob:x');
    vi.stubGlobal('URL', { ...URL, createObjectURL });
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click');

    getModel(A)?.setValue('const a = 99;\n');
    act(() => action!.run());

    const writes = socket.emitted.filter((e) => e.event === 'file:write');
    expect(writes).toHaveLength(1);
    expect(writes[0].payload).toEqual({ path: A, content: 'const a = 99;\n' });

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(anchorClick).not.toHaveBeenCalled();
  });

  it('sends the MODEL of the active tab, not the one that was open at mount', () => {
    const socket = seed();
    render(<EditorPanel />);
    activate(B);

    getModel(B)?.setValue('body { margin: 1px }\n');
    act(() => holder.fake.editor.actions.get('save-file')!.run());

    const write = socket.emitted.filter((e) => e.event === 'file:write').at(-1);
    expect(write?.payload).toEqual({ path: B, content: 'body { margin: 1px }\n' });
  });

  it('refuses to save a file someone else holds', () => {
    const socket = seed();
    render(<EditorPanel />);

    act(() =>
      useWorkspaceStore
        .getState()
        .setFileLockedBy(A, { userId: 'u2', username: 'ada' }),
    );
    act(() => holder.fake.editor.actions.get('save-file')!.run());

    expect(socket.emitted.filter((e) => e.event === 'file:write')).toHaveLength(0);
  });

  it('moves the dirty baseline so the save is not undone by its own broadcast', () => {
    seed();
    render(<EditorPanel />);

    act(() => holder.onChange?.('const a = 7;\n'));
    getModel(A)?.setValue('const a = 7;\n');
    expect(useWorkspaceStore.getState().openFiles[A].dirty).toBe(true);

    act(() => holder.fake.editor.actions.get('save-file')!.run());

    // Dirty stays true until `file:written` acknowledges it…
    expect(useWorkspaceStore.getState().openFiles[A].dirty).toBe(true);
    // …but the baseline has moved, so the content-sync effect has nothing to
    // "fix" and the editor does not revert to the pre-save text.
    expect(useWorkspaceStore.getState().openFiles[A].content).toBe('const a = 7;\n');

    act(() => useWorkspaceStore.getState().markFileDirty(A, false));
    expect(getModel(A)?.getValue()).toBe('const a = 7;\n');
  });
});
