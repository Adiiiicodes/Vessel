/**
 * The Search view, mounted — T091.
 *
 * The three things worth pinning: results arrive GROUPED BY FILE, a click opens
 * the file the match is in, and a reply for a query the box no longer contains
 * is dropped. The last one is the only defect this feature can have that looks
 * like working software: with no ack callbacks on the socket, two searches in
 * flight are two frames whose replies can land in either order, and the wrong
 * one wins by arriving second.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileSearchResultsPayload } from '@vessel/contract';

import { useWorkspaceStore } from '@/stores/workspace';
import { createFakeSocket, type FakeSocket } from '@/test/fake-socket';

import { SearchView } from './search-view';

const s = () => useWorkspaceStore.getState();

const match = (path: string, line: number, column = 1, preview = 'export default function') => ({
  path,
  line,
  column,
  preview,
});

const results = (
  query: string,
  list: FileSearchResultsPayload['results'],
  over: Partial<FileSearchResultsPayload> = {},
): FileSearchResultsPayload => ({
  query,
  results: list,
  truncated: false,
  durationMs: 42,
  ...over,
});

function mount() {
  const socket = createFakeSocket();
  act(() => s().setSocket(socket.socket));
  const view = render(<SearchView />);
  return { socket, view };
}

const framesOf = (socket: FakeSocket, event: string) =>
  socket.emitted.filter((e) => e.event === event).map((e) => e.payload);

/** Type into the box and let the debounce elapse. */
function type(socket: FakeSocket, text: string) {
  fireEvent.change(screen.getByTestId('search-input'), { target: { value: text } });
  act(() => vi.advanceTimersByTime(400));
  return socket;
}

