/**
 * The agent conversation: threads, the transcript, and the one run in flight.
 *
 * A THIRD STORE, and for the same reason there are two already. `stores/
 * workspace.ts` is wiped and rebuilt on every socket connection — that is what
 * makes a reconnect cheap — and a conversation must not be. `stores/
 * workbench-ui.ts` is layout, persisted to localStorage, and a transcript is
 * neither. So the agent gets its own, with its own lifetime: it is keyed by
 * workspace and it survives the socket dropping, because the turn it is
 * watching does too.
 *
 * THE REDUCER IS A PURE FUNCTION AND IT IS EXPORTED. `applyFrame(run, frame)`
 * takes a `RunView` and one decoded SSE frame and answers a new `RunView`. It
 * is where every one of the nineteen contract events becomes a piece of visible
 * state, it is the part of this feature most likely to be wrong, and a pure
 * function of two values is the only version of it that can be tested without a
 * browser, a socket and a container. The store's job around it is I/O.
 *
 * WHAT SURVIVES A RELOAD, AND HOW. Three facts, in three different places, and
 * they are not interchangeable:
 *
 *   the transcript      the server's, read back with `GET /threads/:id`
 *   the run in flight   this tab's, in sessionStorage (`recallRun`) — a run is
 *                       being WATCHED here, which is not a fact the server has
 *   the cursor          this tab's too, and per-run, so a new turn can never
 *                       inherit the last one's `Last-Event-ID`
 *
 * `resume()` uses all three: the stored run reopens its stream with replay, the
 * thread detail refills the history behind it, and the frames after the cursor
 * arrive live on the same connection because the replay endpoint tails.
 *
 * NOTHING HERE CANCELS A RUN EXCEPT `stop()`. Unmounting, navigating and
 * closing the tab all leave the agent working; see the header of
 * `lib/stream-client.ts`.
 */

'use client';

import { create } from 'zustand';

import type {
  RunCancelReason,
  StreamCostUpdatePayload,
  StreamToolCallPayload,
  StreamToolResultPayload,
  ToolStatus,
  TokenUsage,
} from '@vessel/contract';
import { StreamEvents } from '@vessel/contract';

import {
  cancelRun,
  createThread,
  getThread,
  listThreads,
  runEventsUrl,
  runStatusIsLive,
  startTurn,
  type AgentMessage,
  type AgentThread,
  type TurnIntent,
} from '@/lib/agent-api';
import { getToken, isApiError, refreshSession } from '@/lib/api-client';
import {
  RunStream,
  forgetCursor,
  noteRun,
  recallCursor,
  recallRun,
  type DecodedFrame,
  type StreamStatus,
} from '@/lib/stream-client';

// ─────────────────────────────────────────────────────────────────────────────
// What a run looks like on the screen
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One row of the live timeline.
 *
 * A discriminated union rather than a bag with optional fields, because the
 * three kinds render as three different things — a tool row with a status, a
 * file chip, a one-line notice — and a renderer switching on `kind` cannot show
 * a half-filled row of the wrong sort.
 *
 * `seq` is this run's own arrival counter, not the SSE `id`: replayed frames
 * carry their original ids and a synthesised `done` may carry none at all, so
 * ordering by `id` would put a replayed tail in the wrong place the first time
 * the server had to invent a frame.
 */
export type TimelineEntry =
  | {
      kind: 'tool';
      /** The `callId` — what pairs a start with its result. */
      key: string;
      seq: number;
      name: string;
      status: ToolStatus;
      input: Record<string, unknown> | null;
      durationMs: number | null;
      error: string | null;
    }
  | { kind: 'file'; key: string; seq: number; path: string }
  | {
      kind: 'note';
      key: string;
      seq: number;
      tone: 'status' | 'plan' | 'preview' | 'backend' | 'question' | 'permission' | 'error';
      text: string;
      /** A preview's URL, when the note has somewhere to go. */
      href: string | null;
    };

