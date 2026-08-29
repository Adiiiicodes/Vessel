/**
 * The threads / turns / runs routes, and the normalising that stands between
 * this panel and a contract that is being written next door.
 *
 * WHY THERE IS A NORMALISER AT ALL. T097 owns these seven routes and had not
 * landed when this was written: the SSE half is specified to the byte in
 * `docs/specs/stream-contract.md` and `packages/contract/src/events/stream.ts`,
 * and the JSON half — what `GET /threads/:id` actually puts around a list of
 * messages — is not written down anywhere yet. So the shapes below are read
 * LENIENTLY: a thread's id may arrive as `id` or `threadId`, a detail response
 * may put its messages at the top level or under `messages`, a run may be
 * `run`, `activeRun` or the newest member of `runs`. Every one of those is a
 * shape some route in this repository already uses.
 *
 * That leniency is deliberately confined to this file. Everything above it —
 * the store, the reducers, the view — works on the three interfaces at the top
 * and never touches a response body, so when T097 publishes its contract the
 * correction is here and nowhere else.
 *
 * `runStatusIsLive` is the one piece of vocabulary that is NOT a guess:
 * `queued | running | succeeded | succeeded_with_warnings | failed | cancelled`
 * is `runs_status_check` from migration 0007, recorded in `.agent/memory.md`.
 */

import { api } from './api-client';
import { API_BASE_URL } from './constants';

// ─────────────────────────────────────────────────────────────────────────────
// What the panel works in
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the user is asking for. `build` makes the agent change the workspace,
 * `chat` answers without touching it, `refine` iterates on what the last turn
 * produced. It rides on `POST /threads/:id/turns` as `intent` and the engine
 * picks the agent from it.
 */
export type TurnIntent = 'build' | 'chat' | 'refine';

export const TURN_INTENTS: readonly TurnIntent[] = ['build', 'chat', 'refine'];

/** The run vocabulary of migration 0007 — NOT the workspace's. */
export type RunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'succeeded_with_warnings'
  | 'failed'
  | 'cancelled';

/** The two statuses a stream can still be opened for. */
export function runStatusIsLive(status: string | null | undefined): boolean {
  return status === 'queued' || status === 'running';
}

export interface AgentThread {
  id: string;
  title: string;
  /** ISO-8601. Used only for ordering, so an absent one sorts last. */
  updatedAt: string | null;
  createdAt: string | null;
  messageCount: number | null;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string | null;
  /** The run that produced an assistant message, when the API names one. */
  runId: string | null;
}

export interface AgentRunSummary {
  id: string;
  status: RunStatus | string;
  intent: TurnIntent | string | null;
  costUsd: number | null;
  error: string | null;
}

