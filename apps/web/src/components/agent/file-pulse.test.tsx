/**
 * THE AGENT WRITES A FILE, AND THE TAB SHOWING IT DOES THE RIGHT THING.
 *
 * Four behaviours, and three of them are refusals:
 *
 *   a CLEAN open file is re-read once, its caret is put back, and the lines
 *   that changed are highlighted;
 *   a DIRTY one is NOT read — `setFileContent` clears the dirty flag, which is
 *   what would let the editor's content-sync effect overwrite unsaved work with
 *   no gesture that could undo it — and gets a banner instead;
 *   a CLOSED path is not read either, it is patched into the explorer's tree;
 *   and nothing scrolls, ever.
 *
 * The socket is the house fake (`test/fake-socket`), so "one `file:read` was
 * sent" is a count of frames rather than a spy on a method. The editor is a
 * local stand-in rather than `test/fake-monaco`, because what this hook does to
 * an editor is exactly the three calls that fake does not have: save the view
 * state, restore it, and hang a decorations collection off it.
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';
import { useAgentStore, type FileWriteSignal } from '@/stores/agent';
import { useWorkspaceStore } from '@/stores/workspace';

import { changedLines, reloadAfterAgentChange, resetFilePulse, useAgentFilePulse } from './file-pulse';

const FILE = 'app/page.tsx';
const BEFORE = 'one\ntwo\nthree\nfour\n';
const AFTER = 'one\ntwo\nTWO AND A HALF\nthree\nfour\n';

// ── the editor, which really holds a view state ─────────────────────────────

interface Decoration {
  range: { from: number; to: number };
  cleared: boolean;
}

function createFakeEditor() {
  const decorations: Decoration[] = [];
  /** Where the caret is. The view state carries it, exactly as Monaco's does. */
  const view = { caret: { line: 1, column: 1 } };
  const editor = {
    saveViewState: vi.fn(() => ({ caret: { ...view.caret } })),
    restoreViewState: vi.fn((state: unknown) => {
      const parsed = state as { caret?: { line: number; column: number } };
      if (parsed?.caret) view.caret = { ...parsed.caret };
    }),
    createDecorationsCollection: vi.fn(
      (
        entries: Array<{
          range: { startLineNumber: number; endLineNumber: number };
        }>,
      ) => {
        const entry: Decoration = {
          range: {
            from: entries[0].range.startLineNumber,
            to: entries[0].range.endLineNumber,
          },
          cleared: false,
        };
        decorations.push(entry);
        return {
          clear: () => {
            entry.cleared = true;
          },
        };
      },
    ),
    // The two calls this hook must NEVER make: the agent's work does not take
    // the viewport away from the person reading it.
    revealLine: vi.fn(),
    revealRangeInCenter: vi.fn(),
  };
  return { editor, decorations, view };
}

const monaco = {
  Range: class {
    constructor(
      readonly startLineNumber: number,
      readonly startColumn: number,
      readonly endLineNumber: number,
      readonly endColumn: number,
    ) {}
  },
};

// ── the fixture ─────────────────────────────────────────────────────────────

let socket: FakeSocket;
let fake: ReturnType<typeof createFakeEditor>;

/** Queue a `file_write` the way `onFrame` does, and let the hook see it. */
function write(path: string, id: number): void {
  const signal: FileWriteSignal = { id, runId: 'run-1', path, at: Date.now() };
  act(() => {
    useAgentStore.setState((state) => ({
      writeSeq: id,
      fileWrites: [...state.fileWrites, signal],
    }));
  });
}

const reads = (): string[] =>
  socket.emitted
    .filter((e) => e.event === 'file:read')
    .map((e) => (e.payload as { path: string }).path);

