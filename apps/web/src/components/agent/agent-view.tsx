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

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { List, Loader2, Plus, RefreshCw } from 'lucide-react';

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
  selectContainerState,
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
        'ml-auto w-fit max-w-[92%] rounded-2xl bg-vessel-text/[0.09] px-3 py-2 text-[0.8125rem] leading-relaxed text-vessel-text',
        entry.pending && 'opacity-70',
      )}
    >
      <p className="whitespace-pre-wrap break-words">{entry.content}</p>
    </div>
  );
}

function AssistantMessage({ entry }: { entry: TranscriptEntry }) {
  // The run this message came out of. After a reload the thread's newest run
  // is rebuilt from its summary and event log (`settleFinished` in the store);
  // older turns read back from the API have their messages and no timelines.
  const run = useAgentStore((s) => (entry.runId ? (s.runs[entry.runId] ?? null) : null));

  return (
    <div data-testid="agent-message" data-role="assistant" className="space-y-2">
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
        'rounded-xl px-3 py-2 text-xs',
        stream.status === 'error'
          ? 'bg-vessel-danger/10 text-vessel-danger'
          : 'bg-vessel-warn/10 text-vessel-warn',
      )}
    >
      {stream.status === 'error'
        ? 'Lost the run stream. The panel checks on the run every few seconds and shows how it ended.'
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
  const pendingBrief = useAgentStore((s) => s.pendingBrief);
  const losePendingBrief = useAgentStore((s) => s.losePendingBrief);
  const briefLost = useAgentStore((s) => s.lostBrief);
  const containerState = useWorkspaceStore(selectContainerState);

  // A boot that failed will never start the brief's run. Say so, or the panel
  // just goes blank and the brief looks lost.
  useEffect(() => {
    if (containerState === 'error') losePendingBrief();
  }, [containerState, losePendingBrief]);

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
  const briefWaiting = pendingBrief !== null && messages.length === 0 && !liveRun;

  // STICK TO THE BOTTOM while the reader is there. A long first turn pushes
  // everything a follow-up adds below the fold, and the panel looked idle while
  // the agent worked. Scrolled up to read? It stays put. A new turn starting
  // snaps back down, since that is what the reader just asked for.
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const seenRun = useRef<string | null>(null);
  const liveRunId = liveRun?.runId ?? null;
  useLayoutEffect(() => {
    if (liveRunId && liveRunId !== seenRun.current) stuck.current = true;
    seenRun.current = liveRunId;
    const el = scroller.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  });

  return (
    <div
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
      data-testid="agent-transcript"
      className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2"
    >
      {state === 'loading' && messages.length === 0 && (
        <p className="p-1 text-xs text-vessel-muted">Loading the thread…</p>
      )}

      {briefWaiting && (
        <>
          <UserMessage entry={{ id: 'brief', role: 'user', content: pendingBrief, createdAt: null, runId: null }} />
          <div data-testid="agent-brief-pending" className="flex items-center gap-1.5 text-xs text-vessel-muted">
            <Loader2 className="size-3.5 shrink-0 animate-spin text-vessel-dim" aria-hidden="true" />
            <span>Booting the workspace (about 2-3 min). The agent starts on this brief when it is up.</span>
          </div>
        </>
      )}

      {briefLost !== null && messages.length === 0 && !liveRun && (
        <>
          <UserMessage entry={{ id: 'brief', role: 'user', content: briefLost, createdAt: null, runId: null }} />
          <p data-testid="agent-brief-failed" className="text-xs text-vessel-danger">
            The workspace did not finish booting, so the agent never started on this brief. Create the workspace again from the dashboard.
          </p>
        </>
      )}

      {state === 'ready' && messages.length === 0 && !liveRun && !briefWaiting && briefLost === null && (
        <p className="p-1 text-[0.8125rem] leading-relaxed text-vessel-muted">
          Ask the agent to build, change or explain something in this
          workspace. It works in the container, and a turn keeps going if you
          close the tab.
        </p>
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
        <p data-testid="agent-run-elsewhere" className="text-xs text-vessel-muted">
          A turn is still running in another thread. Stop still applies to it.
        </p>
      )}
      <StreamNotice />

      {error && (
        <p data-testid="agent-error" className="text-xs text-vessel-danger">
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
        <div className="h-1/2 shrink-0 overflow-hidden border-b border-vessel-line">
          <AIDocPanel
            socket={socket}
            selection={selection}
            filename={activePath ?? ''}
            language={language}
            onClear={() => setAiSelection('')}
          />
        </div>
      )}

      <header className="view-header pr-1.5">
        <span className="min-w-0 flex-1 truncate text-vessel-text">{threadTitle ?? 'Agent'}</span>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-testid="agent-threads-toggle"
            aria-label="Threads"
            aria-pressed={showThreads}
            title="Threads"
            onClick={() => setShowThreads((value) => !value)}
            className="icon-btn"
          >
            <List className="size-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="agent-new-thread-header"
            aria-label="New thread"
            title="New thread"
            onClick={() => void newThread()}
            className="icon-btn"
          >
            <Plus className="size-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="agent-refresh"
            aria-label="Refresh threads"
            title="Refresh threads"
            onClick={() => void refreshThreads()}
            className="icon-btn"
          >
            <RefreshCw className="size-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      {showThreads && <ThreadList onPicked={() => setShowThreads(false)} />}

      <Transcript />
      <Composer />
    </div>
  );
}