export interface ThreadDetail {
  thread: AgentThread;
  messages: AgentMessage[];
  /** The run to reopen a stream for, when one is still live. */
  run: AgentRunSummary | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading a response leniently
// ─────────────────────────────────────────────────────────────────────────────

type Bag = Record<string, unknown>;

const bag = (value: unknown): Bag =>
  typeof value === 'object' && value !== null ? (value as Bag) : {};

function str(source: Bag, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

function num(source: Bag, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    // `cost_usd` is `NUMERIC` and node-postgres hands a NUMERIC across as a
    // string so the decimal survives the trip. Reading only `number` here would
    // silently show every run as costing nothing.
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
}

function list(source: Bag, ...keys: string[]): unknown[] {
  for (const key of keys) {
    const value = source[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

export function toThread(raw: unknown): AgentThread {
  const source = bag(raw);
  return {
    id: str(source, 'id', 'threadId') ?? '',
    title: str(source, 'title', 'name') ?? 'Untitled thread',
    updatedAt: str(source, 'updatedAt', 'updated_at', 'lastMessageAt', 'last_message_at'),
    createdAt: str(source, 'createdAt', 'created_at'),
    messageCount: num(source, 'messageCount', 'message_count'),
  };
}

export function toMessage(raw: unknown, index: number): AgentMessage {
  const source = bag(raw);
  const role = str(source, 'role', 'author', 'sender');
  return {
    id: str(source, 'id', 'messageId') ?? `m-${index}`,
    role: role === 'user' || role === 'assistant' || role === 'system' ? role : 'assistant',
    content: str(source, 'content', 'text', 'body') ?? '',
    createdAt: str(source, 'createdAt', 'created_at'),
    runId: str(source, 'runId', 'run_id', 'generationId', 'generation_id'),
  };
}

export function toRun(raw: unknown): AgentRunSummary | null {
  const source = bag(raw);
  const id = str(source, 'id', 'runId', 'run_id');
  if (!id) return null;
  return {
    id,
    status: str(source, 'status', 'state') ?? 'running',
    intent: str(source, 'intent', 'agent', 'kind'),
    costUsd: num(source, 'costUsd', 'cost_usd'),
    error: str(source, 'error', 'errorMessage', 'message'),
  };
}

/**
 * The run a thread detail says is still going, whatever it called it.
 *
 * Prefers an explicit `run`/`activeRun`/`currentRun`, then the newest LIVE
 * member of a `runs` array. A finished run is deliberately not returned: this
 * function's only caller is the one deciding whether to reopen a stream, and
 * reopening one for a run that has already sent `done` is a request that can
 * only answer with a synthetic `done`.
 */
export function liveRunOf(source: Bag): AgentRunSummary | null {
  for (const key of ['run', 'activeRun', 'currentRun', 'latestRun']) {
    const candidate = toRun(source[key]);
    if (candidate && runStatusIsLive(candidate.status)) return candidate;
  }
  const runs = list(source, 'runs').map(toRun).filter((r): r is AgentRunSummary => r !== null);
  return runs.find((run) => runStatusIsLive(run.status)) ?? null;
}

export function toThreadDetail(raw: unknown, fallbackId: string): ThreadDetail {
  const source = bag(raw);
  const threadSource = source.thread !== undefined ? source.thread : source;
  const thread = toThread(threadSource);
  return {
    thread: { ...thread, id: thread.id || fallbackId },
    messages: list(source, 'messages', 'items', 'history').map(toMessage),
    run: liveRunOf(source),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The routes
// ─────────────────────────────────────────────────────────────────────────────

export async function listThreads(workspaceId: string): Promise<AgentThread[]> {
  const body = await api.get<unknown>(`/workspaces/${workspaceId}/threads`);
  const source = Array.isArray(body) ? { items: body } : bag(body);
  return list(source, 'threads', 'items', 'data')
    .map(toThread)
    .filter((thread) => thread.id !== '');
}

export async function createThread(
  workspaceId: string,
  title: string,
): Promise<AgentThread> {
  const body = await api.post<unknown>(`/workspaces/${workspaceId}/threads`, { title });
  const source = bag(body);
  return toThread(source.thread !== undefined ? source.thread : source);
}

export async function getThread(threadId: string): Promise<ThreadDetail> {
  const body = await api.get<unknown>(`/threads/${threadId}`);
  return toThreadDetail(body, threadId);
}

/**
 * Start a turn. `202 Accepted` with the run's id — the work has not happened,
 * a place to watch it has been made.
 */
export async function startTurn(
  threadId: string,
  prompt: string,
  intent: TurnIntent,
): Promise<string> {
  const body = await api.post<unknown>(`/threads/${threadId}/turns`, { prompt, intent });
  const source = bag(body);
  const runId = str(source, 'runId', 'run_id', 'id') ?? str(bag(source.run), 'id', 'runId');
  if (!runId) throw new Error('the turn was accepted without naming a run');
  return runId;
}

export async function getRun(runId: string): Promise<AgentRunSummary | null> {
  const body = await api.get<unknown>(`/runs/${runId}`);
  const source = bag(body);
  return toRun(source.run !== undefined ? source.run : source);
}

/**
 * Stop a run. THE ONLY CALLER IS THE STOP BUTTON (and the palette command that
 * shares its handler) — closing a tab, unmounting the panel and navigating away
 * all leave the run alone. See the header of `stream-client.ts`.
 */
export async function cancelRun(runId: string): Promise<void> {
  await api.post<unknown>(`/runs/${runId}/cancel`);
}

/** Where the turn's events are. Absolute, because `fetch` is called directly. */
export function runEventsUrl(runId: string): string {
  return `${API_BASE_URL}/runs/${runId}/events`;
}
