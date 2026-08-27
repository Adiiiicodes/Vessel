/**
 * The store's own behaviour — the parts that are decisions, not plumbing.
 *
 * Three things are worth a test here and the rest is `set({ x })`:
 *
 *   1. THE IDENTITY GUARDS. Several actions return the state unchanged when
 *      nothing actually changed. That is not an optimisation, it is the
 *      contract every panel's subscription depends on: `markFileDirty(path,
 *      true)` on an already-dirty file must not replace the object, or the tab
 *      bar re-renders on every keystroke.
 *   2. PATH ALGEBRA. Rename and delete have to move or drop everything UNDER a
 *      directory without touching a sibling whose name merely starts the same
 *      way — `src/app` vs `src/apparel`.
 *   3. CLOSING THE ACTIVE TAB. Which tab gets focus afterwards is a decision.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import type { FileLock } from '@vessel/contract';

import { useWorkspaceStore } from './workspace';

function lock(path: string, userId = 'u2', username = 'ada'): FileLock {
  return {
    path,
    lockedBy: { userId, username },
    connectionId: `c-${userId}`,
    acquiredAt: 1,
  };
}

beforeEach(() => {
  useWorkspaceStore.getState().reset();
});

describe('open files', () => {
  it('opens a tab with the language derived from the path and makes it active', () => {
    const s = useWorkspaceStore.getState();
    s.openFile('src/app.ts');

    const state = useWorkspaceStore.getState();
    expect(state.openOrder).toEqual(['src/app.ts']);
    expect(state.activePath).toBe('src/app.ts');
    expect(state.openFiles['src/app.ts'].language).toBe('typescript');
    expect(state.openFiles['src/app.ts'].dirty).toBe(false);
  });

  it('re-opening an open file focuses it without duplicating the tab', () => {
    const s = useWorkspaceStore.getState();
    s.openFile('a.ts');
    s.openFile('b.ts');
    s.openFile('a.ts');

    const state = useWorkspaceStore.getState();
    expect(state.openOrder).toEqual(['a.ts', 'b.ts']);
    expect(state.activePath).toBe('a.ts');
  });

  it('focuses the NEIGHBOUR when the active tab closes', () => {
    const s = useWorkspaceStore.getState();
    s.openFile('a.ts');
    s.openFile('b.ts');
    s.openFile('c.ts');
    s.setActivePath('b.ts');

    useWorkspaceStore.getState().closeFile('b.ts');
    expect(useWorkspaceStore.getState().activePath).toBe('c.ts');

    // …and the one to its left when it was last.
    useWorkspaceStore.getState().closeFile('c.ts');
    expect(useWorkspaceStore.getState().activePath).toBe('a.ts');

    useWorkspaceStore.getState().closeFile('a.ts');
    expect(useWorkspaceStore.getState().activePath).toBeNull();
  });

  it('leaves the record ALONE when dirty is set to the value it already has', () => {
    const s = useWorkspaceStore.getState();
    s.openFile('a.ts');
    s.markFileDirty('a.ts', true);
    const before = useWorkspaceStore.getState().openFiles['a.ts'];

    useWorkspaceStore.getState().markFileDirty('a.ts', true);

    // Reference equality, not deep equality: a new object here is a re-render
    // of the tab bar for every keystroke in an already-dirty file.
    expect(useWorkspaceStore.getState().openFiles['a.ts']).toBe(before);
  });

  it('a save acknowledgement is what clears dirty', () => {
    const s = useWorkspaceStore.getState();
    s.openFile('a.ts');
    s.setFileContent('a.ts', 'one', 3);
    s.markFileDirty('a.ts', true);

    useWorkspaceStore.getState().setFileRevision('a.ts', 4);
    useWorkspaceStore.getState().markFileDirty('a.ts', false);

    const file = useWorkspaceStore.getState().openFiles['a.ts'];
    expect(file.dirty).toBe(false);
    expect(file.revision).toBe(4);
  });
});

describe('path algebra', () => {
  it('renames a directory and everything under it, and nothing beside it', () => {
    const s = useWorkspaceStore.getState();
    s.openFile('src/app/page.tsx');
    s.openFile('src/apparel.ts');
    s.setLocks([lock('src/app/page.tsx'), lock('src/apparel.ts')]);

    useWorkspaceStore.getState().renameOpenFile('src/app', 'src/web');
    useWorkspaceStore.getState().renameLocks('src/app', 'src/web');

    const state = useWorkspaceStore.getState();
    expect(Object.keys(state.openFiles).sort()).toEqual([
      'src/apparel.ts',
      'src/web/page.tsx',
    ]);
    expect(Object.keys(state.locks).sort()).toEqual([
      'src/apparel.ts',
      'src/web/page.tsx',
    ]);
    expect(state.locks['src/web/page.tsx'].path).toBe('src/web/page.tsx');
  });

  it('drops the locks under a deleted directory only', () => {
    const s = useWorkspaceStore.getState();
    s.setLocks([lock('src/app/page.tsx'), lock('src/apparel.ts'), lock('src/app')]);

    useWorkspaceStore.getState().dropLocksUnder('src/app');

    expect(Object.keys(useWorkspaceStore.getState().locks)).toEqual(['src/apparel.ts']);
  });
});

describe('terminals', () => {
  it('coalesces consecutive chunks on the same stream into one line', () => {
    const s = useWorkspaceStore.getState();
    s.ensureTerminal('main');
    s.appendTerminalOutput('main', 'stdout', 'hel', 0);
    s.appendTerminalOutput('main', 'stdout', 'lo\n', 1);
    s.appendTerminalOutput('main', 'stderr', 'boom\n', 2);

    const lines = useWorkspaceStore.getState().terminals.main.lines;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ stream: 'stdout', data: 'hello\n', seq: 1 });
    expect(lines[1]).toMatchObject({ stream: 'stderr', data: 'boom\n', seq: 2 });
  });

  it('keeps exit code 0 distinct from "nothing has run"', () => {
    const s = useWorkspaceStore.getState();
    s.ensureTerminal('main');
    expect(useWorkspaceStore.getState().terminals.main.exitCode).toBeNull();

    useWorkspaceStore.getState().setTerminalExit('main', 0);
    expect(useWorkspaceStore.getState().terminals.main.exitCode).toBe(0);
  });

  it('does NOT touch the openFiles slice when output arrives', () => {
    const s = useWorkspaceStore.getState();
    s.openFile('a.ts');
    s.ensureTerminal('main');
    const files = useWorkspaceStore.getState().openFiles;
    const locks = useWorkspaceStore.getState().locks;
    const participants = useWorkspaceStore.getState().participants;

    for (let i = 0; i < 50; i += 1) {
      useWorkspaceStore.getState().appendTerminalOutput('main', 'stdout', `${i}\n`, i);
    }

    const after = useWorkspaceStore.getState();
    expect(after.openFiles).toBe(files);
    expect(after.locks).toBe(locks);
    expect(after.participants).toBe(participants);
    expect(after.terminals.main.lines[0].data).toContain('49');
  });
});

describe('notepad versioning', () => {
  it('ignores a straggler older than the version it holds', () => {
    const s = useWorkspaceStore.getState();
    s.setNotepad('new', 5);
    s.setNotepad('old', 4);

    expect(useWorkspaceStore.getState().notepadContent).toBe('new');
    expect(useWorkspaceStore.getState().notepadVersion).toBe(5);
  });
});