export interface RunView {
  runId: string;
  threadId: string;
  intent: TurnIntent;
  /** Started here, in epoch ms, for the elapsed clock and the stop latency. */
  startedAt: number;
  /** Reasoning, accumulated. Rendered in the collapsible thinking strip. */
  thinking: string;
  /** Assistant prose, accumulated. Rendered as markdown. */
  prose: string;
  timeline: TimelineEntry[];
  /** Every path the turn wrote, in order, deduplicated. */
  files: string[];
  cost: { costUsd: number; tokens: TokenUsage } | null;
  /** The latest `status` phase, for the one-line progress label. */
  phase: string | null;
  plan: string | null;
  previewUrl: string | null;
  error: { code: string; message: string } | null;
  cancelReason: RunCancelReason | null;
  /** `run_complete` / `run_error` / `run_cancelled` has arrived. */
  terminal: boolean;
  /** `done` has arrived. The stream is over and will not be reopened. */
  done: boolean;
  ok: boolean | null;
  /** Frames applied. The panel shows it while replaying, and tests count it. */
  frames: number;
  /**
   * The `Last-Event-ID` the stream was opened with. 0 means the turn was
   * replayed from its first frame — see `attach` for when that is right.
   */
  replayedFrom: number;
  /** True when this run was PICKED UP rather than started here: a page reload
   *  on top of a turn, or a thread whose run was still going when it was
   *  opened. It is what the panel's "resumed" line is about. */
  resumed: boolean;
  /** When `POST /runs/:id/cancel` went out, so the stop latency is measurable. */
  cancelSentAt: number | null;
  /** When the resulting `run_cancelled` arrived. */
  cancelledAt: number | null;
  seq: number;
}

export function emptyRun(
  runId: string,
  threadId: string,
  intent: TurnIntent,
  replayedFrom = 0,
  resumed = false,
  now = Date.now(),
): RunView {
  return {
    runId,
    threadId,
    intent,
    startedAt: now,
    thinking: '',
    prose: '',
    timeline: [],
    files: [],
    cost: null,
    phase: null,
    plan: null,
    previewUrl: null,
    error: null,
    cancelReason: null,
    terminal: false,
    done: false,
    ok: null,
    frames: 0,
    replayedFrom,
    resumed,
    cancelSentAt: null,
    cancelledAt: null,
    seq: 0,
  };
}

/** True while the turn can still produce something. */
export function runIsActive(run: RunView | null): boolean {
  return run !== null && !run.done && !run.terminal;
}

/**
 * Append a line, without inventing a blank one.
 *
 * The engine's `log` and `thinking` are line-oriented but do not agree about
 * whether the line ends in a newline — `log` frames from a container's stdout
 * carry one, the ones the pipeline writes itself do not. Joining blindly gives
 * a transcript that is double-spaced in half its paragraphs.
 */
function appendLine(accumulated: string, text: string): string {
  if (!text) return accumulated;
  if (!accumulated) return text;
  if (accumulated.endsWith('\n') || text.startsWith('\n')) return accumulated + text;
  return `${accumulated}\n${text}`;
}

const asBag = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

function note(
  run: RunView,
  tone: Extract<TimelineEntry, { kind: 'note' }>['tone'],
  text: string,
  href: string | null = null,
): TimelineEntry[] {
  return [
    ...run.timeline,
    { kind: 'note', key: `n-${run.seq}`, seq: run.seq, tone, text, href },
  ];
}

/**
 * One frame, applied.
 *
 * PURE, and immutable in the parts that are read by a selector: a tool result
 * replaces exactly the row it names and leaves every other row pointing at the
 * object it did before, which is what stops one `tool_result` re-rendering
 * fifty rows.
 *
 * Unknown event names are counted and otherwise ignored. The contract is
 * versioned and the engine is older than it: a frame this build has never heard
 * of is a thing to survive, not to throw on.
 */