beforeEach(() => {
  resetFilePulse();
  useAgentStore.getState().reset();
  useWorkspaceStore.getState().reset();
  socket = createFakeSocket();
  fake = createFakeEditor();

  const store = useWorkspaceStore.getState();
  store.setSocket(socket.socket);
  store.setEditorInstances(monaco as never, fake.editor as never, 'left');
  store.setFileTree('/app', [{ path: 'app', name: 'app', type: 'directory', children: [] }]);
  store.openFile(FILE, { content: BEFORE });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// ─────────────────────────────────────────────────────────────────────────────

describe('changedLines', () => {
  it('names the inserted band, in the NEW text', () => {
    expect(changedLines(BEFORE, AFTER)).toEqual({ from: 3, to: 3 });
  });

  it('spans from the first change to the last', () => {
    expect(changedLines('a\nb\nc\nd', 'a\nB\nc\nD')).toEqual({ from: 2, to: 4 });
  });

  it('points at the line a deletion happened at', () => {
    expect(changedLines('a\nb\nc', 'a\nc')).toEqual({ from: 2, to: 2 });
  });

  it('is null for identical text — the agent rewrote the same bytes', () => {
    expect(changedLines(BEFORE, BEFORE)).toBeNull();
  });
});

describe('useAgentFilePulse', () => {
  it('re-reads a clean open file ONCE, and pulses its tab', () => {
    renderHook(() => useAgentFilePulse());
    write(FILE, 1);

    expect(reads()).toEqual([FILE]);
    expect(useAgentStore.getState().pulses[FILE]).toBe(1);
    // Not stale: a clean file is refreshed in place and says nothing.
    expect(useAgentStore.getState().stale[FILE]).toBeUndefined();
  });

  it('puts the caret back, and highlights what changed, without scrolling', () => {
    renderHook(() => useAgentFilePulse());
    fake.view.caret = { line: 12, column: 4 };

    write(FILE, 1);
    expect(fake.editor.saveViewState).toHaveBeenCalledTimes(1);

    // `file:content` comes back — the real handler is `setFileContent`, which
    // is also what moves the model and therefore what loses the caret.
    act(() => {
      useWorkspaceStore.getState().setFileContent(FILE, AFTER, 4);
    });

    expect(fake.editor.restoreViewState).toHaveBeenCalledTimes(1);
    expect(fake.view.caret).toEqual({ line: 12, column: 4 });
    expect(fake.decorations).toHaveLength(1);
    expect(fake.decorations[0].range).toEqual({ from: 3, to: 3 });
    expect(fake.editor.revealLine).not.toHaveBeenCalled();
    expect(fake.editor.revealRangeInCenter).not.toHaveBeenCalled();
  });

  it('clears the highlight after the pulse, and not before', () => {
    vi.useFakeTimers();
    renderHook(() => useAgentFilePulse());
    write(FILE, 1);
    act(() => {
      useWorkspaceStore.getState().setFileContent(FILE, AFTER, 4);
    });

    expect(fake.decorations[0].cleared).toBe(false);
    act(() => {
      vi.advanceTimersByTime(2_500);
    });
    expect(fake.decorations[0].cleared).toBe(true);
    expect(useAgentStore.getState().pulses[FILE]).toBeUndefined();
  });

  it('DOES NOT CLOBBER A DIRTY TAB — it raises a banner instead', () => {
    renderHook(() => useAgentFilePulse());
    act(() => {
      useWorkspaceStore.getState().markFileDirty(FILE, true);
    });

    write(FILE, 1);

    // No read, so no `file:content`, so `setFileContent` never clears the
    // dirty flag, so the editor's content-sync effect never overwrites the
    // model. That chain is the whole reason this is a refusal and not a
    // preference.
    expect(reads()).toEqual([]);
    expect(fake.editor.saveViewState).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().openFiles[FILE].content).toBe(BEFORE);
    expect(useWorkspaceStore.getState().openFiles[FILE].dirty).toBe(true);

    expect(useAgentStore.getState().stale[FILE]).toMatchObject({ runId: 'run-1' });
    // The tab still pulses: it changed on disk whether or not we took it.
    expect(useAgentStore.getState().pulses[FILE]).toBe(1);
  });

  it('takes the agent version when the person asks for it', () => {
    renderHook(() => useAgentFilePulse());
    act(() => {
      useWorkspaceStore.getState().markFileDirty(FILE, true);
    });
    write(FILE, 1);

    act(() => {
      reloadAfterAgentChange(FILE);
    });

    expect(reads()).toEqual([FILE]);
    expect(useAgentStore.getState().stale[FILE]).toBeUndefined();
  });

  it('patches the explorer for a file that is not open, and reads nothing', () => {
    renderHook(() => useAgentFilePulse());
    write('app/footer.tsx', 1);

    expect(reads()).toEqual([]);
    const tree = useWorkspaceStore.getState().fileTree[0];
    expect(tree.children?.map((node) => node.path)).toEqual(['app/footer.tsx']);
  });

  it('asks once for a path written twice in the same batch', () => {
    renderHook(() => useAgentFilePulse());
    act(() => {
      useAgentStore.setState({
        writeSeq: 2,
        fileWrites: [
          { id: 1, runId: 'run-1', path: FILE, at: Date.now() },
          { id: 2, runId: 'run-1', path: FILE, at: Date.now() },
        ],
      });
    });

    expect(reads()).toEqual([FILE]);
  });

  it('handles each write exactly once, however often the queue grows', () => {
    // THE QUEUE IS DRAINED BY ID, NOT BY LENGTH. The effect re-runs on every
    // append — the array is a new reference each time — so a hook that walked
    // the whole list would ask for the first file three times over a turn that
    // wrote three files, and for the whole turn again on the next frame.
    renderHook(() => useAgentFilePulse());
    write(FILE, 1);
    write('app/footer.tsx', 2);
    write(FILE, 3);

    expect(reads()).toEqual([FILE, FILE]);
    expect(useAgentStore.getState().pulses[FILE]).toBe(3);
  });
});
