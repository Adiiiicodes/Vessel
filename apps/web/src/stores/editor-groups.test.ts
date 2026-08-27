/**
 * The editor-group reducer — T086.
 *
 * The invariant every one of these guards is the same: `openFiles` is keyed by
 * PATH and holds what is true of a file, the GROUPS hold where it is shown, and
 * `openOrder` / `activePath` are projections of the groups rather than a second
 * copy of them. Get that wrong in either direction and the two bugs are the
 * ones this file is mostly about — a model freed while a group is still showing
 * it, and a lock released while the other half of a split is still editing.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { useWorkspaceStore } from './workspace';

const A = 'src/a.ts';
const B = 'src/b.css';
const C = 'README.md';

const s = () => useWorkspaceStore.getState();

beforeEach(() => useWorkspaceStore.getState().reset());

describe('the initial shape', () => {
  it('starts with one group, and it is the active one', () => {
    expect(s().groupOrder).toEqual(['left']);
    expect(s().activeGroupId).toBe('left');
    expect(s().groups.left.openOrder).toEqual([]);
    expect(s().groups.right.openOrder).toEqual([]);
  });

  it('opens files into the active group', () => {
    s().openFile(A);
    s().openFile(B);

    expect(s().groups.left.openOrder).toEqual([A, B]);
    expect(s().groups.right.openOrder).toEqual([]);
    expect(s().activePath).toBe(B);
    expect(s().openOrder).toEqual([A, B]);
  });
});

describe('splitting', () => {
  it('shows the active file in the other group and focuses it, keeping the original tab', () => {
    s().openFile(A);
    s().openFile(B);
    s().splitEditor();

    expect(s().groupOrder).toEqual(['left', 'right']);
    expect(s().activeGroupId).toBe('right');
    // The tab is not MOVED — a split is for reading two places at once, and
    // half of those are two places in the same file.
    expect(s().groups.left.openOrder).toEqual([A, B]);
    expect(s().groups.right.openOrder).toEqual([B]);
    expect(s().activePath).toBe(B);
  });

  it('splits the file it is given rather than the active one', () => {
    s().openFile(A);
    s().openFile(B);
    s().splitEditor(A);

    expect(s().groups.right.openOrder).toEqual([A]);
    expect(s().groups.right.activePath).toBe(A);
    expect(s().groups.left.activePath).toBe(B);
  });

  it('is a no-op with nothing open, rather than creating an empty column', () => {
    s().splitEditor();
    expect(s().groupOrder).toEqual(['left']);
  });

  it('splits back the other way from the right group', () => {
    s().openFile(A);
    s().splitEditor(); // right holds A, right is active
    s().openFile(C); // …into the right group
    s().splitEditor(C);

    expect(s().activeGroupId).toBe('left');
    expect(s().groups.left.openOrder).toEqual([A, C]);
  });
});

describe('one file, two groups', () => {
  it('is ONE record and one entry in openOrder', () => {
    s().openFile(A);
    s().splitEditor();

    expect(Object.keys(s().openFiles)).toEqual([A]);
    // The union, deduped. `reconcile()` frees models against this, so a file in
    // both groups appearing twice would be harmless and appearing zero times
    // would dispose a model that is on screen.
    expect(s().openOrder).toEqual([A]);
  });

  it('keeps a separate view state per group', () => {
    s().openFile(A);
    s().splitEditor();

    s().setFileViewState('left', A, { cursor: 1 });
    s().setFileViewState('right', A, { cursor: 90 });

    expect(s().groups.left.viewStates[A]).toEqual({ cursor: 1 });
    expect(s().groups.right.viewStates[A]).toEqual({ cursor: 90 });
  });

  it('refuses a view state for a file that group does not have open', () => {
    s().openFile(A);
    const before = s().groups.right;
    s().setFileViewState('right', A, { cursor: 5 });
    expect(s().groups.right).toBe(before);
  });

  it('shares dirty state, because it is one buffer', () => {
    s().openFile(A);
    s().splitEditor();
    s().markFileDirty(A, true);

    expect(s().openFiles[A].dirty).toBe(true);
  });
});

describe('closing', () => {
  it('closing in ONE group keeps the file open, and keeps its record', () => {
    s().openFile(A);
    s().splitEditor();
    s().closeFile(A, 'right');

    expect(s().openFiles[A]).toBeDefined();
    expect(s().openOrder).toEqual([A]);
    expect(s().groups.left.openOrder).toEqual([A]);
  });

  it('closing the LAST group showing a file drops the record', () => {
    s().openFile(A);
    s().splitEditor();
    s().closeFile(A, 'right');
    s().closeFile(A, 'left');

    expect(s().openFiles[A]).toBeUndefined();
    expect(s().openOrder).toEqual([]);
  });

  it('closing with no group named closes it everywhere — which is what file:deleted means', () => {
    s().openFile(A);
    s().splitEditor();
    s().closeFile(A);

    expect(s().openFiles[A]).toBeUndefined();
    expect(s().groups.left.openOrder).toEqual([]);
    expect(s().groups.right.openOrder).toEqual([]);
  });

  it('collapses a group when its last tab closes, and the survivor takes over', () => {
    s().openFile(A);
    s().openFile(B);
    s().splitEditor(B); // right: [B], active
    s().closeFile(B, 'right');

    expect(s().groupOrder).toEqual(['left']);
    expect(s().activeGroupId).toBe('left');
    expect(s().activePath).toBe(B);
    // B is still open on the left, so its record and its model survive.
    expect(s().openFiles[B]).toBeDefined();
  });

  it('collapses the LEFT group too, leaving the right one full width', () => {
    s().openFile(A);
    s().splitEditor();
    s().closeFile(A, 'left');

    expect(s().groupOrder).toEqual(['right']);
    expect(s().activeGroupId).toBe('right');
    expect(s().activePath).toBe(A);
  });

  it('never leaves zero groups', () => {
    s().openFile(A);
    s().splitEditor();
    s().closeFile(A);

    expect(s().groupOrder).toEqual(['left']);
    expect(s().activeGroupId).toBe('left');
    expect(s().activePath).toBeNull();
  });

  it('focuses the neighbour within the group, not the first tab', () => {
    s().openFile(A);
    s().openFile(B);
    s().openFile(C);
    s().setActivePath(B);
    s().closeFile(B, 'left');

    expect(s().activePath).toBe(C);
  });
});

describe('moving a tab', () => {
  it('moves it across and leaves the source without it', () => {
    s().openFile(A);
    s().openFile(B);
    s().splitEditor(B); // right: [B]
    s().moveTab(A, 'left', 'right');

    expect(s().groups.left.openOrder).toEqual([B]);
    expect(s().groups.right.openOrder).toEqual([B, A]);
    expect(s().activeGroupId).toBe('right');
    expect(s().activePath).toBe(A);
  });

  it('drops it at the index it was dropped on', () => {
    s().openFile(A);
    s().openFile(B);
    s().openFile(C);
    s().splitEditor(C); // right: [C]
    s().moveTab(A, 'left', 'right', 0);

    expect(s().groups.right.openOrder).toEqual([A, C]);
  });

  it('carries the view state across with it', () => {
    s().openFile(A);
    s().openFile(B);
    s().setFileViewState('left', A, { cursor: 42 });
    s().splitEditor(B);
    s().moveTab(A, 'left', 'right');

    expect(s().groups.right.viewStates[A]).toEqual({ cursor: 42 });
    expect(s().groups.left.viewStates[A]).toBeUndefined();
  });

  it('reorders within one group without losing the view state', () => {
    s().openFile(A);
    s().openFile(B);
    s().openFile(C);
    s().setFileViewState('left', C, { cursor: 7 });
    s().moveTab(C, 'left', 'left', 0);

    expect(s().groups.left.openOrder).toEqual([C, A, B]);
    expect(s().groups.left.viewStates[C]).toEqual({ cursor: 7 });
  });

  it('collapses the source group when the moved tab was its last', () => {
    s().openFile(A);
    s().openFile(B);
    s().splitEditor(B); // right: [B]
    s().moveTab(B, 'right', 'left');

    expect(s().groupOrder).toEqual(['left']);
    expect(s().activeGroupId).toBe('left');
    expect(s().groups.left.openOrder).toEqual([A, B]);
  });

  it('ignores a move of a tab the source group does not have', () => {
    s().openFile(A);
    const before = s().groups;
    s().moveTab(B, 'left', 'right');
    expect(s().groups).toBe(before);
  });
});

describe('which group is active', () => {
  it('decides what activePath means', () => {
    s().openFile(A);
    s().openFile(B);
    s().splitEditor(A); // right: [A], active

    expect(s().activePath).toBe(A);
    s().setActiveGroup('left');
    expect(s().activePath).toBe(B);
  });

  it('decides which editor instance `editor` is', () => {
    const left = { id: 'left-editor' } as never;
    const right = { id: 'right-editor' } as never;
    const monaco = {} as never;

    s().openFile(A);
    s().splitEditor();
    s().setEditorInstances(monaco, left, 'left');
    s().setEditorInstances(monaco, right, 'right');

    expect(s().activeGroupId).toBe('right');
    expect(s().editor).toBe(right);
    s().setActiveGroup('left');
    expect(s().editor).toBe(left);
  });

  it('refuses to activate a group that is not on screen', () => {
    s().openFile(A);
    s().setActiveGroup('right');
    expect(s().activeGroupId).toBe('left');
  });
});

describe('a rename reaches both groups', () => {
  it('remaps tab order, active tab and view states', () => {
    s().openFile('src/old/a.ts');
    s().splitEditor();
    s().setFileViewState('left', 'src/old/a.ts', { cursor: 3 });
    s().setFileViewState('right', 'src/old/a.ts', { cursor: 9 });

    s().renameOpenFile('src/old', 'src/new');

    expect(s().groups.left.openOrder).toEqual(['src/new/a.ts']);
    expect(s().groups.right.openOrder).toEqual(['src/new/a.ts']);
    expect(s().groups.right.activePath).toBe('src/new/a.ts');
    expect(s().groups.left.viewStates['src/new/a.ts']).toEqual({ cursor: 3 });
    expect(s().groups.right.viewStates['src/new/a.ts']).toEqual({ cursor: 9 });
    expect(s().openOrder).toEqual(['src/new/a.ts']);
  });
});

describe('reset', () => {
  it('puts the split away with everything else', () => {
    s().openFile(A);
    s().splitEditor();
    s().reset();

    expect(s().groupOrder).toEqual(['left']);
    expect(s().activeGroupId).toBe('left');
    expect(s().groups.right.openOrder).toEqual([]);
    expect(s().openOrder).toEqual([]);
  });
});
