/**
 * The terminal panel — the ONLY component that subscribes to the output stream.
 *
 * That sentence is the whole design. Output is the highest-frequency thing in
 * the workspace (a `pnpm install` is thousands of frames) and it used to live in
 * the project page's `output` state, so every chunk re-rendered the page, the
 * editor, the file tree, the notepad and the toolbar. Here it re-renders this.
 */

'use client';

import { useEffect, useMemo } from 'react';

import { toast } from 'sonner';

import { ClientEvents } from '@vessel/contract';

import { Terminal } from '@/components/terminal';
import { useTerminalStream } from '@/hooks/use-terminal-stream';
import { useRenderCount } from '@/hooks/use-render-count';
import { ExecutionResultType, type ExecutionResult } from '@/types/terminal';
import {
  selectActivePath,
  selectProject,
  selectSocket,
  useWorkspaceStore,
  type TerminalLine,
} from '@/stores/workspace';

/**
 * The default terminal's id. The contract lets the CLIENT choose it so output
 * can be routed before the server has answered; one panel, one id, and a second
 * tab is now a matter of calling this component twice.
 */
export const DEFAULT_TERMINAL_ID = 'main';

const TYPE_BY_STREAM: Record<TerminalLine['stream'], ExecutionResultType> = {
  stdout: ExecutionResultType.OUTPUT,
  stderr: ExecutionResultType.ERROR,
  input: ExecutionResultType.INFO,
  info: ExecutionResultType.INFO,
};

/** Store lines → the shape `<Output/>` has always rendered. */
function toResults(lines: TerminalLine[]): ExecutionResult[] {
  return lines.map((line) => ({
    language: 'shell',
    version: '1.0.0',
    run: {
      stdout: line.stream === 'stderr' ? '' : line.data,
      stderr: line.stream === 'stderr' ? line.data : '',
      code: 0,
      signal: null,
      output: line.data,
    },
    timestamp: new Date(line.at),
    type: TYPE_BY_STREAM[line.stream],
  }));
}

export function TerminalPanel({ terminalId = DEFAULT_TERMINAL_ID }: { terminalId?: string }) {
  useRenderCount('terminal-panel');

  const stream = useTerminalStream(terminalId);
  const socket = useWorkspaceStore(selectSocket);
  const project = useWorkspaceStore(selectProject);
  const activePath = useWorkspaceStore(selectActivePath);
  const activeContent = useWorkspaceStore((s) =>
    s.activePath ? s.openFiles[s.activePath]?.content : undefined,
  );
  const activeLanguage = useWorkspaceStore((s) =>
    s.activePath ? (s.openFiles[s.activePath]?.language ?? 'plaintext') : 'plaintext',
  );

  useEffect(() => {
    const store = useWorkspaceStore.getState();
    store.ensureTerminal(terminalId, 'bash');
    store.setActiveTerminal(terminalId);
  }, [terminalId]);

  // Recomputed per chunk, which is the cost of keeping the store's shape (a
  // flat line list with a stream name) independent of the renderer's shape.
  const results = useMemo(() => toResults(stream.lines), [stream.lines]);

  return (
    <Terminal
      results={results}
      socket={socket}
      onEcho={stream.echo}
      onClear={stream.clear}
      currentFile={activePath}
      fileContent={activeContent ?? ''}
      language={activeLanguage}
      projectId={project?.projectId}
      projectType={project?.type}
      onApplyFix={(newContent) => {
        // The AI's fix is a full-content save: write it, and leave the dirty
        // dot to `file:written` like every other save.
        const store = useWorkspaceStore.getState();
        const path = store.activePath;
        if (!path) return;
        store.socket?.emit(ClientEvents.FileWrite, { path, content: newContent });
        toast.success('AI fix applied');
      }}
    />
  );
}