beforeEach(() => {
  vi.useFakeTimers();
  useWorkspaceStore.getState().reset();
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('asking', () => {
  it('debounces: four keystrokes are one request', () => {
    const { socket } = mount();
    const input = screen.getByTestId('search-input');
    for (const value of ['n', 'ne', 'nex', 'next']) {
      fireEvent.change(input, { target: { value } });
      act(() => vi.advanceTimersByTime(50));
    }
    act(() => vi.advanceTimersByTime(400));

    expect(framesOf(socket, 'file:search')).toEqual([
      {
        query: 'next',
        includeGlob: undefined,
        excludeGlob: undefined,
        caseSensitive: false,
        regex: false,
      },
    ]);
  });

  it('carries the toggles and the globs, and re-searches when one changes', () => {
    const { socket } = mount();
    type(socket, 'next');

    fireEvent.click(screen.getByTestId('search-case'));
    act(() => vi.advanceTimersByTime(400));
    fireEvent.click(screen.getByTestId('search-options-toggle'));
    fireEvent.change(screen.getByTestId('search-include'), { target: { value: '*.tsx' } });
    act(() => vi.advanceTimersByTime(400));

    const sent = framesOf(socket, 'file:search');
    // Flipping a toggle with a query already typed is a NEW search — otherwise
    // the toggle's state and the results on screen disagree until the next
    // keystroke.
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({
      query: 'next',
      includeGlob: '*.tsx',
      excludeGlob: undefined,
      caseSensitive: true,
      regex: false,
    });
  });

  it('clearing the box asks for nothing and shows nothing', () => {
    const { socket } = mount();
    type(socket, 'next');
    act(() =>
      socket.dispatch('file:search:results', results('next', [match('app/page.tsx', 3)])),
    );
    expect(screen.queryByTestId('search-group-app/page.tsx')).not.toBeNull();

    type(socket, '');
    expect(framesOf(socket, 'file:search')).toHaveLength(1);
    expect(screen.queryByTestId('search-group-app/page.tsx')).toBeNull();
  });
});

describe('rendering', () => {
  it('groups matches by file, in order, with line numbers and previews', () => {
    const { socket } = mount();
    type(socket, 'export default');
    act(() =>
      socket.dispatch(
        'file:search:results',
        results('export default', [
          match('app/page.tsx', 5, 1, 'export default function Page() {'),
          match('app/layout.tsx', 12, 1, 'export default function RootLayout() {'),
          match('app/layout.tsx', 30, 8, '  return export default marker'),
          match('next.config.mjs', 4, 1, 'export default nextConfig'),
        ]),
      ),
    );

    // THREE FILES, four matches — the grouped shape, not a flat list.
    expect(screen.getByTestId('search-group-app/page.tsx')).not.toBeNull();
    expect(screen.getByTestId('search-group-app/layout.tsx')).not.toBeNull();
    expect(screen.getByTestId('search-group-next.config.mjs')).not.toBeNull();

    const layout = screen.getByTestId('search-group-app/layout.tsx');
    expect(layout.textContent).toContain('12');
    expect(layout.textContent).toContain('30');
    expect(layout.textContent).toContain('export default function RootLayout() {');

    expect(screen.getByTestId('search-status').textContent).toContain('4 results in 3 files');
    expect(screen.getByTestId('search-status').textContent).toContain('42 ms');
  });

  it('marks the stretch a literal query matched, and guesses at nothing else', () => {
    const { socket } = mount();
    type(socket, 'Default');
    act(() =>
      socket.dispatch(
        'file:search:results',
        results('Default', [
          match('app/page.tsx', 5, 8, 'export default function Page() {'),
          // A column that does not hold the query: the row is shown unmarked.
          match('app/layout.tsx', 12, 3, 'export default function RootLayout() {'),
        ]),
      ),
    );

    // Case-insensitive unless the toggle says otherwise, and the mark is the
    // line's own text rather than the query's spelling of it.
    const hit = screen.getByTestId('search-match-app/page.tsx:5:8');
    expect(hit.querySelector('mark')?.textContent).toBe('default');
    expect(hit.textContent).toContain('export default function Page() {');
    expect(screen.getByTestId('search-match-app/layout.tsx:12:3').querySelector('mark')).toBeNull();

    // The wire carries where a match starts and not how long it is, so a
    // regular expression's match is not marked at all.
    fireEvent.click(screen.getByTestId('search-regex'));
    expect(screen.getByTestId('search-match-app/page.tsx:5:8').querySelector('mark')).toBeNull();
  });

  it('says when the answer was clipped', () => {
    const { socket } = mount();
    type(socket, 'e');
    act(() =>
      socket.dispatch(
        'file:search:results',
        results('e', [match('a.ts', 1)], { truncated: true }),
      ),
    );
    expect(screen.getByTestId('search-status').textContent).toContain('truncated');
  });

  it('shows the server’s refusal of a bad regex under the box', () => {
    const { socket } = mount();
    type(socket, 'a(b');
    act(() =>
      socket.dispatch('file:error', {
        operation: 'search',
        path: null,
        code: 'invalid_pattern',
        message: 'search: invalid pattern: regex parse error',
      }),
    );
    expect(screen.getByTestId('search-error').textContent).toContain('regex parse error');
  });

  it('ignores a file:error from some other operation', () => {
    // Every filesystem refusal on this socket arrives as `file:error`. A failed
    // read in the editor must not put a red line under the search box.
    const { socket } = mount();
    type(socket, 'next');
    act(() =>
      socket.dispatch('file:error', {
        operation: 'read',
        path: 'a.ts',
        code: 'not_found',
        message: 'no such file',
      }),
    );
    expect(screen.queryByTestId('search-error')).toBeNull();
  });
});

describe('the stale reply', () => {
  it('drops results for a query the box no longer contains', () => {
    const { socket } = mount();
    type(socket, 'next');

    // The slow reply to an EARLIER query, arriving late. There are no acks on
    // this socket, so the echoed `query` is the only thing tying a reply to its
    // request.
    act(() => socket.dispatch('file:search:results', results('nex', [match('stale.ts', 1)])));

    expect(screen.queryByTestId('search-group-stale.ts')).toBeNull();

    act(() => socket.dispatch('file:search:results', results('next', [match('fresh.ts', 2)])));
    expect(screen.queryByTestId('search-group-fresh.ts')).not.toBeNull();
  });
});

describe('clicking a result', () => {
  it('opens the file the match is in', () => {
    const { socket } = mount();
    type(socket, 'export');
    act(() =>
      socket.dispatch('file:search:results', results('export', [match('app/page.tsx', 5, 3)])),
    );

    fireEvent.click(screen.getByTestId('search-match-app/page.tsx:5:3'));

    // The same two frames the explorer sends: the lock, then the content.
    expect(framesOf(socket, 'file:open')).toEqual([{ path: 'app/page.tsx' }]);
    expect(framesOf(socket, 'file:read')).toEqual([{ path: 'app/page.tsx' }]);
    expect(s().openFiles['app/page.tsx']).toBeTruthy();
    expect(s().activePath).toBe('app/page.tsx');
  });

  it('reveals the line once the editor has a model long enough to hold it', () => {
    const { socket } = mount();
    type(socket, 'export');
    act(() =>
      socket.dispatch('file:search:results', results('export', [match('app/page.tsx', 5, 3)])),
    );

    const setPosition = vi.fn();
    const revealLineInCenter = vi.fn();
    const editor = {
      getModel: () => ({ getLineCount: () => 40 }),
      setPosition,
      revealLineInCenter,
      focus: vi.fn(),
    };
    act(() => s().setEditorInstances(null as never, editor as never, 'left'));

    fireEvent.click(screen.getByTestId('search-match-app/page.tsx:5:3'));
    act(() => vi.advanceTimersByTime(200));

    expect(setPosition).toHaveBeenCalledWith({ lineNumber: 5, column: 3 });
    expect(revealLineInCenter).toHaveBeenCalledWith(5);
  });
});
