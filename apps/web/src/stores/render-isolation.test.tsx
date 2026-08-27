/**
 * THE MEASUREMENT. 200 terminal frames, and how many times the editor renders.
 *
 * BEFORE (measured, not reasoned): against the pre-refactor
 * `app/project/[projectId]/page.tsx` at d674bce, with a throwaway harness that
 * mocked the page's ten child components and counted renders of the one
 * standing in for `<CodeEditor/>` — 200 `terminal:output` frames produced
 * **200 additional editor renders**, one per frame. `output` was `useState` on
 * the page, so each frame re-rendered the page; `CodeEditor` is `memo`'d, but
 * the page passed it an inline arrow (`onExplainRequest={(sel) => …}`) which is
 * a new function every render, so the memo never held.
 *
 * AFTER: this file, the REAL `EditorPanel` and `TerminalPanel`, the real
 * `useRenderCount` counter the browser check reads — and the assertion is
 * **zero** additional editor renders for the same 200 frames.
 *
 * The frames are dispatched one `act()` at a time on purpose. React batches
 * everything inside a single `act`, so 200 appends in one block would commit
 * once and the test would pass for the wrong reason.
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useWorkspaceStore } from './workspace';

// `useRenderCount` is a no-op outside development, and it is the production
// code path being verified — so development is what the test asks for.
vi.mock('@/lib/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/constants')>()),
  IS_DEV_ENV: true,
}));

// Monaco fetches its whole worker bundle at runtime; the panel only needs an
// `onMount` after the first render, which is the part under test.
vi.mock('@monaco-editor/react', async () => {
  const { useEffect, useRef } = await import('react');
  const editor = {
    updateOptions: vi.fn(),
    executeEdits: vi.fn(),
    getValue: vi.fn(() => ''),
    setValue: vi.fn(),
  };
  return {
    default: function MockEditor(props: {
      onMount?: (e: unknown, m: unknown) => void;
    }) {
      const mounted = useRef(false);
      useEffect(() => {
        if (mounted.current) return;
        mounted.current = true;
        props.onMount?.(editor, { Range: class {} });
      });
      return <div data-testid="monaco" />;
    },
  };
});

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }));
vi.mock('@/components/ai/AISuggestions', () => ({ AISuggestions: () => null }));
vi.mock('@/components/code-editor/service/editor-service', () => ({
  handleBeforeMount: vi.fn(),
  handleOnMount: vi.fn(),
  handleOnChange: vi.fn(),
}));

import { EditorPanel } from '@/components/workbench/editor-panel';
import { TerminalPanel } from '@/components/workbench/terminal-panel';

const counts = () => window.__vesselRenderCounts ?? {};

beforeEach(() => {
  useWorkspaceStore.getState().reset();
  window.__vesselRenderCounts = {};
});

afterEach(cleanup);

describe('a streaming terminal does not re-render the editor', () => {
  it('200 terminal:output frames cost the editor panel zero renders', () => {
    act(() => {
      const s = useWorkspaceStore.getState();
      s.openFile('src/app.ts');
      s.setFileContent('src/app.ts', 'const answer = 42;\n', 1);
      s.ensureTerminal('main', 'bash');
    });

    render(
      <>
        <EditorPanel />
        <TerminalPanel terminalId="main" />
      </>,
    );

    const editorBefore = counts()['editor-panel'];
    const terminalBefore = counts()['terminal-panel'];
    expect(editorBefore).toBeGreaterThan(0);
    expect(terminalBefore).toBeGreaterThan(0);

    for (let i = 0; i < 200; i += 1) {
      act(() => {
        useWorkspaceStore
          .getState()
          .appendTerminalOutput('main', i % 2 ? 'stderr' : 'stdout', `line ${i}\n`, i);
      });
    }

    const editorAfter = counts()['editor-panel'];
    const terminalAfter = counts()['terminal-panel'];

    // The number this whole refactor exists for.
    expect(editorAfter - editorBefore).toBe(0);
    // …and the control: the panel that IS showing the output did the work.
    expect(terminalAfter - terminalBefore).toBe(200);
  });

  it('a lock on somebody else’s file does not re-render the terminal', () => {
    act(() => {
      const s = useWorkspaceStore.getState();
      s.openFile('src/app.ts');
      s.ensureTerminal('main', 'bash');
    });

    render(
      <>
        <EditorPanel />
        <TerminalPanel terminalId="main" />
      </>,
    );

    const terminalBefore = counts()['terminal-panel'];

    for (let i = 0; i < 20; i += 1) {
      act(() => {
        useWorkspaceStore.getState().upsertLock({
          path: `vendor/file-${i}.ts`,
          lockedBy: { userId: 'u2', username: 'ada' },
          connectionId: 'c2',
          acquiredAt: i,
        });
      });
    }

    expect(counts()['terminal-panel'] - terminalBefore).toBe(0);
  });
});
