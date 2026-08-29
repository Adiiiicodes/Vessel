/**
 * The Agent view: the one surface in this IDE that is genuinely new.
 *
 * WHAT IT IS. A thread of a workspace's conversation with its coding agent —
 * the user's prompts, the agent's prose, and underneath each turn the work it
 * did: what it was thinking, which tools it ran and how they ended, which files
 * it wrote. A composer with an intent, and a Stop.
 *
 * THE PROPERTY THIS WHOLE FEATURE EXISTS FOR: A RUN SURVIVES THE PAGE.
 *
 * A build turn is minutes long. In every version of this product before now, a
 * reload during one meant the transcript was gone and — worse — the tab's
 * disconnect was read as a cancellation, so the work stopped too. Three rules
 * make that impossible here:
 *
 *   1. `close()` NEVER CANCELS. Unmounting this view, navigating away and
 *      closing the tab all stop LISTENING. `POST /runs/:id/cancel` is sent by
 *      the Stop control and by nothing else in this application.
 *   2. THE RUN IN FLIGHT IS REMEMBERED, PER TAB. Its id, thread and intent go
 *      into sessionStorage the moment the turn starts, so a reload knows which
 *      stream to reopen before any API has answered. The frame cursor is kept
 *      beside it and is used for RECONNECTS — a dropped connection inside a
 *      live session, where the transcript is still in memory. A reload replays
 *      the turn FROM THE START instead, because the transcript went with the
 *      page and a cursor is a claim to already have those frames; the reasoning
 *      is written out over `attach` in `stores/agent.ts`, and the end-to-end
 *      suite is what found it. The cursor is per RUN either way, because the
 *      id counter restarts every turn and a cursor inherited across turns
 *      silently drops the whole of the next one —
 *      `docs/specs/stream-contract.md` § 3 calls that out as a client
 *      obligation, and `recallCursor` discharges it structurally.
 *   3. THE VIEW UNMOUNTING IS NOT A DISCONNECT. Clicking Explorer collapses
 *      this panel; the stream is module state in the store and keeps running,
 *      so coming back shows the turn where it got to rather than replaying it.
 *      It is closed when the workspace changes, or when the turn ends.
 *   4. A RUN THAT STARTS AFTER THIS PANEL MOUNTED IS ADOPTED. The panel used
 *      to attach exactly once, on the mount that first selected a thread —
 *      and a brief's first run starts at the END of provisioning, minutes
 *      later (T111 measured 209 s), so the obvious thing to do while waiting
 *      was to open this panel and watch it show nothing until a reload.
 *      `watchForRun` polls the active thread and `adoptActiveRun` attaches to
 *      whatever it finds running; both are in `stores/agent.ts`, where the
 *      reasoning is written out.
 *
 * WHERE THE EXPLAIN PANEL WENT. This view used to BE `AIDocPanel` — right-click
 * → Explain Selection. That flow still works and still lands here: when a
 * selection is waiting, the explain panel takes the top half and the
 * conversation keeps the rest. It is still speaking the quarantined `ai-*`
 * socket events (`lib/ai-events.ts`); porting it to `assist:request/chunk/done`
 * is T075's follow-up and is NOT this task — the three panels that speak those
 * events have three different reply shapes, and one of them (`AISuggestions`)
 * is inside the editor's render path.
 */

'use client';

import { useEffect, useState } from 'react';

import { Bot, List, Plus, RefreshCw } from 'lucide-react';

import { AIDocPanel } from '@/components/ai/AIDocPanel';
import { useRenderCount } from '@/hooks/use-render-count';
import { cn } from '@/lib/utils';
import {
  selectActiveRun,
  selectActiveThreadId,
  selectMessages,
  selectStream,
  useAgentStore,
  type TranscriptEntry,
} from '@/stores/agent';
import {
  selectActiveLanguage,
  selectActivePath,
  selectSocket,
  useWorkspaceStore,
} from '@/stores/workspace';
import { useWorkbenchUi } from '@/stores/workbench-ui';

