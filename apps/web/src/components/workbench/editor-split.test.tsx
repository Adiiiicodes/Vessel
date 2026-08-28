/**
 * The split view's UI — T086.
 *
 * Two things here are not statements about the reducer and cannot be checked
 * against it. The first is that a tab dragged from one strip and dropped on the
 * other actually moves — the HTML5 drag protocol, `dragstart` through `drop`,
 * with the payload surviving the trip. The second is the one that costs a user
 * their work if it is wrong: closing a tab in ONE group must not emit
 * `file:close`, because the hub would release the lock while the other half of
 * the split is still editing behind it.
 */

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';
import { useWorkspaceStore } from '@/stores/workspace';

import { EditorTabs } from './editor-tabs';
import { useDefaultCommands } from '@/commands/defaults';
import { useKeybindings } from '@/commands/keybindings';
import { resetCommands } from '@/commands/registry';

/**
 * The keybinding service, as a component.
 *
 * This file is the reason T090 exists. Mod+\ used to be a `keydown` listener
 * inside `EditorTabs`, and `renderBoth` mounts TWO of those — so there were two
 * listeners on `window` for one chord, which is the arrangement that made
 * Mod+W close two tabs and forced a `stopImmediatePropagation` into the strip.
 * The dispatcher is registered ONCE now however many strips are on screen,
 * which is what this probe stands for.
 */
function Keys() {
  useDefaultCommands(() => {});
  useKeybindings();
  return null;
}

const A = 'src/a.ts';
const B = 'src/b.css';

const s = () => useWorkspaceStore.getState();

function seed(): FakeSocket {
  const socket = createFakeSocket();
  act(() => {
    s().setSocket(socket.socket);
    s().setIdentity({ userId: 'u1', username: 'me' }, 'c-me');
    s().openFile(A);
    s().openFile(B);
    s().setActivePath(A);
  });
  return socket;
}

/** Both strips, so a drag has somewhere to land. */
function renderBoth() {
  return render(
    <>
      <Keys />
      <EditorTabs groupId="left" />
      <EditorTabs groupId="right" />
    </>,
  );
}

const strip = (container: HTMLElement, group: 'left' | 'right') =>
  container.querySelector<HTMLElement>(
    `[data-testid="editor-tabs"][data-group="${group}"]`,
  )!;

const tab = (container: HTMLElement, group: 'left' | 'right', path: string) =>
  container.querySelector<HTMLElement>(
    `[data-testid="tab-${path}"][data-group="${group}"]`,
  );

const closeButton = (container: HTMLElement, group: 'left' | 'right', path: string) =>
  container.querySelector<HTMLElement>(
    `[data-testid="tab-close-${path}"][data-group="${group}"]`,
  )!;

/** A DataTransfer stand-in — jsdom does not construct one for a synthetic event. */
function dataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: '',
    dropEffect: '',
    setData: (type: string, value: string) => void store.set(type, value),
    getData: (type: string) => store.get(type) ?? '',
    setDragImage: () => {},
  };
}

const closedPaths = (socket: FakeSocket) =>
  socket.emitted
    .filter((e) => e.event === 'file:close')
    .map((e) => (e.payload as { path: string }).path);

beforeEach(() => useWorkspaceStore.getState().reset());
afterEach(() => {
  cleanup();
  resetCommands();
});

describe('the split action', () => {
  it('the tab bar button opens the active file in the other group', () => {
    seed();
    const { container } = renderBoth();

    fireEvent.click(container.querySelector('[data-testid="editor-split-left"]')!);

    expect(s().groupOrder).toEqual(['left', 'right']);
    expect(tab(container, 'right', A)).not.toBeNull();
    // …and the original tab is still there. A split is not a move.
    expect(tab(container, 'left', A)).not.toBeNull();
  });

  it('the tab context menu splits the tab it was opened on, not the active one', () => {
    seed();
    const { container, getByTestId } = renderBoth();

    fireEvent.contextMenu(tab(container, 'left', B)!);
    fireEvent.click(getByTestId('tab-menu-split'));

    expect(s().groups.right.openOrder).toEqual([B]);
    expect(s().activeGroupId).toBe('right');
  });

  it('offers the split button only while there is one group', () => {
    seed();
    const { container } = renderBoth();

    expect(container.querySelector('[data-testid="editor-split-left"]')).not.toBeNull();
    act(() => s().splitEditor());
    expect(container.querySelector('[data-testid="editor-split-left"]')).toBeNull();
  });

  it('Ctrl+\\ splits the active group', () => {
    seed();
    renderBoth();

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true });

    expect(s().groupOrder).toEqual(['left', 'right']);
    expect(s().groups.right.openOrder).toEqual([A]);
  });
});

