/**
 * The terminal panel: one tab per pty, one xterm.js screen each.
 *
 * NOTHING HERE SUBSCRIBES TO THE OUTPUT, and that is deliberate down to the tab
 * labels. Output is the highest-frequency thing in the workspace — a `pnpm
 * install` is thousands of frames — and it used to live in the project page's
 * `output` state, so every chunk re-rendered the page, the editor, the file
 * tree, the notepad and the toolbar. T083 narrowed that to this panel. T087
 * narrows it to nothing: the emulator is written to from a store subscription
 * outside React (see `xterm-view.tsx`), the panel watches `terminalOrder` and
 * `activeTerminalId`, and each tab watches its own NAME — a string, not the
 * session object, because `terminals` is replaced by reference on every chunk
 * and a tab bar that selected it would re-render per byte.
 *
 * EVERY TAB STAYS MOUNTED. Unmounting a terminal disposes its emulator, and the
 * emulator is where the screen lives: switching tabs would reset the alternate
 * screen, the scroll position and the selection of the `htop` you left running.
 * The store's bytes would still be there, but the SCREEN those bytes drew would
 * not, and replaying ten thousand lines through a fresh parser on every tab
 * click is not the same thing as leaving it alone.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { Download, Plus, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';

import { ClientEvents } from '@vessel/contract';

import { AIErrorDetective, type TerminalError } from '@/components/ai/AIErrorDetective';
import { screenText } from '@/components/terminal/registry';
import { downloadText } from '@/components/terminal/utils';
import { XtermView } from '@/components/terminal/xterm-view';
import { closeTerminal, createTerminal } from '@/hooks/use-terminal-stream';
import { useRenderCount } from '@/hooks/use-render-count';
import type { ErrorDetectiveRequest } from '@/lib/error-detective';
import { cn } from '@/lib/utils';
import {
  selectActivePath,
  selectProject,
  selectSocket,
  useWorkspaceStore,
} from '@/stores/workspace';

/**
 * The default terminal's id. The contract lets the CLIENT choose it so output
 * can be routed before the server has answered; a second tab is a second id.
 *
 * IT HAS TO BE UNIQUE WITHIN THE WORKSPACE, not within the tab. The hub keys
 * ptys by (workspaceId, terminalId) — `sessions map[string]*Session //
 * workspaceID \x00 terminalID` in apps/hub/internal/pty — so when two people
 * opened the same workspace, the second panel's `terminal:create {terminalId:
 * "main"}` came back as `conflict: a terminal with that id is already open`,
 * and WHICH of the two lost depended on who finished loading first. T081 found
 * it with two browsers in one room.
 *
 * The connection id is the natural discriminator: the hub mints one per socket
 * and hands it over on `workspace:joined`, which has already happened by the
 * time this panel mounts (the workbench renders behind `WorkspaceGate`). Eight
 * hex characters of a uuid is plenty to separate the handful of people who can
 * be in one workspace, and keeping the `main-` stem means the tab is still
 * recognisable in a log.
 *
 * The bare constant remains the fallback for a store with no connection id —
 * which is every unit test, and nothing in a running app.
 */
export const DEFAULT_TERMINAL_ID = 'main';

function defaultTerminalId(connectionId: string | null): string {
  return connectionId
    ? `${DEFAULT_TERMINAL_ID}-${connectionId.slice(0, 8)}`
    : DEFAULT_TERMINAL_ID;
}

const newTerminalId = () => `t-${Math.random().toString(36).slice(2, 10)}`;

function TerminalTab({
  id,
  active,
  onSelect,
  onClose,
}: {
  id: string;
  active: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  // The NAME, not the session. `terminals` gets a new identity on every chunk.
  const name = useWorkspaceStore((s) => s.terminals[id]?.name ?? id);
  const [renaming, setRenaming] = useState(false);

  if (renaming) {
    return (
      <input
        autoFocus
        defaultValue={name}
        data-testid={`terminal-rename-${id}`}
        aria-label={`Rename ${name}`}
        onBlur={(event) => {
          useWorkspaceStore.getState().renameTerminal(id, event.target.value);
          setRenaming(false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') setRenaming(false);
        }}
        className="my-1 w-28 rounded border border-vessel-accent/40 bg-vessel-surface px-2 text-[11px] text-vessel-text outline-none"
      />
    );
  }

  return (
    <div
      role="tab"
      aria-selected={active}
      data-testid={`terminal-tab-${id}`}
      tabIndex={active ? 0 : -1}
      onClick={() => onSelect(id)}
      // Double-click to rename, which is where every editor puts it. The
      // contract has no rename event: a terminal's NAME is a label on this
      // client's tab, and `terminal:create` carries the one the hub echoes back
      // for a terminal somebody else opened.
      onDoubleClick={() => setRenaming(true)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(id);
        }
        if (event.key === 'F2') {
          event.preventDefault();
          setRenaming(true);
        }
      }}
      className={cn(
        'group flex shrink-0 cursor-pointer items-center gap-x-2 border-b-2 px-3 py-1.5 text-[11px] transition-colors',
        active
          ? 'border-vessel-accent text-vessel-text'
          : 'border-transparent text-vessel-muted hover:text-vessel-text',
      )}
    >
      <span className="max-w-[140px] truncate">{name}</span>
      <button
        type="button"
        aria-label={`Close ${name}`}
        data-testid={`terminal-close-${id}`}
        onClick={(event) => {
          event.stopPropagation();
          onClose(id);
        }}
        className="rounded p-0.5 text-vessel-muted opacity-0 transition-opacity hover:bg-white/[0.08] hover:text-vessel-text group-hover:opacity-100"
      >
        <X className="size-3" aria-hidden="true" />
      </button>
    </div>
  );
}