export function applyFrame(run: RunView, frame: DecodedFrame): RunView {
  const next: RunView = { ...run, frames: run.frames + 1, seq: run.seq + 1 };
  const data = asBag(frame.data);

  switch (frame.event) {
    case StreamEvents.RunStart: {
      // The stream naming a DIFFERENT run than the one we opened is the
      // cross-turn hazard arriving from the other side. Say so rather than
      // silently interleaving two turns into one transcript.
      const runId = typeof data.runId === 'string' ? data.runId : run.runId;
      if (runId !== run.runId) {
        return {
          ...next,
          timeline: note(next, 'error', `this stream is serving run ${runId}`),
        };
      }
      return next;
    }

    case StreamEvents.Status: {
      // `text` is the human half and `phase` the machine one; the progress line
      // shows a person the sentence and falls back to the label.
      const text = typeof data.text === 'string' && data.text ? data.text : null;
      const phase = typeof data.phase === 'string' && data.phase ? data.phase : null;
      return { ...next, phase: text ?? phase ?? next.phase };
    }

    case StreamEvents.Thinking:
      return {
        ...next,
        thinking: appendLine(run.thinking, typeof data.text === 'string' ? data.text : ''),
      };

    case StreamEvents.Log:
      return {
        ...next,
        prose: appendLine(run.prose, typeof data.text === 'string' ? data.text : ''),
      };

    case StreamEvents.ToolCall: {
      const payload = frame.data as StreamToolCallPayload;
      const key = typeof payload?.callId === 'string' ? payload.callId : `call-${run.seq}`;
      const row: TimelineEntry = {
        kind: 'tool',
        key,
        seq: run.seq,
        name: typeof payload?.name === 'string' ? payload.name : 'tool',
        status: payload?.status ?? 'running',
        input: payload?.input ? (payload.input as Record<string, unknown>) : null,
        durationMs: null,
        error: null,
      };
      const at = run.timeline.findIndex((e) => e.kind === 'tool' && e.key === key);
      // A repeated start for the same callId UPDATES the row. The engine sends
      // `pending` then `running` for the same call, and two rows for one tool
      // is how a timeline starts lying about how much work happened.
      const timeline =
        at === -1
          ? [...run.timeline, row]
          : run.timeline.map((entry, index) =>
              index === at ? { ...row, seq: entry.seq } : entry,
            );
      return { ...next, timeline };
    }

    case StreamEvents.ToolResult: {
      const payload = frame.data as StreamToolResultPayload;
      const key = typeof payload?.callId === 'string' ? payload.callId : '';
      const at = run.timeline.findIndex((e) => e.kind === 'tool' && e.key === key);
      const patch = {
        status: (payload?.status ?? 'completed') as ToolStatus,
        durationMs: typeof payload?.durationMs === 'number' ? payload.durationMs : null,
        error: typeof payload?.error === 'string' ? payload.error : null,
      };
      if (at === -1) {
        // A result for a start we never saw. Possible whenever a cursor lands
        // between the two — show the tool rather than dropping it.
        return {
          ...next,
          timeline: [
            ...run.timeline,
            {
              kind: 'tool',
              key: key || `result-${run.seq}`,
              seq: run.seq,
              name: typeof payload?.name === 'string' ? payload.name : 'tool',
              input: null,
              ...patch,
            },
          ],
        };
      }
      return {
        ...next,
        timeline: run.timeline.map((entry, index) =>
          index === at && entry.kind === 'tool' ? { ...entry, ...patch } : entry,
        ),
      };
    }

    case StreamEvents.FileWrite: {
      const path = typeof data.path === 'string' ? data.path : '';
      if (!path) return next;
      return {
        ...next,
        files: run.files.includes(path) ? run.files : [...run.files, path],
        timeline: [
          ...run.timeline,
          { kind: 'file', key: `f-${run.seq}`, seq: run.seq, path },
        ],
      };
    }

    case StreamEvents.PlanReady: {
      const summary = typeof data.summary === 'string' ? data.summary : '';
      return { ...next, plan: summary, timeline: note(next, 'plan', 'Plan ready') };
    }

    case StreamEvents.CostUpdate: {
      const payload = frame.data as StreamCostUpdatePayload;
      // Cumulative, not incremental — the contract says the engine re-sends the
      // running total, so this REPLACES rather than adds.
      return {
        ...next,
        cost: {
          costUsd: typeof payload?.costUsd === 'number' ? payload.costUsd : 0,
          tokens: payload?.tokens ?? {
            input: 0,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
      };
    }

    case StreamEvents.QuestionAsked: {
      const questions = Array.isArray(data.questions) ? data.questions.length : 0;
      return {
        ...next,
        timeline: note(
          next,
          'question',
          `The agent asked ${questions} question${questions === 1 ? '' : 's'}`,
        ),
      };
    }

    case StreamEvents.QuestionResolved:
      return {
        ...next,
        timeline: note(
          next,
          'question',
          `Questions resolved by ${typeof data.source === 'string' ? data.source : 'the server'}`,
        ),
      };

    case StreamEvents.PermissionAsked:
      return {
        ...next,
        timeline: note(
          next,
          'permission',
          `Permission requested: ${typeof data.action === 'string' ? data.action : 'an action'}`,
        ),
      };

    case StreamEvents.PermissionResolved:
      return {
        ...next,
        timeline: note(
          next,
          'permission',
          `Permission ${typeof data.decision === 'string' ? data.decision : 'resolved'}`,
        ),
      };

    case StreamEvents.PreviewReady: {
      const url = typeof data.url === 'string' ? data.url : null;
      return {
        ...next,
        previewUrl: url,
        timeline: note(next, 'preview', 'Preview ready', url),
      };
    }

    case StreamEvents.BackendState:
      return {
        ...next,
        timeline: note(
          next,
          'backend',
          `Backend ${typeof data.state === 'string' ? data.state : 'changed'}`,
        ),
      };

    case StreamEvents.RunComplete:
      return {
        ...next,
        terminal: true,
        ok: data.ok !== false,
        previewUrl: typeof data.previewUrl === 'string' ? data.previewUrl : next.previewUrl,
        cost:
          typeof data.costUsd === 'number'
            ? {
                costUsd: data.costUsd,
                tokens: next.cost?.tokens ?? {
                  input: 0,
                  output: 0,
                  reasoning: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
              }
            : next.cost,
      };

    case StreamEvents.RunError: {
      const message = typeof data.message === 'string' ? data.message : 'the run failed';
      return {
        ...next,
        terminal: true,
        ok: false,
        error: { code: typeof data.code === 'string' ? data.code : 'error', message },
        timeline: note(next, 'error', message),
      };
    }

    case StreamEvents.RunCancelled: {
      const reason = (typeof data.reason === 'string' ? data.reason : 'user') as RunCancelReason;
      return {
        ...next,
        terminal: true,
        // A cancel is NOT a failure — the contract is explicit about it, and
        // `ok: false` here is what put a permanent red chip in codex's history.
        ok: next.ok,
        cancelReason: reason,
        cancelledAt: Date.now(),
      };
    }

    case StreamEvents.Done:
      return { ...next, done: true };

    default:
      return next;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The transcript
// ─────────────────────────────────────────────────────────────────────────────

export interface TranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string | null;
  /** Set on an assistant entry produced by a run this session watched. */
  runId: string | null;
  /** True while the server has not confirmed it. */
  pending?: boolean;
}

function fromMessage(message: AgentMessage): TranscriptEntry {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    runId: message.runId,
  };
}

/** What an assistant entry says when a run ended without prose. */
function closingText(run: RunView): string {
  if (run.error) return run.error.message;
  if (run.cancelReason) {
    return run.cancelReason === 'user'
      ? 'Stopped.'
      : `Stopped by the server (${run.cancelReason.replace(/_/g, ' ')}).`;
  }
  if (run.files.length) {
    return `Done — ${run.files.length} file${run.files.length === 1 ? '' : 's'} written.`;
  }
  return 'Done.';
}

// ─────────────────────────────────────────────────────────────────────────────
// The store
// ─────────────────────────────────────────────────────────────────────────────

export type LoadState = 'idle' | 'loading' | 'ready' | 'error';

export interface AgentStore {
  workspaceId: string | null;

  threads: AgentThread[];
  threadsState: LoadState;
  activeThreadId: string | null;

  messages: TranscriptEntry[];
  messagesState: LoadState;

  /** Every run this session has watched, by id, so a finished turn keeps its
   *  timeline under the assistant message it produced. */
  runs: Record<string, RunView>;
  /** The run whose stream is open, or the last one until a new turn starts. */
  activeRunId: string | null;

  stream: { status: StreamStatus; failures: number; lastEventId: number };

  draft: string;
  intent: TurnIntent;
  sending: boolean;
  /** The last thing that went wrong, for a line the user can read. */
  error: string | null;

  /** Bumped by `focusComposer()`; the composer watches it and takes focus. */
  focusToken: number;

  setWorkspace(workspaceId: string): void;
  refreshThreads(): Promise<void>;
  newThread(title?: string): Promise<void>;
  selectThread(threadId: string): Promise<void>;
  setDraft(draft: string): void;
  setIntent(intent: TurnIntent): void;
  send(): Promise<void>;
  stop(): Promise<void>;
  /** Reopen the stream this tab was watching before the page reloaded. */
  resume(): Promise<void>;
  /** Stop listening. Never cancels. Called on unmount. */
  detach(): void;
  focusComposer(): void;
  reset(): void;
}

/**
 * THE STREAM IS NOT IN THE STORE.
 *
 * It is a live object with a socket behind it; putting it in the state would
 * make every subscriber a subscriber to a thing that cannot be compared, and
 * `set({stream})` on every frame would defeat the whole point of selecting.
 * The store holds the run's STATE; this module-level handle holds the
 * connection, exactly as `use-terminal-stream` holds its emulators.
 */
let live: RunStream | null = null;

function closeLive(): void {
  live?.close();
  live = null;
}

const initial = {
  workspaceId: null,
  threads: [],
  threadsState: 'idle' as LoadState,
  activeThreadId: null,
  messages: [],
  messagesState: 'idle' as LoadState,
  runs: {} as Record<string, RunView>,
  activeRunId: null,
  stream: { status: 'idle' as StreamStatus, failures: 0, lastEventId: 0 },
  draft: '',
  intent: 'build' as TurnIntent,
  sending: false,
  error: null,
  focusToken: 0,
};

const messageOf = (error: unknown): string =>
  isApiError(error)
    ? error.error
    : error instanceof Error
      ? error.message
      : 'something went wrong';

export const useAgentStore = create<AgentStore>()((set, get) => {
  /** Fold one frame into the named run, and finalise the turn when it ends. */
  function onFrame(runId: string, frame: DecodedFrame): void {
    const state = get();
    const before = state.runs[runId];
    if (!before) return;

    const after = applyFrame(before, frame);
    const patch: Partial<AgentStore> = { runs: { ...state.runs, [runId]: after } };

    // The turn ended: its prose becomes an assistant message, once. Written on
    // the TERMINAL event rather than on `done`, because `done` also arrives on
    // a replay of an already-finished run and the guard below is what keeps
    // that from producing a second copy.
    if (after.terminal && !before.terminal) {
      // AN ASSISTANT message for this run — the USER's message carries the run
      // id too (it is the turn it started), so a bare `m.runId === runId` test
      // matches the prompt and the answer is never written. That is a bug the
      // store's own suite found, and it looked exactly like a silent agent.
      const already = state.messages.some((m) => m.role === 'assistant' && m.runId === runId);
      if (!already) {
        patch.messages = [
          ...state.messages,
          {
            id: `run-${runId}`,
            role: 'assistant',
            content: after.prose || closingText(after),
            createdAt: new Date().toISOString(),
            runId,
          },
        ];
      }
    }

    set(patch);
  }

  /**
   * Open (or keep) the stream for a run.
   *
   * WHERE A RESUMED STREAM STARTS, AND WHY IT IS USUALLY 0 — this is the one
   * thing about `Last-Event-ID` that is easy to get exactly backwards, and the
   * end-to-end suite is what found it.
   *
   * A cursor is a claim: "I already have every frame up to N." That claim is
   * true for a RECONNECT — a dropped connection inside a live session, where
   * the transcript is still in memory and re-sending it would duplicate every
   * row — and `RunStream` makes it on its own, from the id it last saw.
   *
   * It is FALSE after a page reload. The store is new, `runs` is empty, and the
   * transcript the cursor indexes went with the old JavaScript heap. Opening at
   * the stored cursor there gets you the tail of a turn and nothing before it:
   * a panel showing the second half of the tool timeline and no explanation of
   * where the first half went. The replay buffer holds the whole turn
   * byte-for-byte precisely so it can be asked for again.
   *
   * So the rule is one line: USE THE CURSOR ONLY IF THE FRAMES IT COVERS ARE
   * STILL HERE. The stored cursor's other half — which run, in which thread —
   * is what a reload actually needs, and it is used unconditionally.
   */
  function attach(
    runId: string,
    threadId: string,
    intent: TurnIntent,
    options: { resume?: boolean } = {},
  ): void {
    // Already watching this exact run. Remounting the view — which happens
    // every time the side bar switches away and back — must not tear down a
    // working connection and replay everything it already has.
    const watching =
      live?.runId === runId &&
      live.state !== 'done' &&
      live.state !== 'error' &&
      live.state !== 'closed';
    if (watching) return;

    closeLive();

    const known = get().runs[runId];
    const from = options.resume && known ? recallCursor(runId) : 0;
    if (!options.resume) noteRun(runId, { threadId, intent });

    set((state) => ({
      activeRunId: runId,
      // A rerun of the same id keeps whatever it already accumulated, so a
      // reconnect adds to the transcript instead of restarting it.
      runs: state.runs[runId]
        ? state.runs
        : {
            ...state.runs,
            [runId]: emptyRun(runId, threadId, intent, from, options.resume === true),
          },
      stream: { status: 'connecting', failures: 0, lastEventId: from },
    }));

    live = new RunStream({
      runId,
      url: runEventsUrl(runId),
      token: getToken,
      lastEventId: from,
      onUnauthorized: async () => (await refreshSession()) !== null,
      onFrame: (frame) => onFrame(runId, frame),
      onStatus: (status, detail) =>
        set({
          stream: {
            status,
            failures: detail.failures,
            lastEventId: detail.lastEventId,
          },
        }),
    }).start();
  }

  return {
    ...initial,

    setWorkspace: (workspaceId) => {
      if (get().workspaceId === workspaceId) return;
      closeLive();
      set({ ...initial, workspaceId });
    },

    refreshThreads: async () => {
      const workspaceId = get().workspaceId;
      if (!workspaceId) return;
      set({ threadsState: 'loading' });
      try {
        const threads = await listThreads(workspaceId);
        set({ threads, threadsState: 'ready', error: null });
        // A workspace ALWAYS has a thread (migration 0007 creates one in the
        // same statement as the workspace), so an empty list is a real answer
        // about this deployment rather than a state to paper over.
        if (!get().activeThreadId && threads.length) {
          await get().selectThread(threads[0].id);
        }
      } catch (error) {
        set({ threadsState: 'error', error: messageOf(error) });
      }
    },

    newThread: async (title) => {
      const workspaceId = get().workspaceId;
      if (!workspaceId) return;
      try {
        const thread = await createThread(
          workspaceId,
          title?.trim() || `Thread ${get().threads.length + 1}`,
        );
        set((state) => ({
          threads: [thread, ...state.threads.filter((t) => t.id !== thread.id)],
          activeThreadId: thread.id,
          messages: [],
          messagesState: 'ready',
          error: null,
        }));
        get().focusComposer();
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },

    selectThread: async (threadId) => {
      if (get().activeThreadId !== threadId) {
        // Switching threads stops WATCHING the other one's run. It does not
        // stop the run.
        closeLive();
        set({ activeThreadId: threadId, messages: [], activeRunId: null });
      }
      set({ messagesState: 'loading' });
      try {
        const detail = await getThread(threadId);
        set((state) => ({
          messages: detail.messages.map(fromMessage),
          messagesState: 'ready',
          error: null,
          threads: state.threads.some((t) => t.id === detail.thread.id)
            ? state.threads.map((t) => (t.id === detail.thread.id ? detail.thread : t))
            : [detail.thread, ...state.threads],
        }));
        if (detail.run && runStatusIsLive(detail.run.status)) {
          const intent = (detail.run.intent ?? get().intent) as TurnIntent;
          attach(detail.run.id, threadId, intent, { resume: true });
        }
      } catch (error) {
        set({ messagesState: 'error', error: messageOf(error) });
      }
    },

    setDraft: (draft) => set({ draft }),
    setIntent: (intent) => set({ intent }),

    send: async () => {
      const { draft, intent, activeThreadId, sending } = get();
      const prompt = draft.trim();
      if (!prompt || !activeThreadId || sending) return;
      if (runIsActive(get().runs[get().activeRunId ?? ''] ?? null)) return;

      const optimistic: TranscriptEntry = {
        id: `local-${Date.now()}`,
        role: 'user',
        content: prompt,
        createdAt: new Date().toISOString(),
        runId: null,
        pending: true,
      };
      set((state) => ({
        messages: [...state.messages, optimistic],
        draft: '',
        sending: true,
        error: null,
      }));

      try {
        const runId = await startTurn(activeThreadId, prompt, intent);
        set((state) => ({
          sending: false,
          messages: state.messages.map((m) =>
            m.id === optimistic.id ? { ...m, pending: false, runId } : m,
          ),
        }));
        attach(runId, activeThreadId, intent);
      } catch (error) {
        // Put the prompt back in the box. A composer that eats what it could
        // not send is a composer people stop trusting with a long prompt.
        set((state) => ({
          sending: false,
          draft: prompt,
          messages: state.messages.filter((m) => m.id !== optimistic.id),
          error: messageOf(error),
        }));
      }
    },

    stop: async () => {
      const state = get();
      const runId = state.activeRunId;
      const run = runId ? state.runs[runId] : null;
      if (!runId || !run || run.terminal) return;
      // EXACTLY ONCE. The button, the palette command and a double click all
      // land here, and a second cancel on a run that already took one is a
      // 404 or a 409 the user reads as a failure to stop.
      if (run.cancelSentAt !== null) return;

      set({ runs: { ...state.runs, [runId]: { ...run, cancelSentAt: Date.now() } } });
      try {
        await cancelRun(runId);
      } catch (error) {
        set((current) => {
          const latest = current.runs[runId];
          return {
            error: messageOf(error),
            // Let it be retried: the run is still going and the user still
            // wants it stopped.
            runs: latest ? { ...current.runs, [runId]: { ...latest, cancelSentAt: null } } : current.runs,
          };
        });
      }
    },

    resume: async () => {
      const pending = recallRun();
      if (!pending?.meta?.threadId) return;
      const { runId, meta } = pending;
      const threadId = meta.threadId;
      const intent = (meta.intent as TurnIntent) ?? 'build';

      set({ activeThreadId: threadId });
      // The stream first, the history second: the turn is producing frames NOW
      // and the transcript behind it is not going anywhere.
      attach(runId, threadId, intent, { resume: true });
      await get().selectThread(threadId);
    },

    detach: () => {
      closeLive();
      set({ stream: { status: 'idle', failures: 0, lastEventId: 0 } });
    },

    focusComposer: () => set((state) => ({ focusToken: state.focusToken + 1 })),

    reset: () => {
      closeLive();
      forgetCursor();
      set({ ...initial });
    },
  };
});

// ─────────────────────────────────────────────────────────────────────────────
// Selectors
// ─────────────────────────────────────────────────────────────────────────────

export const selectThreads = (s: AgentStore) => s.threads;
export const selectActiveThreadId = (s: AgentStore) => s.activeThreadId;
export const selectMessages = (s: AgentStore) => s.messages;
export const selectStream = (s: AgentStore) => s.stream;
export const selectDraft = (s: AgentStore) => s.draft;
export const selectIntent = (s: AgentStore) => s.intent;

export const selectActiveRun = (s: AgentStore): RunView | null =>
  s.activeRunId ? (s.runs[s.activeRunId] ?? null) : null;

/** True when there is a turn the Stop button applies to. */
export const selectRunning = (s: AgentStore): boolean => runIsActive(selectActiveRun(s));

/** Tests only — the store outlives a React tree and vitest reuses the module. */
export function resetAgentStore(): void {
  useAgentStore.getState().reset();
}
