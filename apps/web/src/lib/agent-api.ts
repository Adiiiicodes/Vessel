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

import type { AnswerEntry, TokenUsage } from '@vessel/contract';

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
  /**
   * THE LEDGER'S FIGURE, AS THE DECIMAL STRING THE API SENT. Never a number.
   *
   * `runs.cost_usd` is `NUMERIC`, summed from `llm_call_events` (T096), and
   * `docs/specs/stream-contract.md` § 5.4 says it in as many words: "a DECIMAL
   * STRING — do not parseFloat it for display maths". A `Number('0.041234')` is
   * not `0.041234`, and a bill that disagrees with the ledger it was summed
   * from in the fourth place is a bill nobody can reconcile. It is carried,
   * compared and formatted as text; `formatUsd` never sees a float.
   */
  costUsd: string | null;
  /** Prompt / completion / cached, when the run route reports them. */
  tokens: TokenUsage | null;
  error: string | null;
  /** `runs.summary.failure`: what the panel showed when the turn failed. */
  failure?: TurnFailure | null;
  /** `runs.summary.postTurn`: what the post-turn check found. Read leniently. */
  postTurn?: Record<string, unknown> | null;
  terminationReason?: string | null;
}

/**
 * The API's `TurnFailure` (`apps/api/…/run/turn-failure.ts`): the only failure
 * copy a client renders. `action` drives the button, never the words.
 */
export interface TurnFailure {
  code: string;
  title: string;
  detail: string;
  action: 'retry' | 'topup' | 'contact_support' | 'none' | string;
  incidentId: string | null;
}

