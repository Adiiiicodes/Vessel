// opencode V1 HTTP client — zero-dep fetch wrapper.
//
// Drives the V1 surface that `opencode serve` mounts (confirmed in Phase 0):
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
// in the workspace we intend (opencode otherwise defaults to the server cwd).
//
// Auth: every call carries `Authorization: Basic opencode:<password>`, where the
// password is derived per workspace (utils/agent-auth.util.ts) and is what the
// launcher set as OPENCODE_SERVER_PASSWORD. Without it any other workspace on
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

  /** Cooperatively interrupt the running turn. Best-effort (never throws). */
  async abort(sessionId: string): Promise<void> {
    try {
      await this.fetch(
        withDirectory(`${this.baseUrl}/session/${encodeURIComponent(sessionId)}/abort`, this.directory),
        { method: 'POST', headers: JSON_HEADERS, body: '{}' },
      );
    } catch {
      /* best-effort */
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
      });
      if (!res.ok) return false;
      const map = (await res.json()) as Record<string, { type?: string } | undefined>;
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
   */
  async subscribeEvents(
    onEvent: (ev: AstraEvent) => void,
    signal: AbortSignal,
    sessionId?: string,
    /**
     * Optional, and only ever used to report events this stream DROPPED at
     * teardown. The client is otherwise deliberately logger-free.
     */
    log?: { warn?: (obj: unknown, msg: string) => void } | undefined,
  ): Promise<void> {
    const res = await this.fetch(withDirectory(`${this.baseUrl}/event`, this.directory), {
      method: 'GET',
      headers: { accept: 'text/event-stream' },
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
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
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
    const adopt = (sid: string): void => {
      if (scope.has(sid)) return;
      scope.add(sid);
      const buffered = pendingBySession.get(sid);
      pendingBySession.delete(sid);
      if (buffered) for (const ev of buffered) onEvent(ev);
      // Cascade: a grandchild buffered under this session can now adopt too.
      for (const [child, parent] of parentOf) {
        if (parent === sid && !scope.has(child)) adopt(child);
      }
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const json = line.slice(5).trim();
          if (!json) continue;
          let parsed: { id?: string; type?: string; properties?: Record<string, unknown> };
          try {
            parsed = JSON.parse(json) as typeof parsed;
          } catch {
            continue;
          }
          if (!parsed || typeof parsed.type !== 'string') continue;
          if (parsed.type === 'server.heartbeat') continue;
          const props = parsed.properties ?? {};
          const evSid = typeof props['sessionID'] === 'string' ? props['sessionID'] : undefined;
          if (!sessionId || !evSid) {
            // No scoping requested, or the event carries no sessionID — always ours.
            onEvent({ id: parsed.id, type: parsed.type, properties: props });
            continue;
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
              if (scope.has(parentId)) adopt(evSid);
            }
          }
          if (scope.has(evSid)) {
            onEvent({ id: parsed.id, type: parsed.type, properties: props });
            continue;
          }
          // Not (yet) known to be ours — buffer it rather than dropping it, in
          // case a session.created/updated for evSid (or an ancestor) arrives
          // later in the stream and adopts it. Capped so an unrelated sibling
          // driver's session on the same server can't grow this unboundedly.
          let arr = pendingBySession.get(evSid);
          if (!arr) {
            if (pendingBySession.size >= MAX_PENDING_SESSIONS) continue;
            arr = [];
            pendingBySession.set(evSid, arr);
          }
          if (arr.length < MAX_PENDING_PER_SESSION) {
            arr.push({ id: parsed.id, type: parsed.type, properties: props });
          }
        }
      }
    } catch (err) {
      // Abort is expected (the driver aborts the stream when the turn ends).
      if (signal.aborted) return;
      throw err;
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
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
  }
}
