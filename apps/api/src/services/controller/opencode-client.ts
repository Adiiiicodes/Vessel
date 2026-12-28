// Agent harness HTTP client — zero-dep fetch wrapper. The name is the previous
// harness's; since 2026-12-28 the server is packages/astra, which keeps the
// same V1 contract and adds the routes Vessel uses (prompt_async, questions,
// diff/revert — packages/astra/src/server/vessel-routes.ts).
//
// Drives the V1 surface the harness mounts:
//   POST /session                         -> create a session { id, directory, ... }
//   POST /session/:id/message             -> BLOCKING prompt; returns the finished
//                                            assistant message { info:{cost,tokens}, parts }
//   POST /session/:id/abort               -> cooperative interrupt
//   POST /permission/:requestID/reply     -> answer a pending permission ask
//                                            (the ONLY way to unwedge one)
//   GET  /event                           -> SSE of { id, type, properties }
//   GET  /session/status                  -> Record<sessionID, {type:'idle'|'busy'|...}>
//                                            (idle sessions are ABSENT ⇒ missing == idle)
//   GET  /config                          -> resolved config (used as a health probe)
//
// Project scoping: every call carries `?directory=<abs>` so the session operates
// in the workspace we intend (the harness otherwise defaults to the server cwd).
//
// Auth: every call carries `Authorization: Basic astra:<password>`, where the
// password is derived per workspace (utils/agent-auth.util.ts) and is what the
// launcher set as ASTRA_SERVER_PASSWORD. Without it any other workspace on
// the bridge could drive this agent.

import { Agent } from 'undici';
import { agentAuthHeaders } from '../../utils/agent-auth.util.js';
import type { AstraEvent } from './types.js';

// A blocking `POST /session/:id/message` holds the connection open for the WHOLE
// generation turn (minutes — a big mobile build ran 6m+). undici's default
// headersTimeout/bodyTimeout is 300s, so a long turn dies mid-flight with
// "Headers Timeout Error" and the gen fails even though the harness is still
// working. Drive this one call through a dispatcher with both timeouts disabled.
// (keepAliveTimeout is bounded so idle sockets still recycle.)
const NO_TIMEOUT_DISPATCHER = new Agent({
  headersTimeout: 0,
  bodyTimeout: 0,
  keepAliveTimeout: 60_000,
});

export interface OpencodeClientOptions {
  /** Base URL, e.g. `http://127.0.0.1:8000`. */
  baseUrl: string;
  /** Absolute workspace directory to scope every call to. */
  directory: string;
  /** Whose agent this is. Selects the password; omitted ⇒ no auth header. */
  workspaceId?: string;
}

/**
 * One file's entry in `GET /session/:id/diff` (opencode's `Snapshot.FileDiff`).
 *
 * `file` and `patch` are BOTH optional in its schema, which is why every reader
 * here guards them rather than trusting the pair to arrive together.
 */
export interface SnapshotFileDiff {
  file?: string;
  patch?: string;
  additions?: number;
  deletions?: number;
  status?: 'added' | 'deleted' | 'modified';
}

export interface OpencodeSession {
  id: string;
  directory?: string;
  cost?: number;
  tokens?: unknown;
}

/** Shape of a V1 text prompt part. */
export interface TextPart {
  type: 'text';
  text: string;
}

/** Options for `subscribeEvents`. */
export interface SubscribeOptions {
  /** Reconnect on EOF / read error instead of ending. Off ⇒ a single pass. */
  reconnect?: boolean;
  /** Delay before each consecutive retry; its length is the retry budget. */
  backoffMs?: readonly number[];
  /**
   * The id of the first message of the turn being driven (null until known).
   * Used only when a reconnect could not be replayed and the turn has to be
   * re-read from the message list.
   */
  turnAnchor?: () => string | null;
}

/**
 * Five consecutive failed attempts over ~15 s. The first is quick because the
 * common case is one dropped socket with the agent still up; the tail is long
 * enough for an agent process restarting inside its container, and the total
 * stays far inside the driver's stall window, so a container that is really
 * gone still fails the turn promptly rather than at the no-progress timeout.
 */
const DEFAULT_SSE_BACKOFF_MS = [200, 1_000, 2_000, 4_000, 8_000] as const;

/** Bounds on calls made while a turn is being torn down or resynchronised. */
const ABORT_TIMEOUT_MS = 10_000;
const STATUS_TIMEOUT_MS = 5_000;
const RECONCILE_TIMEOUT_MS = 10_000;
/** Sessions walked in one resync: a turn's subagent tree, with room to spare. */
const MAX_RECONCILE_SESSIONS = 20;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' } as const;

