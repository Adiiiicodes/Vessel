/**
 * The tab bar — T085.
 *
 * Every close path has to do the SAME two things: drop the tab from the store
 * and tell the hub to release the lock (`file:close`). There are four of them —
 * the ×, the middle button, the context menu and the keyboard — and a close
 * that forgets the emit leaves a file locked for everybody else until the
 * socket drops. That is what most of this file checks.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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
 * Mod+W and Mod+\ used to be a `keydown` listener inside `EditorTabs`, so a
 * test could press them by rendering the tab strip alone. They are registry
 * commands now (T090) and the listener that dispatches them belongs to the
 * workbench, which is the correct arrangement and does mean these tests have to
 * mount the dispatcher as well as the thing it acts on. Rendering it beside the
 * tab strip is the smallest honest way to say "the workbench is running".
 */
function Keys() {
  useDefaultCommands(() => {});
  useKeybindings();
  return null;
}

const A = 'src/a.ts';
const B = 'src/b.css';
const C = 'README.md';

function seed(): FakeSocket {
  const socket = createFakeSocket();
  act(() => {
    const s = useWorkspaceStore.getState();
    s.setSocket(socket.socket);
    s.setIdentity({ userId: 'u1', username: 'me' }, 'c-me');
    for (const path of [A, B, C]) s.openFile(path);
    s.setActivePath(B);
  });
  return socket;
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

describe('rendering', () => {
  it('shows one tab per open file, by basename, in open order', () => {
    seed();
    render(<EditorTabs />);

    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('data-testid'))).toEqual([
      `tab-${A}`,
      `tab-${B}`,
      `tab-${C}`,
    ]);
    expect(tabs[0].textContent).toContain('a.ts');
    expect(tabs[2].textContent).toContain('README.md');
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
  });

  it('says so when nothing is open, rather than rendering an empty strip', () => {
    render(<EditorTabs />);
    expect(screen.getByTestId('editor-tabs').textContent).toContain('No file open');
  });

  it('shows a dirty dot only for a file with unsaved changes', () => {
    seed();
    render(<EditorTabs />);

    expect(screen.queryByTestId(`tab-dirty-${A}`)).toBeNull();

    act(() => useWorkspaceStore.getState().markFileDirty(A, true));
    expect(screen.getByTestId(`tab-dirty-${A}`)).not.toBeNull();
    expect(screen.getByTestId(`tab-${A}`).getAttribute('data-dirty')).toBe('true');

    act(() => useWorkspaceStore.getState().markFileDirty(A, false));
    expect(screen.queryByTestId(`tab-dirty-${A}`)).toBeNull();
  });
});

describe('switching', () => {
  it('clicking a tab makes it active without closing anything', () => {
    const socket = seed();
    render(<EditorTabs />);

    fireEvent.click(screen.getByTestId(`tab-${C}`));

    expect(useWorkspaceStore.getState().activePath).toBe(C);
    expect(closedPaths(socket)).toEqual([]);
  });
});

describe('closing', () => {
  it('the × closes the tab and releases the lock', () => {
    const socket = seed();
    render(<EditorTabs />);

    fireEvent.click(screen.getByTestId(`tab-close-${A}`));

    expect(useWorkspaceStore.getState().openOrder).toEqual([B, C]);
    expect(closedPaths(socket)).toEqual([A]);
  });

  it('the × does not also activate the tab it is closing', () => {
    seed();
    render(<EditorTabs />);

    fireEvent.click(screen.getByTestId(`tab-close-${C}`));

    // Still B — the click was stopped before it reached the tab body.
    expect(useWorkspaceStore.getState().activePath).toBe(B);
  });

  it('the middle button closes, and only the middle button', () => {
    const socket = seed();
    render(<EditorTabs />);

    // `fireEvent.auxClick` does not exist in this @testing-library/dom; the
    // event does, and React 19 dispatches `onAuxClick` from it.
    const aux = (button: number) =>
      new MouseEvent('auxclick', { bubbles: true, cancelable: true, button });

    fireEvent(screen.getByTestId(`tab-${A}`), aux(2));
    expect(useWorkspaceStore.getState().openOrder).toEqual([A, B, C]);

    fireEvent(screen.getByTestId(`tab-${A}`), aux(1));
    expect(useWorkspaceStore.getState().openOrder).toEqual([B, C]);
    expect(closedPaths(socket)).toEqual([A]);
  });

  it('closing the active tab focuses its neighbour', () => {
    seed();
    render(<EditorTabs />);

    fireEvent.click(screen.getByTestId(`tab-close-${B}`));

    expect(useWorkspaceStore.getState().activePath).toBe(C);
  });

  it('Close Others keeps one tab and releases every other lock', () => {
    const socket = seed();
    render(<EditorTabs />);

    fireEvent.contextMenu(screen.getByTestId(`tab-${C}`));
    fireEvent.click(screen.getByTestId('tab-menu-close-others'));

    expect(useWorkspaceStore.getState().openOrder).toEqual([C]);
    expect(useWorkspaceStore.getState().activePath).toBe(C);
    expect(closedPaths(socket).sort()).toEqual([A, B].sort());
    expect(screen.queryByTestId('tab-context-menu')).toBeNull();
  });

  it('Close All empties the bar and releases all three', () => {
    const socket = seed();
    render(<EditorTabs />);

    fireEvent.contextMenu(screen.getByTestId(`tab-${A}`));
    fireEvent.click(screen.getByTestId('tab-menu-close-all'));

    expect(useWorkspaceStore.getState().openOrder).toEqual([]);
    expect(useWorkspaceStore.getState().activePath).toBeNull();
    expect(closedPaths(socket).sort()).toEqual([A, B, C].sort());
  });

  it('Escape dismisses the context menu without closing anything', () => {
    const socket = seed();
    render(<EditorTabs />);

    fireEvent.contextMenu(screen.getByTestId(`tab-${A}`));
    expect(screen.getByTestId('tab-context-menu')).not.toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(screen.queryByTestId('tab-context-menu')).toBeNull();
    expect(closedPaths(socket)).toEqual([]);
  });

  it('Ctrl+W closes the active tab', () => {
    const socket = seed();
    render(
      <>
        <Keys />
        <EditorTabs />
      </>,
    );

    fireEvent.keyDown(window, { key: 'w', ctrlKey: true });

    expect(useWorkspaceStore.getState().openOrder).toEqual([A, C]);
    expect(closedPaths(socket)).toEqual([B]);
  });

  it('Cmd+W closes the active tab too', () => {
    seed();
    render(
      <>
        <Keys />
        <EditorTabs />
      </>,
    );

    fireEvent.keyDown(window, { key: 'w', metaKey: true });

    expect(useWorkspaceStore.getState().openOrder).toEqual([A, C]);
  });

  it('a bare w does not close anything', () => {
    seed();
    render(
      <>
        <Keys />
        <EditorTabs />
      </>,
    );

    fireEvent.keyDown(window, { key: 'w' });

    expect(useWorkspaceStore.getState().openOrder).toEqual([A, B, C]);
  });
});
