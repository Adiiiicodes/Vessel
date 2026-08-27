/**
 * The explorer, mounted — T089.
 *
 * The number this file exists for is in the first `describe`: the tree is asked
 * for ONCE and ten file events cost zero further requests. The old explorer
 * answered every `file:created` / `file:deleted` / `file:renamed` with
 * `socket.emit('file:tree', {})` — a complete re-listing of the container's
 * filesystem, per event, for every connected client — so a generation writing
 * ten files cost every open browser ten whole tree walks, and each one replaced
 * the tree wholesale and collapsed every folder the user had opened.
 *
 * Everything else here is the keyboard and the wire: what F2 sends, what Delete
 * sends for a multi-selection, and that the lock badge names a person.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileNode } from '@vessel/contract';

import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';
import { useWorkspaceStore } from '@/stores/workspace';

import { FileTree } from './index';

// Radix's ScrollArea measures itself; jsdom has no ResizeObserver.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});

const file = (path: string): FileNode => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  type: 'file',
});
const dir = (path: string, children: FileNode[] = []): FileNode => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  type: 'directory',
  children,
});

const s = () => useWorkspaceStore.getState();

const TREE: FileNode[] = [
  dir('src', [file('src/app.ts'), file('src/util.js')]),
  file('README.md'),
];

function mount(over: Partial<Parameters<typeof FileTree>[0]> = {}) {
  const socket = createFakeSocket();
  act(() => s().setSocket(socket.socket));
  const onFileSelect = vi.fn();
  const view = render(
    <FileTree
      socket={socket.socket}
      onFileSelect={onFileSelect}
      activeLocks={{}}
      currentUserId="u1"
      selectedFile={null}
      {...over}
    />,
  );
  return { socket, onFileSelect, view };
}

const framesOf = (socket: FakeSocket, event: string) =>
  socket.emitted.filter((e) => e.event === event).map((e) => e.payload);

const tree = () => screen.getByTestId('file-tree');
const key = (k: string, init: Record<string, unknown> = {}) =>
  fireEvent.keyDown(tree(), { key: k, ...init });
const activeRow = () => tree().getAttribute('aria-activedescendant');

beforeEach(() => useWorkspaceStore.getState().reset());
afterEach(cleanup);

describe('the tree is asked for once', () => {
  it('requests it on mount and never again while broadcasts patch it', () => {
    const { socket } = mount();

    expect(framesOf(socket, 'file:tree')).toHaveLength(1);

    act(() => s().setFileTree('/workspace', TREE));
    for (let i = 0; i < 10; i += 1) {
      act(() => s().applyFileCreated(`src/gen-${i}.ts`, 'file', i));
    }

    // THE NUMBER. Ten file events, zero refetches.
    expect(framesOf(socket, 'file:tree')).toHaveLength(1);
    expect(screen.getByTestId('tree-row-src')).not.toBeNull();
  });

  it('keeps the folders you opened across those events', () => {
    mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.click(screen.getByTestId('tree-row-src'));
    expect(screen.getByTestId('tree-row-src/app.ts')).not.toBeNull();

    act(() => s().applyFileCreated('src/new.ts', 'file'));

    // The old refetch replaced the whole tree, so `expanded` referred to nodes
    // that no longer existed and the explorer snapped shut.
    expect(screen.getByTestId('tree-row-src/app.ts')).not.toBeNull();
    expect(screen.getByTestId('tree-row-src/new.ts')).not.toBeNull();
  });

  it('still offers a manual refresh, for changes nothing broadcast', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));
    fireEvent.click(screen.getByTestId('tree-refresh'));
    expect(framesOf(socket, 'file:tree')).toHaveLength(2);
  });
});

describe('the keyboard', () => {
  it('walks the visible rows and opens a file with Enter', () => {
    const { onFileSelect } = mount();
    act(() => s().setFileTree('/workspace', TREE));

    key('ArrowDown'); // src
    expect(activeRow()).toBe('tree-row-src');

    key('ArrowRight'); // expand
    expect(screen.getByTestId('tree-row-src/app.ts')).not.toBeNull();

    key('ArrowDown'); // src/app.ts
    key('Enter');
    expect(onFileSelect).toHaveBeenCalledWith('src/app.ts');
  });

  it('collapses with ArrowLeft, and climbs out of a folder from a file', () => {
    mount();
    act(() => s().setFileTree('/workspace', TREE));

    key('ArrowDown');
    key('ArrowRight');
    key('ArrowDown'); // src/app.ts
    key('ArrowLeft'); // → parent
    expect(activeRow()).toBe('tree-row-src');

    key('ArrowLeft'); // collapse
    expect(screen.queryByTestId('tree-row-src/app.ts')).toBeNull();
  });

  it('jumps to a row by typing its name', () => {
    mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.keyDown(tree(), { key: 'R' });
    expect(activeRow()).toBe('tree-row-README.md');
  });

  it('takes more than one character before the buffer times out', () => {
    mount();
    act(() =>
      s().setFileTree('/workspace', [file('server.js'), file('styles.css'), file('setup.ts')]),
    );

    fireEvent.keyDown(tree(), { key: 's' });
    fireEvent.keyDown(tree(), { key: 't' });
    // `st` is `styles.css`, not the `server.js` a single `s` would have found.
    expect(activeRow()).toBe('tree-row-styles.css');
  });
});

describe('renaming', () => {
  it('F2 opens an editor on the row and Enter sends file:rename', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));

    key('ArrowDown');
    key('ArrowRight');
    key('ArrowDown'); // src/app.ts
    key('F2');

    const input = screen.getByTestId('tree-rename-src/app.ts') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'main.ts' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(framesOf(socket, 'file:rename')).toEqual([
      { from: 'src/app.ts', to: 'src/main.ts' },
    ]);
  });

  it('Escape sends nothing', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.click(screen.getByTestId('tree-row-README.md'));
    key('F2');
    const input = screen.getByTestId('tree-rename-README.md') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'nope.md' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(framesOf(socket, 'file:rename')).toEqual([]);
  });

  it('a rename to the same name is not a rename', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.click(screen.getByTestId('tree-row-README.md'));
    key('F2');
    fireEvent.keyDown(screen.getByTestId('tree-rename-README.md'), { key: 'Enter' });

    expect(framesOf(socket, 'file:rename')).toEqual([]);
  });
});

describe('creating', () => {
  it('the context menu makes a file INSIDE the folder it was opened on', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.contextMenu(screen.getByTestId('tree-row-src'));
    fireEvent.click(screen.getByTestId('tree-menu-new-file'));

    const input = screen.getByTestId('tree-create-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'fresh.ts' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(framesOf(socket, 'file:create')).toEqual([
      { path: 'src/fresh.ts', type: 'file' },
    ]);
  });

  it('a file made on a FILE row lands beside it, not inside it', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));
    fireEvent.click(screen.getByTestId('tree-row-src'));
    fireEvent.contextMenu(screen.getByTestId('tree-row-src/app.ts'));
    fireEvent.click(screen.getByTestId('tree-menu-new-file'));

    const input = screen.getByTestId('tree-create-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'sibling.ts' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(framesOf(socket, 'file:create')).toEqual([
      { path: 'src/sibling.ts', type: 'file' },
    ]);
  });

  it('makes a folder at the root from the header button', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.click(screen.getByTestId('tree-new-folder'));
    const input = screen.getByTestId('tree-create-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'lib' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(framesOf(socket, 'file:create')).toEqual([
      { path: 'lib', type: 'directory' },
    ]);
  });
});

describe('selecting more than one', () => {
  it('ctrl-click adds to the selection and Delete asks about all of them', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.click(screen.getByTestId('tree-row-src'));
    fireEvent.click(screen.getByTestId('tree-row-src/app.ts'));
    fireEvent.click(screen.getByTestId('tree-row-src/util.js'), { ctrlKey: true });

    expect(screen.getByTestId('tree-row-src/app.ts').getAttribute('data-selected')).toBe('true');
    expect(screen.getByTestId('tree-row-src/util.js').getAttribute('data-selected')).toBe('true');

    key('Delete');
    fireEvent.click(screen.getByTestId('tree-delete-confirm'));

    const deleted = framesOf(socket, 'file:delete') as Array<{ path: string }>;
    expect(deleted.map((d) => d.path).sort()).toEqual(['src/app.ts', 'src/util.js']);
  });

  it('shift-click takes the range of VISIBLE rows', () => {
    mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.click(screen.getByTestId('tree-row-src')); // expands
    fireEvent.click(screen.getByTestId('tree-row-src/app.ts'));
    fireEvent.click(screen.getByTestId('tree-row-README.md'), { shiftKey: true });

    for (const path of ['src/app.ts', 'src/util.js', 'README.md']) {
      expect(screen.getByTestId(`tree-row-${path}`).getAttribute('data-selected')).toBe('true');
    }
  });

  it('deleting a directory asks for it recursively', () => {
    const { socket } = mount();
    act(() => s().setFileTree('/workspace', TREE));

    fireEvent.contextMenu(screen.getByTestId('tree-row-src'));
    fireEvent.click(screen.getByTestId('tree-menu-delete'));
    fireEvent.click(screen.getByTestId('tree-delete-confirm'));

    expect(framesOf(socket, 'file:delete')).toEqual([{ path: 'src', recursive: true }]);
  });
});

describe('lock badges', () => {
  it('name the holder rather than hiding them in a tooltip', () => {
    mount({
      activeLocks: {
        'README.md': {
          path: 'README.md',
          lockedBy: { userId: 'u2', username: 'ada' },
          connectionId: 'c2',
          acquiredAt: 1,
        },
      },
    });
    act(() => s().setFileTree('/workspace', TREE));

    expect(screen.getByTestId('tree-lock-README.md').textContent).toContain('ada');
    expect(screen.getByTestId('tree-row-README.md').getAttribute('aria-label')).toBe(
      'README.md, locked by ada',
    );
  });

  it('says nothing about a lock we hold ourselves', () => {
    mount({
      activeLocks: {
        'README.md': {
          path: 'README.md',
          lockedBy: { userId: 'u1', username: 'me' },
          connectionId: 'c1',
          acquiredAt: 1,
        },
      },
    });
    act(() => s().setFileTree('/workspace', TREE));

    expect(screen.queryByTestId('tree-lock-README.md')).toBeNull();
  });
});