function withDirectory(url: string, directory: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}directory=${encodeURIComponent(directory)}`;
}

export class OpencodeClient {
  private readonly baseUrl: string;
  private readonly directory: string;
  private readonly auth: Record<string, string>;

  constructor(opts: OpencodeClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.directory = opts.directory;
    this.auth = agentAuthHeaders(opts.workspaceId);
  }

  /** `fetch` with this workspace's agent credentials added. */
  private fetch(url: string, init: Parameters<typeof fetch>[1] = {}): ReturnType<typeof fetch> {
    return fetch(url, { ...init, headers: { ...this.auth, ...(init.headers as Record<string, string> | undefined) } });
  }

  /** Cheap readiness probe. Returns true when the server answers on /config.
   *  Used to distinguish "unreachable" (connectFailed) from "engine error". */
  async ping(signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await this.fetch(withDirectory(`${this.baseUrl}/config`, this.directory), {
        method: 'GET',
        headers: { accept: 'application/json' },
        ...(signal ? { signal } : {}),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Is `sessionId` LIVE in the running opencode process?
   *
   * This is the empirical test that replaces guessing about container lifecycle.
   * A persisted `astra_session_id` is only resumable while the opencode process
   * that owns it still has it in its open session DB — after a stop/dehydrate/
   * hydrate cycle the process holds a stale handle and the row is invisible to
   * it, which is exactly the state that used to make `resumeSessionId` 404 and
   * do no work. `GET /session/:id` answers that question directly and cheaply:
   *
   *   200 ⇒ live, safe to continue  ·  404 ⇒ not in this process, open a fresh one
   *
   * Anything else (network error, 5xx) returns false, so an unreadable answer
   * degrades to the pre-existing fresh-session behaviour rather than risking a
   * turn that silently does nothing.
   */
  async sessionExists(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await this.fetch(
        withDirectory(`${this.baseUrl}/session/${encodeURIComponent(sessionId)}`, this.directory),
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          ...(signal ? { signal } : {}),
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Create a fresh session scoped to the workspace directory. */
  async createSession(signal?: AbortSignal): Promise<OpencodeSession> {
    const res = await this.fetch(withDirectory(`${this.baseUrl}/session`, this.directory), {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      throw new Error(`opencode createSession failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as OpencodeSession;
    if (!body || typeof body.id !== 'string') {
      throw new Error('opencode createSession: missing session id in response');
    }
    return body;
  }

  /**
   * Send a prompt and BLOCK until the turn finishes (V1 semantics). Returns the
   * finished assistant message. The caller should subscribe to /event CONCURRENTLY
   * (via subscribeEvents) to stream the thinking/tool/file events while this awaits.
   *
   * `model` is optional — opencode falls back to the config `model`
   * (VESSEL_AGENT_MODEL). We rely on the config default so the model lives in one place.
   */
  async sendPromptBlocking(
    sessionId: string,
    prompt: string,
    signal?: AbortSignal,
    /**
     * Which opencode agent answers this message (e.g. `'plan'`). Omitted ⇒ the
     * configured default (`build`), which is every existing call site.
     *
     * opencode resolves the agent PER MESSAGE — the handler reads it off the
     * last user message and falls back to the default — so a planning message
     * and the build message that follows it can live in ONE session, with the
     * builder simply having the plan in its conversation. That is why this is a
     * per-call argument rather than session-level configuration.
     */
    agent?: string,
  ): Promise<{ status: number; info: unknown; raw: unknown }> {
    const parts: TextPart[] = [{ type: 'text', text: prompt }];
    const res = await this.fetch(
      withDirectory(`${this.baseUrl}/session/${encodeURIComponent(sessionId)}/message`, this.directory),
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(agent ? { parts, agent } : { parts }),
        ...(signal ? { signal } : {}),
        // undici extension (not in the DOM RequestInit type) — no headers/body timeout.
        dispatcher: NO_TIMEOUT_DISPATCHER,
      } as RequestInit,
    );
    let raw: unknown = null;
    try {
      raw = await res.json();
    } catch {
      raw = null;
    }
    const info =
      raw && typeof raw === 'object' && 'info' in raw
        ? (raw as { info: unknown }).info
        : raw;
    return { status: res.status, info, raw };
  }

  /**
   * Send a prompt and RETURN IMMEDIATELY — opencode's `prompt_async`.
   *
   * Identical body to {@link sendPromptBlocking}; the only difference is who
   * waits. The handler forks the turn onto the server's own scope and answers
   * `204` with no body, so the turn's progress, its cost and its ENDING are all
   * read off `GET /event` — `session.idle` carrying this session id is the
   * terminal.
   *
   * THIS IS WHAT MAKES A CHAT THREAD POSSIBLE. A blocking prompt holds one
   * connection open for the length of a turn (minutes), so a route that drives
   * one cannot answer its own caller until the agent has finished — there is no
   * way to return `202 {runId}` and keep working, and a second turn on the same
   * thread has nowhere to queue behind the first. Returning at t=0 separates
   * "the turn is running" from "somebody is watching it", which is the whole
   * shape of `POST /threads/:id/turns` + `GET /runs/:id/events`.
   *
   * A FAILURE AFTER THE 204 IS NOT A STATUS CODE. The handler catches the
   * forked effect and publishes `session.error` on the event stream instead, so
   * a caller that only checks this return value will believe a turn that never
   * ran. That is exactly why the driver treats a missing terminal as failure
   * rather than inferring success from the accept.
   */
  async sendPromptAsync(
    sessionId: string,
    prompt: string,
    signal?: AbortSignal,
    agent?: string,
  ): Promise<{ status: number }> {
    const parts: TextPart[] = [{ type: 'text', text: prompt }];
    const res = await this.fetch(
      withDirectory(
        `${this.baseUrl}/session/${encodeURIComponent(sessionId)}/prompt_async`,
        this.directory,
      ),
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(agent ? { parts, agent } : { parts }),
        ...(signal ? { signal } : {}),
        // Same dispatcher as the blocking prompt. This call returns in
        // milliseconds so the timeouts are irrelevant to it, but sharing the
        // agent keeps every opencode call on one connection pool.
        dispatcher: NO_TIMEOUT_DISPATCHER,
      } as RequestInit,
    );
    // Drain the empty body so the socket goes back to the pool instead of
    // being pinned by an unread response for the length of the turn.
    await res.text().catch(() => '');
    return { status: res.status };
  }

  /**
   * The session's most recent messages — `GET /session/:id/message`.
   *
   * This is how an ASYNC turn recovers what a blocking one was handed in its
   * response body: the assistant's prose (which for a plan turn IS the output)
   * and the finished message's own `tokens`/`cost`, which is the fallback meter
   * for a turn whose `step-finish` events never reached us. Refine 857a7925 is
   * what the absence of that fallback looks like — a turn billed 2 credits with
   * no ledger row anywhere.
   *
   * `limit` is ALWAYS sent: omitting it returns the entire conversation, which
   * on a chat thread that has run twenty turns is precisely the payload we do
   * not want to move to answer "what did it just say".
   *
   * Never throws — a turn that did real work must not fail on the shape of its
   * own receipt.
   */
  async listMessages(
    sessionId: string,
    limit = 4,
    signal?: AbortSignal,
  ): Promise<Array<{ info?: unknown; parts?: unknown }>> {
    try {
      const res = await this.fetch(
        withDirectory(
          `${this.baseUrl}/session/${encodeURIComponent(sessionId)}/message?limit=${encodeURIComponent(String(limit))}`,
          this.directory,
        ),
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          ...(signal ? { signal } : {}),
        },
      );
      if (!res.ok) return [];
      const body: unknown = await res.json();
      return Array.isArray(body) ? (body as Array<{ info?: unknown; parts?: unknown }>) : [];
    } catch {
      return [];
    }
  }

  /**
   * Cooperatively interrupt the running turn. Never throws.
   *
   * Returns whether the engine ACCEPTED the abort. Callers that only want the
   * stop can ignore it; the turn driver cannot — a refused or unreachable
   * abort means the session may still be running, and it reports that rather
   * than calling the turn stopped. Bounded, because the caller awaits it at
   * teardown and an engine too wedged to answer must not hold the turn open.
   */
  async abort(sessionId: string): Promise<boolean> {
    try {
      const res = await this.fetch(
        withDirectory(`${this.baseUrl}/session/${encodeURIComponent(sessionId)}/abort`, this.directory),
        { method: 'POST', headers: JSON_HEADERS, body: '{}', signal: AbortSignal.timeout(ABORT_TIMEOUT_MS) },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Answer a pending permission request.
   *
   * THE ONLY THING THAT CAN UNWEDGE A BLOCKED TURN. opencode's permission
   * service parks the tool call on a Deferred and this endpoint is the only
   * caller of `Deferred.succeed`/`fail` for it — no timeout, no default, no
   * other exit. Generation 70db5940 (2026-08-03) demonstrated the alternative:
   * an unanswered read ask, 12m06s of total silence, and a run ended only by its
   * container being deleted.
   *
   * Returns true when opencode accepted the reply. A false is not fatal by
   * itself — the driver keeps the ask registered with the watchdog, so a reply
   * route that does not exist or does not work becomes a loud, bounded failure
   * instead of a wait.
   */
  async replyPermission(
    requestID: string,
    reply: 'once' | 'always' | 'reject',
    message?: string,
  ): Promise<boolean> {
    try {
      const res = await this.fetch(
        withDirectory(
          `${this.baseUrl}/permission/${encodeURIComponent(requestID)}/reply`,
          this.directory,
        ),
        {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(message ? { reply, message } : { reply }),
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Decline a clarifying question the agent is blocked on.
   *
   * The sibling of {@link replyPermission}, and it exists for the same measured
   * reason: opencode parks the `question` tool call on a Deferred with no
   * timeout and no default, so `POST /question/:id/reply` and this are the only
   * two things in the world that can unblock the turn. With neither, the call
   * sits reported as `running` — which suppresses the no-progress arm — until
   * the fifteen-minute tool ceiling reaps it.
   *
   * Returns true when opencode accepted the rejection. A false is not fatal by
   * itself: the driver keeps the question registered with the watchdog, so a
   * route that does not exist becomes a loud, bounded failure instead of a wait.
   */
  async rejectQuestion(requestID: string): Promise<boolean> {
    try {
      const res = await this.fetch(
        withDirectory(
          `${this.baseUrl}/question/${encodeURIComponent(requestID)}/reject`,
          this.directory,
        ),
        { method: 'POST', headers: JSON_HEADERS, body: '{}' },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Every permission ask opencode is currently parked on.
   *
   * `GET /permission` answers the whole pending list, across sessions. The
   * reply route reads it for two reasons that are both about not trusting a
   * path parameter: it proves the id a caller named is really outstanding in
   * THIS workspace's agent (membership scoping proves the run is theirs, not
   * that the permission is the run's), and it recovers the action and patterns
   * needed to tell the model what a refusal was about.
   */
  async listPermissions(): Promise<
    { id: string; sessionID?: string; permission?: string; patterns?: string[] }[]
  > {
    try {
      const res = await this.fetch(withDirectory(`${this.baseUrl}/permission`, this.directory), {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) return [];
      const body = (await res.json()) as unknown;
      return Array.isArray(body) ? (body as { id: string }[]) : [];
    } catch {
      return [];
    }
  }

  /**
   * Every question opencode is currently parked on.
   *
   * Read by the reply route for the same two reasons `listPermissions` is: it
   * proves the id a caller named is outstanding in this workspace's agent, and
   * it recovers HOW MANY questions the set holds — which the answer array has to
   * match in length, because opencode zips it positionally against its own list.
   */
  async listQuestions(): Promise<
    { id: string; sessionID?: string; questions?: { question?: string }[] }[]
  > {
    try {
      const res = await this.fetch(withDirectory(`${this.baseUrl}/question`, this.directory), {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) return [];
      const body = (await res.json()) as unknown;
      return Array.isArray(body) ? (body as { id: string }[]) : [];
    } catch {
      return [];
    }
  }

  /**
   * ANSWER a clarifying question, rather than dismissing it.
   *
   * `POST /question/:id/reply` takes `{ answers: string[][] }`: one entry per
   * question IN ORDER, each entry the selected option LABELS. opencode's options
   * carry no ids — `{ label, description }` is the whole schema — so the label
   * is the identity, and a free-typed answer is simply a string that was not on
   * the list. Callers build the array with `normaliseQuestionAnswers`.
   *
   * Returns true when opencode accepted it. A false leaves the question
   * registered with the watchdog, exactly as a failed permission reply does, so
   * an answer that could not be delivered becomes a bounded loud failure rather
   * than a turn that waits out the tool ceiling.
   */
  async replyQuestion(requestID: string, answers: string[][]): Promise<boolean> {
    try {
      const res = await this.fetch(
        withDirectory(
          `${this.baseUrl}/question/${encodeURIComponent(requestID)}/reply`,
          this.directory,
        ),
        { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ answers }) },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * The per-file patches for a session, or for one message within it.
   *
   * `GET /session/:id/diff` answers `{ file, patch, additions, deletions, status }`
   * per file, where `patch` is unified diff TEXT produced from the session's own
   * git snapshots. It is the authoritative source for what a revert moved —
   * during a turn the tool call's own arguments are better (see file-patch.ts),
   * but after an undo there are no tool arguments, only files that changed.
   *
   * Non-throwing and empty on failure: a diff we could not read must not turn an
   * undo that WORKED into a reported failure.
   */
  async sessionDiff(sessionId: string, messageID?: string): Promise<SnapshotFileDiff[]> {
    try {
      const base = withDirectory(
        `${this.baseUrl}/session/${encodeURIComponent(sessionId)}/diff`,
        this.directory,
      );
      const url = messageID
        ? `${base}${base.includes('?') ? '&' : '?'}messageID=${encodeURIComponent(messageID)}`
        : base;
      const res = await this.fetch(url, { method: 'GET', headers: { accept: 'application/json' } });
      if (!res.ok) return [];
      const body = (await res.json()) as unknown;
      return Array.isArray(body) ? (body as SnapshotFileDiff[]) : [];
    } catch {
      return [];
    }
  }

  /**
   * Undo the file changes from `messageID` onwards.
   *
   * THE AGENT DOES THE WORK, not us. `POST /session/:id/revert` takes a git
   * snapshot of the worktree as it is now (so unrevert can put it back), then
   * rewrites the files from the snapshots it kept. Reimplementing that host-side
   * would mean a second idea of what a workspace's history is.
   *
   * `409` IS THE ONE THAT MATTERS and it is reported rather than swallowed: the
   * agent refuses to revert a BUSY session, which is exactly right — undoing
   * files underneath a running turn would race the turn's own writes — and a
   * user pressing Undo mid-turn needs to be told that, not told it worked.
   */
  async revert(
    sessionId: string,
    messageID: string,
    partID?: string,
  ): Promise<{ ok: boolean; status: number }> {
    return this.revertCall(`${encodeURIComponent(sessionId)}/revert`, {
      messageID,
      ...(partID ? { partID } : {}),
    });
  }

  /** Put back what {@link revert} undid. No body; the agent kept the snapshot. */
  async unrevert(sessionId: string): Promise<{ ok: boolean; status: number }> {
    return this.revertCall(`${encodeURIComponent(sessionId)}/unrevert`, {});
  }

  private async revertCall(
    path: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number }> {
    try {
      const res = await this.fetch(withDirectory(`${this.baseUrl}/session/${path}`, this.directory), {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      });
      return { ok: res.ok, status: res.status };
    } catch {
      // 0 = never reached the agent. Distinct from any status it could answer
      // with, so a caller can tell "the workspace is unreachable" from "the
      // agent said no".
      return { ok: false, status: 0 };
    }
  }

  /** True when the session is idle (absent from /session/status) or unknown. */
  async isIdle(sessionId: string): Promise<boolean> {
    try {
      const res = await this.fetch(withDirectory(`${this.baseUrl}/session/status`, this.directory), {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });
      if (!res.ok) return false;
      const map = (await res.json()) as Record<string, { type?: string } | undefined>;
      // Anything but the status map proves nothing, and "absent ⇒ idle" below
      // would read an error body or an array as "stopped".
      if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
      const entry = map[sessionId];
      // Absent ⇒ idle (opencode deletes idle sessions from the map).
      return !entry || entry.type === 'idle';
    } catch {
      return false;
    }
  }

  /**
   * Subscribe to the global SSE event stream and invoke `onEvent` for each decoded
   * event. Resolves when the stream ends or `signal` aborts. Filters heartbeats.
   *
   * SCOPING. Events are filtered to `sessionId` — plus every CHILD session
   * descended from it. opencode runs subagents (`@explore`, task) in their own
   * sessions, and those sessions emit their own `step-finish` token counts. A
   * strict parent-id filter dropped all of them, so the Controller's spend meter
   * under-reported by ~28% and VESSEL_AGENT_MAX_SPEND_USD enforced against the
   * undercount (a run could bill well past its cap before the watchdog noticed).
   *
   * The linkage is explicit in the stream: `session.created`/`session.updated`
   * carry `{ sessionID, info }` and `info.parentID` is the parent session
   * (schema: v1/session.ts SessionInfo.parentID). So we grow the scope set as
   * children are announced — transitively, so a subagent's own subagent counts
   * too. No assumption about the opencode instance being per-generation is
   * needed: descent from OUR session is the test, which stays correct even when
   * a dual (web+mobile) run drives two sessions on the same server, because each
   * driver only ever adopts its own descendants.
   *
   * RECONNECT (`opts.reconnect`). On `prompt_async` this stream is the only way
   * a turn can END, so the API↔container connection dropping used to end the
   * turn with it: a healthy agent, mid-build, reported as a failure. With the
   * policy on, EOF or a read error reconnects with backoff and sends
   * `Last-Event-ID`; the harness (sealed config: `sse.replayEvents`) answers
   * `server.connected {resumed:true}` and replays exactly what was missed, once,
   * in order. When it cannot — see `reconcile` below. Off by default: a caller
   * that reads one pass keeps reading one pass.
   */
  async subscribeEvents(
    onEvent: (ev: AstraEvent) => void,
    signal: AbortSignal,
    sessionId?: string,
    /**
     * Optional, and only ever used to report what this stream had to do to keep
     * going (a reconnect, a gap) or DROPPED at teardown. The client is otherwise
     * deliberately logger-free.
     */
    log?: { warn?: (obj: unknown, msg: string) => void } | undefined,
    opts?: SubscribeOptions,
  ): Promise<void> {
    const backoff = opts?.reconnect ? (opts.backoffMs ?? DEFAULT_SSE_BACKOFF_MS) : [];
    // The last BUS frame id seen. Only `id:` lines move it: `server.connected`
    // and the heartbeat are per-connection and carry none, so the resume point
    // is never an id the harness's ring cannot find.
    let lastId: string | undefined;
    const connect = async (): Promise<ReadableStreamDefaultReader<Uint8Array>> => {
      const res = await this.fetch(withDirectory(`${this.baseUrl}/event`, this.directory), {
        method: 'GET',
        headers: { accept: 'text/event-stream', ...(lastId ? { 'last-event-id': lastId } : {}) },
        signal,
        // The /event stream can idle far longer than undici's default 300s
        // bodyTimeout between frames on a long build/audit turn; without a
        // no-timeout dispatcher it dies mid-gen and the live progress feed stops
        // (the blocking prompt keeps running, so the user just sees a frozen feed).
        // Match sendPromptBlocking's dispatcher.
        dispatcher: NO_TIMEOUT_DISPATCHER,
      } as RequestInit);
      if (!res.ok || !res.body) {
        throw new Error(`opencode /event failed: HTTP ${res.status}`);
      }
      return res.body.getReader();
    };
    // Sessions whose events are OURS: the driven session plus its descendants.
    const scope = new Set<string>();
    if (sessionId) scope.add(sessionId);
    // A child session can emit real activity (its reasoning burst, tool calls)
    // in the SAME stream chunk as — or fractionally before — the
    // session.created/updated event that reveals its parentID, since opencode
    // batches its own event emission independently of ours. Dropping those
    // frames outright (the old behaviour) silently lost a subagent's ENTIRE
    // thinking/tool activity whenever this happened, which is far more likely
    // during a heavy multi-subagent build than a single-session refine —
    // matching the reported "thinking strip stays static during fresh
    // generations but streams fine during refines". Buffer per unscoped
    // session (bounded) and replay in order the moment it's adopted, instead
    // of a same-order-only assumption the metering fix's tests never covered.
    const pendingBySession = new Map<string, AstraEvent[]>();
    const parentOf = new Map<string, string>();
    const MAX_PENDING_SESSIONS = 200;
    const MAX_PENDING_PER_SESSION = 100;
    const announces = (ev: AstraEvent): boolean => ev.type === 'session.created' || ev.type === 'session.updated';
    // THE ANNOUNCEMENT IS DELIVERED BEFORE WHAT IT EXPLAINS — `announcing` (the
    // live event that caused the adoption), then any announcement sitting in
    // the buffer (a grandchild's, held until its parent was adopted), then the
    // rest in arrival order. The driver keeps its own set of the turn's
    // sessions, learned from these same events; handed a child's buffered
    // parts first, it processed them as a stranger's — metered, but never
    // remembered as metered and never tracked as running tools — and a later
    // gap reconcile then billed those steps a second time.
    const adopt = (sid: string, announcing?: AstraEvent): void => {
      if (scope.has(sid)) return;
      scope.add(sid);
      const buffered = pendingBySession.get(sid) ?? [];
      pendingBySession.delete(sid);
      if (announcing) onEvent(announcing);
      for (const ev of buffered) if (announces(ev)) onEvent(ev);
      for (const ev of buffered) if (!announces(ev)) onEvent(ev);
      // Cascade: a grandchild buffered under this session can now adopt too.
      for (const [child, parent] of parentOf) {
        if (parent === sid && !scope.has(child)) adopt(child);
      }
    };
    type Frame = { id?: string; type?: string; properties?: Record<string, unknown> };
    /** One frame through the scope filter. Live frames and reconciled ones take the SAME path. */
    const ingest = (parsed: Frame): void => {
      if (!parsed || typeof parsed.type !== 'string') return;
      if (parsed.type === 'server.heartbeat') return;
      const props = parsed.properties ?? {};
      const evSid = typeof props['sessionID'] === 'string' ? props['sessionID'] : undefined;
      if (!sessionId || !evSid) {
        // No scoping requested, or the event carries no sessionID — always ours.
        onEvent({ id: parsed.id, type: parsed.type, properties: props });
        return;
      }
      // Adopt subagent sessions BEFORE the filter runs — the announcing event
      // is itself tagged with the CHILD's id, so filtering first would hide
      // the only notice we get that this session's usage is ours to pay for.
      if (!scope.has(evSid) && (parsed.type === 'session.created' || parsed.type === 'session.updated')) {
        const info = props['info'];
        const parentId =
          info && typeof info === 'object' && typeof (info as Record<string, unknown>)['parentID'] === 'string'
            ? ((info as Record<string, unknown>)['parentID'] as string)
            : undefined;
        if (parentId) {
          parentOf.set(evSid, parentId);
          if (scope.has(parentId)) {
            adopt(evSid, { id: parsed.id, type: parsed.type, properties: props });
            return;
          }
        }
      }
      if (scope.has(evSid)) {
        onEvent({ id: parsed.id, type: parsed.type, properties: props });
        return;
      }
      // Not (yet) known to be ours — buffer it rather than dropping it, in
      // case a session.created/updated for evSid (or an ancestor) arrives
      // later in the stream and adopts it. Capped so an unrelated sibling
      // driver's session on the same server can't grow this unboundedly.
      let arr = pendingBySession.get(evSid);
      if (!arr) {
        if (pendingBySession.size >= MAX_PENDING_SESSIONS) return;
        arr = [];
        pendingBySession.set(evSid, arr);
      }
      if (arr.length < MAX_PENDING_PER_SESSION) {
        arr.push({ id: parsed.id, type: parsed.type, properties: props });
      }
    };

    /**
     * GAP RESYNC. The harness could not replay from our resume point (it fell
     * out of the ring, or the process restarted and the ring is new), so an
     * unknown number of frames is gone — possibly including the `session.idle`
     * the driver is waiting on, which is the ONLY thing that ends an async
     * turn. Assuming nothing was missed would leave that turn waiting for an
     * event that has already been sent.
     *
     * So the durable record is re-read and fed through the same `ingest` as
     * live frames: this turn's messages (their `info`, so an assistant error
     * is seen; their tool and step-finish parts, so liveness and METERING are
     * whole), the final answer's text, and the terminal if the session has in
     * fact finished. The driver dedupes by part id and tool state, so what it
     * already saw live is not counted twice.
     *
     * ONLY THIS TURN'S MESSAGES. A thread's session holds every earlier turn,
     * and feeding those step-finishes to a driver that never saw them would
     * bill the whole conversation again. `turnAnchor` names the turn's first
     * message, and without one no message is re-read at all (pending asks
     * still are — see `asks`).
     *
     * What is NOT recovered: text and reasoning of intermediate steps — the
     * panel's running commentary for the length of the gap.
     */
    const reconcile = async (): Promise<void> => {
      if (!sessionId) return;
      type Msg = { info?: Record<string, unknown>; parts?: Array<Record<string, unknown>> };
      const get = async (path: string): Promise<unknown> => {
        const r = await this.fetch(withDirectory(`${this.baseUrl}${path}`, this.directory), {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(RECONCILE_TIMEOUT_MS),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      };
      const messages = async (sid: string): Promise<Msg[]> => {
        const body = await get(`/session/${encodeURIComponent(sid)}/message`);
        return Array.isArray(body) ? (body as Msg[]) : [];
      };
      const created = (info: Record<string, unknown> | undefined): number => {
        const t = (info?.['time'] ?? {}) as Record<string, unknown>;
        return typeof t['created'] === 'number' ? t['created'] : Number.NaN;
      };
      // Set once the status map has been read: nothing is executing any more.
      let idle = false;
      const feed = (sid: string, msgs: Msg[], textOf?: Msg): void => {
        for (const m of msgs) {
          if (m.info) ingest({ type: 'message.updated', properties: { sessionID: sid, info: m.info } });
          for (let part of m.parts ?? []) {
            const t = part['type'];
            if (t === 'tool' && idle) {
              // A tool STORED as running in a session that is idle is one
              // nobody is running: the harness process died under it, and the
              // store keeps the stale state until the next prompt rewrites it.
              // Fed as-is, the driver tracked it as in flight and the dead turn
              // held its container and run row for the fifteen-minute tool
              // ceiling. Fed as ended, a copy the driver saw start live is
              // closed too, and the stall arm reports the turn in its own time.
              const state = (part['state'] ?? {}) as Record<string, unknown>;
              if (state['status'] === 'pending' || state['status'] === 'running') {
                part = { ...part, state: { ...state, status: 'error', error: 'Interrupted: the agent restarted while this was running' } };
              }
            }
            if (t === 'tool' || t === 'step-finish' || (t === 'text' && m === textOf)) {
              ingest({ type: 'message.part.updated', properties: { sessionID: sid, part: { ...part, sessionID: sid } } });
            }
          }
        }
      };
      /**
       * An ask published during the gap is the one lost frame the record above
       * does not hold, and losing it is the worst of them: the agent is parked
       * on a person who was never asked. The reconciled tool part says
       * `running`, so the turn sat under a spinner until the tool ceiling
       * killed it. The harness keeps what it is parked on, in the shape of the
       * event it published; the driver ignores an id it has already shown.
       *
       * Through `ingest`, so only an ask for a session of this turn's tree is
       * delivered — and after the children are announced, so theirs are too.
       */
      const asks = async (): Promise<void> => {
        for (const [path, type] of [['/permission', 'permission.asked'], ['/question', 'question.asked']] as const) {
          try {
            const pending = await get(path);
            for (const ask of Array.isArray(pending) ? (pending as Array<Record<string, unknown>>) : []) {
              // One with no session would be delivered to every driver on the server.
              if (ask && typeof ask['sessionID'] === 'string') ingest({ type, properties: ask });
            }
          } catch (err) {
            // Its own catch: a list that could not be read must not cost the
            // turn the terminal the rest of the reconcile is about to restore.
            if (!signal.aborted) log?.warn?.({ sessionId, path, err }, 'astra_sse_gap_asks_unread');
          }
        }
      };
      try {
        // FIRST, so "idle" is older than every message read below: a session
        // seen idle and then read is a finished record, never a moving one.
        const status = (await get('/session/status')) as Record<string, { type?: string } | undefined> | null;
        const entry = status && typeof status === 'object' ? status[sessionId] : undefined;
        idle = !entry || entry.type === 'idle'; // absent ⇒ idle
        const anchorId = opts?.turnAnchor?.() ?? null;
        const all = anchorId ? await messages(sessionId) : [];
        const from = all.findIndex((m) => m.info?.['id'] === anchorId);
        if (from < 0) {
          // Nothing proves which messages are this turn's (the gap swallowed
          // its first event, or no anchor was supplied). Guessing "the newest
          // user message" is right until the stream drops BEFORE the prompt is
          // sent, and then it re-bills the previous turn — so say so and leave
          // it to the live stream and the driver's stall arm.
          log?.warn?.({ sessionId, anchorId }, 'astra_sse_gap_unanchored');
          // Whose turn a pending ask belongs to needs no anchor: it is pending NOW.
          await asks();
          return;
        }
        const turn = all.slice(from);
        const newest = turn[turn.length - 1];
        const answered = newest?.info?.['role'] === 'assistant';
        feed(sessionId, turn, answered ? newest : undefined);

        // Subagent sessions opened DURING this turn — the same "only ours"
        // rule, by creation time against the turn's first message (both
        // stamped by the engine's clock). One that cannot be dated is skipped:
        // an unmetered child is a smaller wrong than an earlier turn's child
        // billed twice.
        const since = created(turn[0]?.info);
        const queue: string[] = [sessionId];
        for (let i = 0; i < queue.length && i < MAX_RECONCILE_SESSIONS; i++) {
          const kids = await get(`/session/${encodeURIComponent(queue[i]!)}/children`);
          for (const kid of Array.isArray(kids) ? (kids as Array<Record<string, unknown>>) : []) {
            const id = kid['id'];
            if (typeof id !== 'string' || !(created(kid) >= since)) continue;
            queue.push(id);
            ingest({ type: 'session.updated', properties: { sessionID: id, info: kid } });
            feed(id, await messages(id));
          }
        }

        await asks();

        // The terminal is synthesised only when the record shows a FINISHED
        // answer. Idle with an unfinished turn is a process that restarted
        // under it (or a prompt not picked up yet): calling that "done" would
        // record half a turn as a success, so it is left for the driver's
        // stall arm to report as the failure it is.
        const t = (newest?.info?.['time'] ?? {}) as Record<string, unknown>;
        const finished = answered && (typeof t['completed'] === 'number' || Boolean(newest?.info?.['error']));
        log?.warn?.(
          { sessionId, messages: turn.length, children: queue.length - 1, idle, finished },
          'astra_sse_gap_reconciled',
        );
        if (idle && finished) ingest({ type: 'session.idle', properties: { sessionID: sessionId } });
      } catch (err) {
        if (!signal.aborted) log?.warn?.({ sessionId, err }, 'astra_sse_gap_reconcile_failed');
      }
    };

    let connections = 0;
    /** Did this connection carry anything besides its own greeting? */
    let healthy = false;
    /** One connection's read loop; resolves on EOF, throws on a read error. */
    const readOnce = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> => {
      // Per connection: half a frame from a dropped socket must not be glued to
      // the first bytes of the next one.
      const decoder = new TextDecoder();
      let buffer = '';
      let pendingId: string | undefined;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line.startsWith('id:')) {
            pendingId = line.slice(3).trim() || undefined;
            continue;
          }
          if (!line.startsWith('data:')) continue;
          const json = line.slice(5).trim();
          if (!json) continue;
          let parsed: Frame;
          try {
            parsed = JSON.parse(json) as Frame;
          } catch {
            continue;
          }
          // Moved only once the frame it labels has parsed, so a frame cut off
          // mid-way is asked for again rather than skipped.
          if (pendingId) {
            lastId = pendingId;
            pendingId = undefined;
          }
          if (parsed?.type !== 'server.connected') healthy = true;
          ingest(parsed);
          // FAIL CLOSED on a reconnect: unless the harness says it resumed from
          // our id, something may be missing — a gap it reported, or a harness
          // with replay off, which greets a reconnect exactly like a first
          // connection and replays nothing.
          if (
            parsed?.type === 'server.connected' &&
            connections > 1 &&
            parsed.properties?.['resumed'] !== true
          ) {
            await reconcile();
          }
        }
      }
    };

    try {
      for (let attempt = 0; ; ) {
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let failure: unknown;
        healthy = false;
        try {
          reader = await connect();
          connections++;
          await readOnce(reader);
        } catch (err) {
          // Abort is expected (the driver aborts the stream when the turn ends).
          if (signal.aborted) return;
          failure = err;
        } finally {
          try {
            reader?.releaseLock();
          } catch {
            /* ignore */
          }
        }
        if (signal.aborted) return;
        // No reconnect policy ⇒ the single pass this method always was: EOF
        // resolves, an error throws.
        if (backoff.length === 0) {
          if (failure) throw failure;
          return;
        }
        // The budget is for CONSECUTIVE failures. A connection that carried
        // real frames was a working one, however it ended.
        if (healthy) attempt = 0;
        if (attempt >= backoff.length) throw failure ?? new Error('opencode /event stream ended');
        log?.warn?.({ sessionId, attempt: attempt + 1, lastId: lastId ?? null }, 'astra_sse_reconnecting');
        await sleepAbortable(backoff[attempt++]!, signal);
        if (signal.aborted) return;
      }
    } finally {
      // Anything still buffered was NEVER adopted: no session.created/updated
      // ever arrived to prove it descended from the session we are driving, so
      // it is dropped. That is the right call — paying for a sibling driver's
      // session would be worse — but it must not be a silent one. Every
      // step-finish in here is a metered call that vanished, and a turn whose
      // entire ledger vanishes is billed with nothing behind it (refine
      // 857a7925). One line, at teardown, with enough to tell adoption failure
      // apart from an unrelated tenant.
      if (pendingBySession.size > 0) {
        const dropped = [...pendingBySession.entries()].map(([sid, evs]) => ({
          sessionId: sid,
          events: evs.length,
          stepFinishes: evs.filter(
            (e) =>
              e.type === 'message.part.updated' &&
              ((e.properties['part'] ?? {}) as Record<string, unknown>)['type'] === 'step-finish',
          ).length,
          parentId: parentOf.get(sid) ?? null,
        }));
        log?.warn?.({ drivenSession: sessionId, dropped }, 'astra_sse_unadopted_sessions_dropped');
      }
    }
  }
}