describe('dragging a tab between groups', () => {
  it('moves it, and collapses the group it left when that was its last tab', () => {
    seed();
    act(() => s().splitEditor(B)); // right: [B]
    const { container } = renderBoth();

    const transfer = dataTransfer();
    fireEvent.dragStart(tab(container, 'right', B)!, { dataTransfer: transfer });
    fireEvent.drop(strip(container, 'left'), { dataTransfer: transfer });

    expect(s().groups.left.openOrder).toEqual([A, B]);
    expect(s().groupOrder).toEqual(['left']);
  });

  it('drops at the position of the tab it was dropped on', () => {
    seed();
    act(() => {
      s().openFile('c.md');
      s().splitEditor('c.md'); // right: [c.md]
    });
    const { container } = renderBoth();

    const transfer = dataTransfer();
    fireEvent.dragStart(tab(container, 'left', B)!, { dataTransfer: transfer });
    fireEvent.dragOver(tab(container, 'right', 'c.md')!, { dataTransfer: transfer });
    fireEvent.drop(tab(container, 'right', 'c.md')!, { dataTransfer: transfer });

    expect(s().groups.right.openOrder).toEqual([B, 'c.md']);
    // `c.md` was SPLIT into the right group, not moved, so the left still has
    // its own tab for it — that is the point of a split.
    expect(s().groups.left.openOrder).toEqual([A, 'c.md']);
  });

  it('carries the payload in the dataTransfer too, for a drag the module variable missed', () => {
    seed();
    act(() => s().splitEditor(B));
    const { container } = renderBoth();

    const transfer = dataTransfer();
    fireEvent.dragStart(tab(container, 'left', A)!, { dataTransfer: transfer });
    expect(JSON.parse(transfer.getData('application/vessel-editor-tab'))).toEqual({
      path: A,
      from: 'left',
    });
    expect(transfer.getData('text/plain')).toBe(A);
  });
});

describe('a lock is per file, not per tab', () => {
  it('closing one of two groups showing a file does NOT release the lock', () => {
    const socket = seed();
    act(() => s().splitEditor(A)); // A is open on both sides
    const { container } = renderBoth();

    fireEvent.click(closeButton(container, 'right', A));

    expect(closedPaths(socket)).toEqual([]);
    expect(s().openFiles[A]).toBeDefined();
  });

  it('closing the last group showing it releases the lock exactly once', () => {
    const socket = seed();
    act(() => s().splitEditor(A));
    const { container } = renderBoth();

    fireEvent.click(closeButton(container, 'right', A));
    fireEvent.click(closeButton(container, 'left', A));

    expect(closedPaths(socket)).toEqual([A]);
    expect(s().openFiles[A]).toBeUndefined();
  });
});

describe('the tab bar is scoped to its group', () => {
  it('shows only its own tabs and its own active marker', () => {
    seed();
    act(() => s().splitEditor(B)); // right: [B]
    const { container } = renderBoth();

    expect(tab(container, 'left', A)).not.toBeNull();
    expect(tab(container, 'left', B)).not.toBeNull();
    expect(tab(container, 'right', A)).toBeNull();
    expect(tab(container, 'right', B)!.getAttribute('aria-selected')).toBe('true');
    expect(tab(container, 'left', B)!.getAttribute('aria-selected')).toBe('false');
  });

  it('Close All in one group leaves the other group alone', () => {
    const socket = seed();
    act(() => s().splitEditor(A));
    const { container, getByTestId } = renderBoth();

    fireEvent.contextMenu(tab(container, 'left', A)!);
    fireEvent.click(getByTestId('tab-menu-close-all'));

    expect(s().groups.left.openOrder).toEqual([]);
    expect(s().groups.right.openOrder).toEqual([A]);
    // B was only ever on the left, so its lock goes back; A is still on screen.
    expect(closedPaths(socket)).toEqual([B]);
  });
});