import { Composer } from './composer';
import { Markdown } from './markdown';
import { RunDetail } from './run-timeline';
import { ThreadList } from './thread-list';

function UserMessage({ entry }: { entry: TranscriptEntry }) {
  return (
    <div
      data-testid="agent-message"
      data-role="user"
      className={cn(
        'rounded-lg border border-white/[0.06] bg-white/[0.04] px-2 py-1.5 text-[12px] leading-relaxed text-vessel-text',
        entry.pending && 'opacity-60',
      )}
    >
      <p className="whitespace-pre-wrap">{entry.content}</p>
    </div>
  );
}

function AssistantMessage({ entry }: { entry: TranscriptEntry }) {
  // The run this message came out of, when this session watched it. A thread
  // read back from the API after a restart has messages and no timelines, and
  // that is honest: the work happened in a session that is over.
  const run = useAgentStore((s) => (entry.runId ? (s.runs[entry.runId] ?? null) : null));

  return (
    <div data-testid="agent-message" data-role="assistant" className="space-y-1.5">
      {run && <RunDetail run={run} live={false} />}
      <Markdown text={entry.content} />
    </div>
  );
}

/** One line about the connection, shown only when it is not simply working. */
function StreamNotice() {
  const stream = useAgentStore(selectStream);
  const run = useAgentStore(selectActiveRun);

  if (!run || run.done) return null;
  if (stream.status !== 'reconnecting' && stream.status !== 'error') return null;

  return (
    <p
      data-testid="agent-stream-status"
      data-status={stream.status}
      className={cn(
        'rounded-md px-2 py-1 text-[11px]',
        stream.status === 'error'
          ? 'bg-vessel-danger/10 text-vessel-danger'
          : 'bg-vessel-warn/10 text-vessel-warn',
      )}
    >
      {stream.status === 'error'
        ? 'Lost the run stream. The run is still going — reload to rejoin it.'
        : `Reconnecting to the run (attempt ${stream.failures})…`}
    </p>
  );
}

