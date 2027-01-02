/**
 * The agent's caret: `agent:cursor` frames drawn in the editor and named in the
 * status bar, for every person in the room.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentCursorPayload } from '@vessel/contract';

import { createFakeSocket } from '@/test/fake-socket';
import type { FakeMonaco } from '@/test/fake-monaco';
import { AGENT_CURSOR_SILENCE_MS, useWorkspaceStore } from '@/stores/workspace';

const holder = vi.hoisted(() => ({ fake: null as unknown as FakeMonaco }));

vi.mock('@monaco-editor/react', async () => {
  const { useEffect, useRef } = await import('react');
  const { createFakeMonaco } = await import('@/test/fake-monaco');
  return {
    default: function MockEditor(props: { onMount?: (e: unknown, m: unknown) => void }) {
      const mounted = useRef(false);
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
vi.mock('./service/cursor-service', () => ({ updateCursor: vi.fn(), removeCursor: vi.fn() }));

import { EditorPanel } from '@/components/workbench/editor-panel';
import { StatusBar } from '@/components/status-bar';
import { disposeAll } from './model-registry';
import { removeCursor, updateCursor } from './service/cursor-service';
import {
  AGENT_CARET_COLORS,
  agentCursorKey,
  agentCursorLabel,
  locateAgentCursor,
} from './agent-cursor';

const A = 'src/a.ts';
const B = 'src/b.ts';
const A_TEXT = 'import x from "x";\n\nexport function go() {\n  return 1;\n}\n';

function seed() {
  const socket = createFakeSocket();
  act(() => {
    const s = useWorkspaceStore.getState();
    s.setSocket(socket.socket);
    s.setIdentity({ userId: 'u1', username: 'me' }, 'c-me');
    s.setParticipants([
      { userId: 'u1', username: 'me', connectionId: 'c-me', joinedAt: 1 },
      { userId: 'u2', username: 'ada', connectionId: 'c-ada', joinedAt: 2 },
    ]);
    s.openFile(A);
    s.setFileContent(A, A_TEXT, 3);
    s.openFile(B);
    s.setFileContent(B, 'b\n', 1);
    s.setActivePath(A);
  });
  return socket;
}

const move = (p: Partial<AgentCursorPayload>) =>
  act(() =>
    useWorkspaceStore.getState().setAgentCursor({
      runId: 'run-1',
      startedBy: 'u2',
      active: true,
      path: A,
      activity: 'read',
      ...p,
    }),
  );

/** Make the mocked `updateCursor` leave a decoration collection behind, as the
 *  real one does, so the editor can ask whether the caret is still drawn. */
function withCollections() {
  const collection = { ranges: [{}] as unknown[], clear: vi.fn(), getRanges: () => collection.ranges };
  vi.mocked(updateCursor).mockImplementation((key, _c, _e, _m, decorations) => {
    collection.ranges = [{}];
    (decorations.current as Record<string, unknown>)[key] = collection;
  });
  return collection;
}

const agentDraws = () =>
  vi.mocked(updateCursor).mock.calls.filter(([key]) => key === agentCursorKey('run-1'));

beforeEach(() => {
  useWorkspaceStore.getState().reset();
  disposeAll();
});
afterEach(() => {
  cleanup();
  disposeAll();
  vi.clearAllMocks();
  vi.mocked(updateCursor).mockReset();
  vi.useRealTimers();
});

describe('resolving the caret', () => {
  const model = {
    findMatches: (q: string) =>
      q === 'return 1;'
        ? [{ range: { startLineNumber: 4, startColumn: 3, endLineNumber: 4, endColumn: 12 } }]
        : [],
    getLineCount: () => 5,
    getLineMaxColumn: (line: number) => (line === 5 ? 2 : line === 2 ? 1 : 10),
  } as never;
  const base = { runId: 'r', startedBy: 'u', path: A, activity: 'edit' as const, line: null, find: null };

  it("selects an edit's text where it is found", () => {
    expect(locateAgentCursor(model, { ...base, find: 'return 1;' })).toEqual([4, 3, 4, 3, 4, 12]);
  });

  it('falls back to the line, clamped to the file, selected so the label stays', () => {
    expect(locateAgentCursor(model, { ...base, find: 'not here', line: 99 })).toEqual([5, 1, 5, 1, 5, 2]);
    expect(locateAgentCursor(model, { ...base, line: 0 })).toEqual([1, 1, 1, 1, 1, 10]);
  });

  it('keeps the place of an edit whose text has been replaced, instead of jumping to line 1', () => {
    expect(locateAgentCursor(model, { ...base, find: 'gone' }, [4, 3, 4, 3, 4, 12])).toEqual([4, 1, 4, 1, 4, 10]);
  });

  it('reaches to the next line on an empty one, so there is a selection to hold the label', () => {
    expect(locateAgentCursor(model, { ...base, activity: 'read', line: 2 })).toEqual([2, 1, 2, 1, 3, 1]);
  });

  it('keys by run as a valid CSS class and names whose agent it is', () => {
    expect(agentCursorKey('run:1/x')).toBe('agent-run-1-x');
    const people = [{ userId: 'u2', username: 'ada' }];
    expect(agentCursorLabel('u1', 'u1', people)).toBe('Agent');
    expect(agentCursorLabel('u2', 'u1', people)).toBe("ada's agent");
    expect(agentCursorLabel('u9', 'u1', people)).toBe('Agent');
  });
});