export function TerminalPanel({
  terminalId: terminalIdProp,
}: {
  terminalId?: string;
} = {}) {
  useRenderCount('terminal-panel');

  const connectionId = useWorkspaceStore((s) => s.connectionId);
  const terminalId = terminalIdProp ?? defaultTerminalId(connectionId);
  const order = useWorkspaceStore((s) => s.terminalOrder);
  const activeId = useWorkspaceStore((s) => s.activeTerminalId);
  const socket = useWorkspaceStore(selectSocket);
  const project = useWorkspaceStore(selectProject);
  const activePath = useWorkspaceStore(selectActivePath);
  const activeContent = useWorkspaceStore((s) =>
    s.activePath ? s.openFiles[s.activePath]?.content : undefined,
  );
  const activeLanguage = useWorkspaceStore((s) =>
    s.activePath ? (s.openFiles[s.activePath]?.language ?? 'plaintext') : 'plaintext',
  );

  const [diagnosing, setDiagnosing] = useState<ErrorDetectiveRequest | null>(null);
  /** Ids we have already asked the hub to open a pty for. */
  const created = useRef<Set<string>>(new Set());

  // The first terminal opens with the panel. The guard keeps a re-render from
  // asking the hub twice — a second `terminal:create` for the same id would be
  // a second pty behind one tab.
  useEffect(() => {
    if (created.current.has(terminalId)) return;
    created.current.add(terminalId);
    createTerminal(terminalId, undefined, undefined, 'bash');
    useWorkspaceStore.getState().setActiveTerminal(terminalId);
  }, [terminalId]);

  const addTerminal = useCallback(() => {
    const id = newTerminalId();
    const store = useWorkspaceStore.getState();
    created.current.add(id);
    createTerminal(id, 80, 24, `Terminal ${store.terminalOrder.length + 1}`);
    useWorkspaceStore.getState().setActiveTerminal(id);
  }, []);

  const close = useCallback((id: string) => {
    closeTerminal(id);
    created.current.delete(id);
  }, []);

  const select = useCallback(
    (id: string) => useWorkspaceStore.getState().setActiveTerminal(id),
    [],
  );

  const download = useCallback(() => {
    if (!activeId) return;
    const name = useWorkspaceStore.getState().terminals[activeId]?.name ?? activeId;
    downloadText(`${name}.txt`, screenText(activeId));
  }, [activeId]);

  const clear = useCallback(() => {
    if (activeId) useWorkspaceStore.getState().clearTerminal(activeId);
  }, [activeId]);

  const diagnoseContext = { path: activePath, language: activeLanguage };

  // The offer is made in the contract's vocabulary (`lib/error-detective.ts`)
  // and answered, for now, by the imported panel over the legacy
  // `ai-debug-error` socket event. Translating HERE rather than at the offer is
  // what keeps the call site typed against the contract that will replace it.
  const legacyError: TerminalError | null = diagnosing
    ? {
        command: diagnosing.context.command ?? '',
        stdout: diagnosing.context.output,
        stderr: '',
        exitCode: Number(diagnosing.error.code.replace('exit_', '')) || 1,
      }
    : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-vessel-surface">
      <div className="ide-panel-header flex items-center justify-between pr-1">
        <div
          role="tablist"
          aria-label="Terminals"
          className="flex min-w-0 items-stretch overflow-x-auto"
        >
          {order.map((id) => (
            <TerminalTab
              key={id}
              id={id}
              active={id === activeId}
              onSelect={select}
              onClose={close}
            />
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label="New terminal"
            title="New terminal"
            data-testid="terminal-new"
            onClick={addTerminal}
            className="rounded p-1 text-vessel-muted transition-colors hover:bg-white/[0.06] hover:text-vessel-text"
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Download terminal output"
            title="Download output"
            data-testid="terminal-download"
            onClick={download}
            className="rounded p-1 text-vessel-muted transition-colors hover:bg-white/[0.06] hover:text-vessel-text"
          >
            <Download className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Clear terminal"
            title="Clear"
            data-testid="terminal-clear"
            onClick={clear}
            className="rounded p-1 text-vessel-muted transition-colors hover:bg-white/[0.06] hover:text-vessel-text"
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        {order.map((id) => (
          <div
            key={id}
            role="tabpanel"
            data-testid={`terminal-panel-${id}`}
            className={cn('h-full', id !== activeId && 'hidden')}
          >
            <XtermView
              terminalId={id}
              active={id === activeId}
              onDiagnose={setDiagnosing}
              diagnoseContext={diagnoseContext}
            />
          </div>
        ))}
      </div>

      {socket && legacyError && (
        <AIErrorDetective
          socket={socket}
          error={legacyError}
          currentFile={activePath}
          fileContent={activeContent ?? ''}
          language={activeLanguage}
          projectId={project?.projectId}
          cwd={diagnosing?.context.cwd}
          projectType={project?.type}
          onApplyFix={(newContent) => {
            // The AI's fix is a full-content save: write it, and leave the dirty
            // dot to `file:written` like every other save.
            const store = useWorkspaceStore.getState();
            const path = store.activePath;
            if (!path) return;
            store.socket?.emit(ClientEvents.FileWrite, { path, content: newContent });
            toast.success('AI fix applied');
            setDiagnosing(null);
          }}
          onInsertCommand={(command) => {
            // There is no input box any more — the shell owns the line. The
            // corrected command goes to the pty's stdin WITHOUT a newline, so
            // the user reads it before pressing Enter.
            if (activeId) {
              useWorkspaceStore.getState().socket?.emit(ClientEvents.TerminalInput, {
                terminalId: activeId,
                data: command,
              });
            }
            setDiagnosing(null);
          }}
          onDismiss={() => setDiagnosing(null)}
        />
      )}
    </div>
  );
}