function Transcript() {
  const messages = useAgentStore(selectMessages);
  const run = useAgentStore(selectActiveRun);
  const threadId = useAgentStore(selectActiveThreadId);
  const state = useAgentStore((s) => s.messagesState);
  const error = useAgentStore((s) => s.error);

  // The live turn is rendered SEPARATELY from the transcript and only while it
  // is live: the moment it ends its prose becomes an assistant message, and
  // rendering both would show every answer twice.
  //
  // AND ONLY IN ITS OWN THREAD. Starting a new thread while a turn is running
  // does not stop the turn — nothing here stops a turn but Stop — so without
  // the thread check the old turn's timeline would go on filling in under a
  // conversation it has nothing to do with.
  const liveRun = run && !run.terminal && run.threadId === threadId ? run : null;
  const elsewhere = run !== null && !run.terminal && run.threadId !== threadId;

  return (
    <div
      data-testid="agent-transcript"
      className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2"
    >
      {state === 'loading' && messages.length === 0 && (
        <p className="text-[11px] text-vessel-muted/60">Loading the thread…</p>
      )}

      {state === 'ready' && messages.length === 0 && !liveRun && (
        <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
          <Bot className="size-6 text-vessel-muted/30" aria-hidden="true" />
          <p className="text-[11px] leading-relaxed text-vessel-muted/70">
            Ask the agent to build, change or explain something in this
            workspace. It works in the container, and a turn keeps going if you
            close the tab.
          </p>
        </div>
      )}

      {messages.map((entry) =>
        entry.role === 'user' ? (
          <UserMessage key={entry.id} entry={entry} />
        ) : (
          <AssistantMessage key={entry.id} entry={entry} />
        ),
      )}

      {liveRun && <RunDetail run={liveRun} live />}
      {elsewhere && (
        <p data-testid="agent-run-elsewhere" className="text-[11px] text-vessel-muted/70">
          A turn is still running in another thread. Stop still applies to it.
        </p>
      )}
      <StreamNotice />

      {error && (
        <p data-testid="agent-error" className="text-[11px] text-vessel-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export function AgentView({ workspaceId }: { workspaceId: string }) {
  useRenderCount('agent-view');

  const [showThreads, setShowThreads] = useState(false);

  const setWorkspace = useAgentStore((s) => s.setWorkspace);
  const newThread = useAgentStore((s) => s.newThread);
  const refreshThreads = useAgentStore((s) => s.refreshThreads);
  const threadTitle = useAgentStore(
    (s) => s.threads.find((t) => t.id === s.activeThreadId)?.title ?? null,
  );

  // The explain-selection flow still arrives through the UI store. See the
  // header: it keeps its panel, above the conversation, only while it has
  // something to explain.
  const socket = useWorkspaceStore(selectSocket);
  const activePath = useWorkspaceStore(selectActivePath);
  const language = useWorkspaceStore(selectActiveLanguage);
  const selection = useWorkbenchUi((s) => s.aiSelection);
  const setAiSelection = useWorkbenchUi((s) => s.setAiSelection);

  useEffect(() => {
    setWorkspace(workspaceId);
    const store = useAgentStore.getState();
    // The stream FIRST: a turn that is running now is producing frames now, and
    // the history behind it is not going anywhere. `resume` is a no-op unless
    // this tab was watching a run when it was last alive.
    void store.resume();
    // ONLY WHEN THERE IS NOTHING YET. This component is unmounted and remounted
    // every time the activity bar switches away and back, and a thread list
    // refetched on each glance at the explorer is a request per click for an
    // answer that has not changed. The header's Refresh is there for when it
    // has.
    if (store.threadsState === 'idle' || store.threadsState === 'error') {
      void store.refreshThreads();
    }
    // THE CLEANUP STOPS THE POLL AND NOTHING ELSE. Unmounting happens every
    // time somebody clicks Explorer, and a run must not lose its reader for
    // that (rule 3) — `stopWatch` clears an interval and never touches the
    // stream. A remount starts a fresh one, and the store keeps exactly one
    // however many times it is asked.
    return store.watchForRun();
  }, [workspaceId, setWorkspace]);

  return (
    <div className="flex h-full flex-col" data-testid="agent-view">
      {selection && (
        <div className="h-1/2 shrink-0 overflow-hidden border-b border-white/[0.06]">
          <AIDocPanel
            socket={socket}
            selection={selection}
            filename={activePath ?? ''}
            language={language}
            onClear={() => setAiSelection('')}
          />
        </div>
      )}

      <header className="ide-panel-header flex shrink-0 items-center gap-x-1 px-2 py-2 text-[11px] font-semibold uppercase tracking-widest text-vessel-muted">
        <span className="min-w-0 flex-1 truncate normal-case tracking-normal">
          {threadTitle ?? 'Agent'}
        </span>
        <button
          type="button"
          data-testid="agent-threads-toggle"
          aria-label="Threads"
          aria-pressed={showThreads}
          title="Threads"
          onClick={() => setShowThreads((value) => !value)}
          className="rounded p-1 hover:bg-white/[0.06] hover:text-vessel-text"
        >
          <List className="size-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="agent-new-thread-header"
          aria-label="New thread"
          title="New thread"
          onClick={() => void newThread()}
          className="rounded p-1 hover:bg-white/[0.06] hover:text-vessel-text"
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="agent-refresh"
          aria-label="Refresh threads"
          title="Refresh threads"
          onClick={() => void refreshThreads()}
          className="rounded p-1 hover:bg-white/[0.06] hover:text-vessel-text"
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
        </button>
      </header>

      {showThreads && <ThreadList onPicked={() => setShowThreads(false)} />}

      <Transcript />
      <Composer />
    </div>
  );
}