describe('the store', () => {
  it('moves one caret per run, drops it on active:false, and forgets a silent one', () => {
    vi.useFakeTimers();
    move({ line: 3 });
    move({ line: 4 });
    move({ runId: 'run-2', path: B });
    expect(Object.keys(useWorkspaceStore.getState().agentCursors)).toEqual(['run-1', 'run-2']);
    expect(useWorkspaceStore.getState().agentCursors['run-1'].line).toBe(4);

    move({ active: false, path: undefined });
    expect(Object.keys(useWorkspaceStore.getState().agentCursors)).toEqual(['run-2']);

    act(() => vi.advanceTimersByTime(AGENT_CURSOR_SILENCE_MS - 1));
    expect(useWorkspaceStore.getState().agentCursors['run-2']).toBeDefined();
    act(() => vi.advanceTimersByTime(1));
    expect(useWorkspaceStore.getState().agentCursors).toEqual({});
  });
});

describe('the editor', () => {
  it("draws a teammate's agent in the agent colour, on the text its edit replaces", () => {
    seed();
    render(<EditorPanel />);
    move({ activity: 'edit', find: 'return 1;' });

    expect(agentDraws()).toHaveLength(1);
    const [, cursor, , , , , , names, colors] = agentDraws()[0];
    expect(cursor).toEqual([4, 3, 4, 3, 4, 12]);
    expect(colors).toBe(AGENT_CARET_COLORS);
    expect((names as Map<string, string>).get(agentCursorKey('run-1'))).toBe("ada's agent");
  });

  it('does not draw an agent working in a file you are not looking at, until you look', () => {
    seed();
    render(<EditorPanel />);
    move({ path: B, line: 1 });
    expect(agentDraws()).toHaveLength(0);

    act(() => useWorkspaceStore.getState().setActivePath(B));
    expect(agentDraws()).toHaveLength(1);
  });

  it('redraws only when the caret moves, not on every keystroke', () => {
    seed();
    render(<EditorPanel />);
    move({ line: 3 });
    act(() => useWorkspaceStore.getState().markFileDirty(A, true));
    act(() => useWorkspaceStore.getState().markFileDirty(A, false));
    expect(agentDraws()).toHaveLength(1);

    move({ line: 4 });
    expect(agentDraws()).toHaveLength(2);
  });

  it("removes the caret when the run ends, from THIS editor only (not the other group's DOM)", () => {
    seed();
    const collection = withCollections();
    render(<EditorPanel />);
    move({ line: 3 });
    move({ active: false, path: undefined });
    expect(collection.clear).toHaveBeenCalled();
    expect(vi.mocked(removeCursor)).not.toHaveBeenCalled();
  });

  it('stays on the edit site after the edit lands, instead of jumping to line 1', () => {
    seed();
    render(<EditorPanel />);
    move({ activity: 'edit', find: '  return 1;' });
    act(() => useWorkspaceStore.getState().setFileContent(A, A_TEXT.replace('return 1;', 'return 2;'), 4));
    const last = agentDraws().at(-1)!;
    expect(last[1][0]).toBe(4);
  });

  it('redraws a caret that a reload wiped, even though it did not move', () => {
    seed();
    const collection = withCollections();
    render(<EditorPanel />);
    move({ line: 3 });
    expect(agentDraws()).toHaveLength(1);

    collection.ranges = []; // what `model.setValue` does to every decoration
    act(() => useWorkspaceStore.getState().setFileContent(A, A_TEXT + '\n', 5));
    expect(agentDraws()).toHaveLength(2);
  });
});

describe('the status bar', () => {
  it('says where the agent is and opens that file on click', () => {
    const open = vi.fn();
    render(
      <StatusBar
        connection="connected"
        language="typescript"
        cursorPosition={{ line: 1, column: 1, selected: 0 }}
        agent={{ label: "ada's agent", activity: 'edit', path: 'src/app/page.tsx' }}
        onOpenAgentFile={open}
      />,
    );
    const chip = screen.getByTestId('status-agent');
    expect(chip.textContent).toBe("ada's agent · editing page.tsx");
    fireEvent.click(chip);
    expect(open).toHaveBeenCalledWith('src/app/page.tsx');
  });
});