export interface ThreadDetail {
  thread: AgentThread;
  messages: AgentMessage[];
  /** The run to reopen a stream for, when one is still live. */
  run: AgentRunSummary | null;
  /** The thread's newest run, finished or not, so a reload can show how it ended. */
  latest?: AgentRunSummary | null;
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
    // A count can arrive as a string — node-postgres hands `BIGINT` and
    // `NUMERIC` across as text so the value survives the trip — and a count is
    // a thing there is no harm in parsing. MONEY IS NOT READ HERE: see
    // `decimal` below, and the note on `AgentRunSummary.costUsd`.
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

/**
 * A decimal AS TEXT — unrounded, unparsed, exactly as it arrived.
 *
 * The one reader in this file that must not go through `Number`. A JSON number
 * is already lossy by the time it gets here, so it is stringified rather than
 * refused; a string is handed back untouched.
 */
function decimal(source: Bag, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

/**
 * A token usage block, from either shape it arrives in.
 *
 * The contract's is flat — `{input, output, reasoning, cacheRead, cacheWrite}`.
 * The engine's own `cost_update` nests the cache pair — `{…, cache:{read,write}}`
 * — which is what `apps/api/src/services/sandbox/run-cost.ts` reads, and the
 * run route's `tokens` is whatever the driver last stored. One reader, both
 * shapes, so no caller has to know which side it is talking to.
 *
 * Null when there is nothing there at all: a run with no usage recorded and a
 * run that used no tokens are different facts, and a zeroed block would say the
 * second when it means the first.
 */
export function toTokens(raw: unknown): TokenUsage | null {
  const source = bag(raw);
  const cache = bag(source.cache);
  const input = num(source, 'input', 'prompt', 'promptTokens', 'inputTokens');
  const output = num(source, 'output', 'completion', 'completionTokens', 'outputTokens');
  const reasoning = num(source, 'reasoning', 'reasoningTokens');
  const cacheRead = num(source, 'cacheRead', 'cache_read') ?? num(cache, 'read');
  const cacheWrite = num(source, 'cacheWrite', 'cache_write') ?? num(cache, 'write');
  if (
    input === null &&
    output === null &&
    reasoning === null &&
    cacheRead === null &&
    cacheWrite === null
  ) {
    return null;
  }
  return {
    input: input ?? 0,
    output: output ?? 0,
    reasoning: reasoning ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
  };
}

/**
 * Money as text, rounded to `digits` places WITHOUT a float in the middle.
 *
 * `Number('0.041234').toFixed(4)` is right today and is right by luck: the
 * parse is where the value stops being the ledger's and starts being the
 * nearest double to it. Everything here is string arithmetic — pad the
 * fraction, look at the first dropped digit, carry by hand — so the number on
 * the screen is a function of the characters the API sent and of nothing else.
 *
 * Anything that is not plain decimal notation (an exponent, a symbol, the
 * string "null") answers `null`. A wrong number is worse than no number.
 */
export function formatUsd(
  value: string | number | null | undefined,
  digits = 4,
): string | null {
  if (value === null || value === undefined) return null;
  const raw =
    typeof value === 'number'
      ? Number.isFinite(value)
        ? value.toFixed(Math.max(digits + 2, 8))
        : ''
      : value.trim();
  const parts = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(raw);
  if (!parts || (!parts[2] && !parts[3])) return null;

  const sign = parts[1] === '-' ? '-' : '';
  const whole = parts[2] || '0';
  const padded = `${parts[3] ?? ''}${'0'.repeat(digits + 1)}`;
  const kept = padded.slice(0, digits);
  const dropped = padded.charCodeAt(digits) - 48;

  let all = `${whole}${kept}`;
  if (dropped >= 5) all = carry(all);

  // `carry` can grow the integer part by a digit, so the split is measured
  // from the RIGHT — the fraction is always the last `digits` characters.
  const cut = all.length - digits;
  const integer = (all.slice(0, cut) || '0').replace(/^0+(?=\d)/, '');
  const fraction = all.slice(cut);
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${grouped}${digits > 0 ? `.${fraction}` : ''}`;
}

/** Add one to a string of digits. Grows by a character on all-nines. */
function carry(digitsOnly: string): string {
  const out = digitsOnly.split('');
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i] === '9') {
      out[i] = '0';
      continue;
    }
    out[i] = String(Number(out[i]) + 1);
    return out.join('');
  }
  return `1${out.join('')}`;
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
    // § 5.4 sends `intent` as an OBJECT — `{kind:'build', source:'thread_turn'}`
    // — while `POST /threads/:id/turns` echoes it as a bare string. Reading
    // only the string form gets `null` from the route that actually describes
    // a run, and a resumed turn would come back with the composer's intent
    // rather than its own.
    intent:
      str(source, 'intent', 'agent', 'kind') ?? str(bag(source.intent), 'kind', 'intent'),
    costUsd: decimal(source, 'costUsd', 'cost_usd'),
    tokens: toTokens(source.tokens ?? source.usage),
    error: str(source, 'error', 'errorMessage', 'message') ?? str(bag(source.error), 'message'),
    failure: toFailure(source.failure),
    postTurn:
      typeof source.postTurn === 'object' && source.postTurn !== null ? bag(source.postTurn) : null,
    terminationReason: str(source, 'terminationReason', 'termination_reason'),
  };
}

export function toFailure(raw: unknown): TurnFailure | null {
  const source = bag(raw);
  const title = str(source, 'title');
  if (!title) return null;
  return {
    code: str(source, 'code') ?? 'unknown',
    title,
    detail: str(source, 'detail') ?? '',
    action: str(source, 'action') ?? 'none',
    incidentId: str(source, 'incidentId'),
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
    latest:
      ['run', 'activeRun', 'currentRun', 'latestRun']
        .map((key) => toRun(source[key]))
        .find((run) => run !== null) ?? null,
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

// ─────────────────────────────────────────────────────────────────────────────
// Human in the loop — the four routes T098/T099 added
// ─────────────────────────────────────────────────────────────────────────────
//
// These are NOT read leniently the way the routes above are, and the difference
// is that they are written down. `docs/specs/stream-contract.md` § 6.4–6.7
// specifies each body and each response before this file consumed them, so the
// shapes here are the spec's rather than a guess at an unwritten one. The only
// tolerance is in `toFilePatch`, and it is there for a reason that has already
// bitten this panel twice: T103 found `plan_ready` and `cost_update` arriving
// nested under `data` from the older `event-map.ts` mapper while the contract
// declared them flat, and both shapes are live in this deployment at once.

/** opencode's own vocabulary, and the whole of the permission reply body. */
export type PermissionReply = 'once' | 'always' | 'reject';

/**
 * One `file_patch`, as the panel holds it.
 *
 * `unifiedDiff` is the field to render and is always present (§ 6.6).
 * `oldContent` / `newContent` are present only when both sides were known and
 * small enough to carry — and, critically, for an `edit` call they are the
 * FRAGMENT the tool replaced rather than the whole file. `file-revert.ts` is
 * where that matters and where it is explained; nothing in this file may treat
 * `oldContent` as "the file".
 *
 * Absent numbers become 0 and an absent `change` becomes `modified`, because a
 * renderer needs a value and "modified" is the answer that claims least.
 */
export interface FilePatchView {
  path: string;
  unifiedDiff: string;
  oldContent: string | null;
  newContent: string | null;
  additions: number;
  deletions: number;
  change: 'created' | 'modified' | 'deleted';
  truncated: boolean;
  callId: string | null;
  /** `tool` — synthesised from the edit's own arguments as it happened.
   *  `revert` — read back from the agent after an undo/redo. */
  origin: 'tool' | 'revert';
}

export function toFilePatch(raw: unknown): FilePatchView | null {
  const top = bag(raw);
  const body = typeof top.path === 'string' ? top : bag(top.data);
  const path = str(body, 'path', 'file', 'filePath');
  if (!path) return null;
  const change = str(body, 'change', 'status');
  return {
    path,
    unifiedDiff: str(body, 'unifiedDiff', 'patch', 'diff') ?? '',
    oldContent: typeof body.oldContent === 'string' ? body.oldContent : null,
    newContent: typeof body.newContent === 'string' ? body.newContent : null,
    additions: num(body, 'additions') ?? 0,
    deletions: num(body, 'deletions') ?? 0,
    change:
      change === 'created' || change === 'added'
        ? 'created'
        : change === 'deleted' || change === 'removed'
          ? 'deleted'
          : 'modified',
    truncated: body.truncated === true,
    callId: str(body, 'callId', 'call_id'),
    origin: str(body, 'source') === 'revert' ? 'revert' : 'tool',
  };
}

/** What `POST /runs/:id/undo` and `/redo` answer with. § 6.7 — the whole result
 *  is in the RESPONSE as well as on the stream, because a client that already
 *  consumed the run's `done` has stopped reconnecting and will never see the
 *  frames. That is the shape this panel relies on. */
export interface RunRevertResult {
  runId: string;
  direction: 'undo' | 'redo';
  files: string[];
  additions: number;
  deletions: number;
  patches: FilePatchView[];
}

/**
 * Answer one permission ask. `202` and nothing to read.
 *
 * NO `permission_resolved` COMES BACK FROM HERE, by design (§ 6.4): the route
 * replies to the agent, opencode publishes `permission.replied`, and the driver
 * — the one writer on a run's stream — emits the frame. So the caller waits for
 * the stream rather than for this promise.
 */
export async function replyPermission(
  runId: string,
  permissionId: string,
  reply: PermissionReply,
): Promise<void> {
  await api.post<unknown>(
    `/runs/${runId}/permissions/${encodeURIComponent(permissionId)}`,
    { reply },
  );
}

/**
 * Answer one question SET.
 *
 * `answers` is one entry per question IN ORDER, each carrying the selected
 * option LABELS — opencode's options have no ids, so on this contract an
 * option's id IS its label and a question's id is its index (§ 6.5). The route
 * accepts three spellings of this; the explicit one is sent because it is the
 * only one that cannot be misaligned by a question the user skipped.
 */
export async function answerQuestion(
  runId: string,
  questionId: string,
  answers: AnswerEntry[],
): Promise<void> {
  await api.post<unknown>(
    `/runs/${runId}/questions/${encodeURIComponent(questionId)}`,
    { answers },
  );
}

/** Undo (or put back) everything one run wrote, through the agent's own git
 *  snapshot of the turn. */
export async function revertRun(
  runId: string,
  direction: 'undo' | 'redo',
): Promise<RunRevertResult> {
  const body = await api.post<unknown>(`/runs/${runId}/${direction}`);
  const source = bag(body);
  return {
    runId: str(source, 'runId', 'id') ?? runId,
    direction: str(source, 'direction') === 'redo' ? 'redo' : direction,
    files: list(source, 'files').filter((f): f is string => typeof f === 'string'),
    additions: num(source, 'additions') ?? 0,
    deletions: num(source, 'deletions') ?? 0,
    patches: list(source, 'patches')
      .map(toFilePatch)
      .filter((p): p is FilePatchView => p !== null),
  };
}
