// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL assistant endpoints — the surface the Go realtime hub calls (T075).
//
// THE CLIENT CONTRACT. This block is the whole of it.
//
//   Base path:   /internal/assist
//   Auth:        x-internal-token: <INTERNAL_SHARED_SECRET>   (timingSafeEqual)
//                — or Envoy's validated x-forwarded-client-cert when
//                  INTERNAL_MTLS_ENABLED=true. Same `validateIncomingInternal`
//                  helper as /internal/workspaces (T073). NEVER a Bearer.
//   Actor:       x-acting-user-id: <uuid>  on EVERY request.
//
//   POST /internal/assist/complete   → SSE
//   POST /internal/assist/explain    → SSE
//   POST /internal/assist/diagnose   → SSE
//
//   Body (all three):
//     {
//       workspaceId: uuid,          // the project the file belongs to
//       requestId:   string,        // the hub's correlation id; echoed on every frame
//       file:        { path, language },
//       content:     string,        // the WHOLE file the caret is in
//       cursor:      { line, col }, // 1-based, Monaco convention. Required on
//                                   // /complete; defaults to 1:1 elsewhere.
//       selection?:  string,        // explain/diagnose: what the user highlighted
//       errorText?:  string,        // diagnose: REQUIRED. The error being asked about
//       model?:      string,        // must be one of the configured models
//       level?:      'brief' | 'detailed' | 'withExamples'   // explain only
//     }
//
//   Response: text/event-stream, framed per docs/specs/stream-contract.md —
//   monotonic `id:`, `: keepalive` every 15 s, terminal `done` on every path.
//
//     event: chunk
//     data: {"requestId":"…","text":"const "}
//
//     event: done
//     data: {"requestId":"…","usage":{"promptTokens":812,"completionTokens":97,
//            "costUsd":0.000123},"model":"google/gemini-2.5-flash"}
//
//     event: error
//     data: {"requestId":"…","code":"rate_limited","message":"…"}
//
//   `code` on an error frame is the OpenRouterError union already used across
//   this service — timeout | unauthorized | rate_limited | upstream_error |
//   network_error | bad_response | missing_api_key — plus `internal_error` for
//   anything else. An error frame is always followed by the stream ending; there
//   is no `done` after it, because there is no usage to report.
//
//   Non-SSE failures, all in the house error envelope, all decided BEFORE a
//   single byte of stream is written:
//     401 {"error":"Invalid internal credentials"}          — secret missing/wrong
//     400 {"error":"missing_acting_user"}                   — no x-acting-user-id
//     404 {"error":"not_found"}                             — actor cannot reach it
//     400 {"error":{"code":"VALIDATION_ERROR",…}}           — body schema
//     400 {"error":{"code":"ASSIST_MODEL_NOT_ALLOWED",…}}   — unknown `model`
//     503 {"error":{"code":"ASSIST_PROVIDER_NOT_CONFIGURED",…}} — no API key
//
// ─────────────────────────────────────────────────────────────────────────────
//
// WHY THIS EXISTS, AND WHAT IS DIFFERENT ABOUT IT. v1 shipped these same
// three features (`ai-suggest` / `ai-explain` / `ai-debug-error`, socket events
// dropped in socket-contract.md §"Dropped, deliberately"). Two things about that
// implementation are the entire reason this one is not a copy:
//
//   IT WAS UNMETERED. Not under-metered — the subsystem contains no token
//   accounting, no per-user counters, no cost tracking and no rate limit of any
//   kind. The one place a token count was ever observed
//   (`groq-client.js:85`) printed `response.usage?.total_tokens` to a debug log
//   and dropped it. Every call here writes an `llm_call_events` row with the
//   acting user, the workspace, the stage, the model, the tokens and the
//   provider's own billed cost, through the SAME recorder and repository the
//   generation pipeline uses. There is one ledger.
//
//   IT WAS UNAUTHORISED. `ai-suggest` and `ai-explain` took no project id at
//   all — an authenticated socket could burn the shared model budget on
//   arbitrary text with nothing to attribute it to. (`ai-debug-error` did call
//   `authorizeProject`, with a comment saying it "otherwise leaks workspace
//   listings" — so the gap was known and fixed in exactly one of the three.)
//   Here all three take a `workspaceId` and all three run the same T077
//   membership rule the public routes run, before any prompt is built.
//
// WHY THE ACTOR IS CHECKED EVEN THOUGH THE CALLER IS TRUSTED. Same argument as
// T073: a trusted caller is not a reason to skip authorisation, it is a reason
// to be precise about whose authority is being spent. The hub acts on behalf of
// a connected user, it says which one, and the access rule stays in one
// codebase. 404 and never 403, so a caller without access does not learn whether
// the id is real.
//
// WHY THE MODEL IS ALLOW-LISTED. `model` in the body is a spend decision made by
// whoever is at the far end of the socket. An unrestricted passthrough lets a
// completion request name the most expensive model on the gateway and charge it
// to the workspace, which is exactly the class of thing metering exists to make
// visible and authorisation exists to prevent. Only the four models this
// deployment already configures are accepted.
//
// WHY THE STREAM IS ABORTED ON DISCONNECT, AND WHY THE LISTENER IS ON
// `reply.raw`. A completion endpoint is invoked on keystrokes; the hub
// supersedes requests constantly. Without the abort every abandoned request
// keeps generating to completion and bills for output no one will ever see.
//
// This shipped wired to `request.raw.on('close')` and never fired ONCE. T075
// measured it three ways and the plainest is `timeout 1 curl -N`: the client
// was gone after a second, the generation ran its full 2.6 s, and the ledger
// got a full-cost row saying `aborted:false`.
//
// `request.raw` is an `IncomingMessage`, and since Node 16 its 'close' means
// "the request has been COMPLETED" — the JSON body finished being read — and
// NOT "the client went away". It is emitted on a `nextTick` about a millisecond
// into the handler, and the nextTick queue drains BEFORE the promise microtask
// queue, so a listener registered after `await resolveActor(...)` is attached
// to an emitter that has already closed and is never called. The bug is silent
// in both directions, which is why it survived review: registered one tick
// EARLIER the same line would have aborted every request instantly.
//
// `reply.raw` is a `ServerResponse`, whose 'close' means the response finished
// OR the connection was terminated prematurely — the second of those is the
// event this needs, and `writableFinished` tells the two apart. The disconnect
// test in tests/unit/assist/assist-abort.test.ts drives a real socket on a real
// port, because `app.inject()` has no socket to close and cannot see this bug.
//
// The partial call is STILL metered, and what that row can honestly say is
// bounded by the provider: OpenRouter reports usage ONLY in the final chunk of
// a stream, and an aborted stream never receives it. So the abort row carries
// `finish_reason = 'client_abort'` (the ledger has no `aborted` column — see
// the note on `meter`), zero tokens, and `cost_source = 'unknown'`, which is
// this codebase's standing convention for "nobody told us" and is NOT a claim
// that the call was free. It also carries the `provider_gen_id` seen on the
// stream's first frame, which is what keeps the real billed figure recoverable
// afterwards from OpenRouter's `GET /api/v1/generation`.

import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteShorthandOptions,
} from 'fastify';
import { validateIncomingInternal } from '../../../utils/internal-http.util.js';
import { hasWorkspaceAccess } from '../../team/membership.js';
import {
  streamChatCompletions,
  OpenRouterError,
  type RecordedUsage,
} from '../../generation/openrouter.client.js';
import {
  writeSseHeaders,
  startSseHeartbeat,
} from '../../generation/utils/sse-persist.util.js';
import { SideCallRecorder, type SpendStage } from '../../usage/side-call-recorder.js';
import { LlmUsageRepository } from '../../usage/llm-usage.repository.js';
import { buildCursorWindow } from '../window.js';
import { scrubSecrets } from '../scrub.js';
import {
  buildCompletePrompt,
  buildExplainPrompt,
  buildDiagnosePrompt,
  type AssistPrompt,
  type ExplainLevel,
} from '../prompts.js';

/** Shape check only — Postgres does the real parsing. */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The header naming the user the hub is acting for. Required on every route. */
export const HEADER_ACTING_USER = 'x-acting-user-id';

/** Which of the three flows a request is. Decides prompt, stage and default model. */
export type AssistKind = 'complete' | 'explain' | 'diagnose';

/**
 * Ledger `stage` per flow. These are the values migration 057's column carries,
 * so a usage breakdown can separate assistant spend from generation spend and
 * separate the three assistant features from each other — which is the whole
 * reporting question this feature raises ("what is inline completion costing
 * us?") and it cannot be answered from a single `assist` tag.
 */
const STAGE_FOR: Record<AssistKind, SpendStage> = {
  complete: 'assist_complete',
  explain: 'assist_explain',
  diagnose: 'assist_diagnose',
};

export interface AssistBody {
  workspaceId: string;
  requestId: string;
  file?: { path?: string; language?: string };
  content?: string;
  cursor?: { line?: number; col?: number };
  selection?: string;
  errorText?: string;
  model?: string;
  level?: ExplainLevel;
}

/**
 * 4 MB, against Fastify's 1 MB default.
 *
 * The body carries the WHOLE file so the cursor window can be cut server-side —
 * which is the right place to cut it, because the window rules and the character
 * budget then live next to the prompt they feed rather than being reimplemented
 * in the editor. A minified vendor bundle or a large generated file passes 1 MB
 * easily, and the failure mode at the default is a 413 that reads like a bug in
 * the hub. Bounded rather than unbounded: the window is capped at 8 000
 * characters regardless, so a bigger body buys nothing but a longer read.
 */
const ASSIST_BODY_LIMIT = 4 * 1024 * 1024;

/** JSON-schema fragments shared by the three routes. */
const BASE_PROPERTIES = {
  workspaceId: { type: 'string', minLength: 1, maxLength: 64 },
  requestId: { type: 'string', minLength: 1, maxLength: 200 },
  file: {
    type: 'object',
    properties: {
      path: { type: 'string', maxLength: 4096 },
      language: { type: 'string', maxLength: 64 },
    },
  },
  content: { type: 'string' },
  cursor: {
    type: 'object',
    properties: {
      line: { type: 'integer', minimum: 0 },
      col: { type: 'integer', minimum: 0 },
    },
  },
  selection: { type: 'string' },
  model: { type: 'string', maxLength: 200 },
} as const;

function bodySchema(extra: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return {
    type: 'object',
    required: ['workspaceId', 'requestId', ...required],
    properties: { ...BASE_PROPERTIES, ...extra },
  };
}

export async function assistInternalRoutes(fastify: FastifyInstance): Promise<void> {
  const internalAuth = fastify.config.internal;
  const { openrouter } = fastify.config;

  /**
   * Every model this deployment is configured to talk to. A body `model` outside
   * this set is a 400, not a passthrough — see the header. Built once at
   * registration because config is immutable after boot.
   */
  const ALLOWED_MODELS = new Set(
    [
      openrouter.model,
      openrouter.classifierModel,
      openrouter.visionModel,
      openrouter.questionsModel,
    ].filter((m) => typeof m === 'string' && m.length > 0),
  );

  /**
   * Default model per flow, mirroring the earlier fast/smart split:
   * completion ran on `AI_FAST_MODEL`, explanation and the error detective on
   * `AI_DEFAULT_MODEL`. Completion is invoked on keystrokes and wants latency;
   * the other two are invoked deliberately and want quality.
   */
  const DEFAULT_MODEL: Record<AssistKind, string> = {
    complete: openrouter.classifierModel || openrouter.model,
    explain: openrouter.model,
    diagnose: openrouter.model,
  };

  // The secret check is an onRequest hook, not a preHandler, for the same reason
  // it is one on /internal/workspaces: body-schema validation runs BETWEEN the
  // two, so a preHandler guard answers a malformed request from an
  // UNAUTHENTICATED caller with a 400 that describes the schema. Here an
  // unauthenticated caller learns only "401".
  fastify.addHook('onRequest', async (request, reply) => {
    const auth = validateIncomingInternal(request, internalAuth);
    if (!auth.ok) {
      request.log.warn(
        { op: 'assist_internal_auth_rejected', reason: auth.reason, url: request.url },
        'auth_rejected',
      );
      return reply.status(401).send({ error: 'Invalid internal credentials' });
    }
    if (auth.subject) {
      request.log.debug({ op: 'assist_internal_mtls_subject', subject: auth.subject }, 'mtls_subject');
    }
  });

  /**
   * The acting user, checked against the workspace named in the BODY (these are
   * all POSTs with a payload, so there is no reason to put the id in the path).
   * Returns null AFTER replying; callers must `return reply` and touch nothing.
   */
  async function resolveActor(
    request: FastifyRequest<{ Body: AssistBody }>,
    reply: FastifyReply,
  ): Promise<string | null> {
    const raw = request.headers[HEADER_ACTING_USER];
    const userId = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (!userId) {
      await reply.status(400).send({ error: 'missing_acting_user' });
      return null;
    }
    const workspaceId = request.body.workspaceId;
    // Shape-checked before it reaches a `uuid` bind parameter: a non-uuid there
    // is a Postgres 22P02, which this route would have to report as a 500 —
    // "the caller sent nonsense" rendered as "the server is broken".
    if (!UUID_RE.test(userId) || !UUID_RE.test(workspaceId)) {
      await reply.status(404).send({ error: 'not_found' });
      return null;
    }
    if (!(await hasWorkspaceAccess(fastify.db, workspaceId, userId))) {
      request.log.warn({ op: 'assist_internal_access_denied', workspaceId, userId }, 'access_denied');
      await reply.status(404).send({ error: 'not_found' });
      return null;
    }
    return userId;
  }

  /**
   * One ledger row for one assistant call.
   *
   * Written through `SideCallRecorder` + `LlmUsageRepository` — the same pair the
   * pipeline's pre-engine calls go through — so there is exactly one writer for
   * `llm_call_events` and one place the column semantics are decided.
   *
   * `generation_id` is `assist:<requestId>`. The ledger's unique index is
   * `(generation_id, call_index)` and the engine owns 0..N of a real generation's
   * band, so an assistant call needs a key that cannot collide with one: the
   * prefix guarantees it, and it doubles as the filter that separates assistant
   * spend from generation spend in a query. `project_id` is the workspace, so
   * this spend correctly joins that project's totals — it is real money spent on
   * that project's behalf and hiding it would restore the exact reporting gap
   * side-call metering was introduced to close.
   *
   * WHERE "ABORTED" IS WRITTEN. `llm_call_events` has no boolean for it, and
   * this task did not add one: `finish_reason` already carries the streaming
   * client's `'client_abort'`, which is a strictly more informative value than
   * a flag (it sits in the same column as 'stop' and 'length', so one query
   * separates all three). An abandoned call is therefore
   * `finish_reason = 'client_abort'` with zero tokens and
   * `cost_source = 'unknown'` — see the header for why the cost is not a
   * number.
   *
   * Never throws. The user has already been served their answer by the time this
   * runs — or has gone away, on the abort path — and losing the row is a
   * reporting failure, which must not be presented to a user as a broken
   * feature. It is logged at error level so it is not silent either.
   */
  async function meter(
    request: FastifyRequest,
    kind: AssistKind,
    ctx: { requestId: string; workspaceId: string; actor: string },
    usage: RecordedUsage,
  ): Promise<void> {
    try {
      const recorder = new SideCallRecorder({
        generationId: `assist:${ctx.requestId}`,
        projectId: ctx.workspaceId,
        userId: ctx.actor,
        isRefinement: false,
      });
      recorder.record(STAGE_FOR[kind], {
        model: usage.model,
        tokensIn: usage.tokensIn,
        tokensOut: usage.tokensOut,
        costUsd: usage.costUsd,
        latencyMs: usage.latencyMs,
        finishReason: usage.finishReason,
        providerGenId: usage.providerGenId,
        providerName: usage.providerName,
        servedModel: usage.servedModel,
        provider: usage.provider,
        costSource: usage.costSource,
      });
      const written = await new LlmUsageRepository(fastify.db).insertCallEvents(recorder.drain());
      request.log.info(
        {
          op: 'assist_metered',
          stage: STAGE_FOR[kind],
          rows: written,
          workspaceId: ctx.workspaceId,
          actor: ctx.actor,
          model: usage.model,
          promptTokens: usage.tokensIn,
          completionTokens: usage.tokensOut,
          costUsd: usage.costUsd,
          // 'client_abort' here is how an abandoned call is found in the logs,
          // and it is the same value the row's finish_reason column gets.
          finishReason: usage.finishReason,
          costSource: usage.costSource,
        },
        'assist_metered',
      );
    } catch (err) {
      request.log.error({ err, op: 'assist_meter_failed', requestId: ctx.requestId }, 'assist_meter_failed');
    }
  }

  /**
   * Assemble the prompt for one request: cut the window, scrub it, hand it to
   * the flow's builder.
   *
   * SCRUB ORDER. The window is cut FIRST and scrubbed SECOND, matching the
   * source (`completion-service.js:37` scrubs the already-windowed text). It
   * matters that it is this way round and not the other: scrubbing the whole
   * file would be linear in file size on the hot path of a keystroke-triggered
   * endpoint, for no benefit — the only bytes that can leak are the bytes that
   * are about to be sent.
   *
   * The `selection` and `errorText` are scrubbed independently, because both go
   * out on the wire and neither passes through the window builder.
   */
  function buildPrompt(
    kind: AssistKind,
    body: AssistBody,
  ): { prompt: AssistPrompt; redactions: number; rules: string[]; windowLines: string } {
    const content = body.content ?? '';
    const win = buildCursorWindow({
      content,
      line: body.cursor?.line ?? 1,
      col: body.cursor?.col ?? 1,
    });
    const scrubbedWindow = scrubSecrets(win.text);
    let redactions = scrubbedWindow.redactions;
    const rules = new Set(scrubbedWindow.rules);

    const language = body.file?.language;
    const path = body.file?.path;

    if (kind === 'complete') {
      return {
        prompt: buildCompletePrompt({ window: scrubbedWindow.text, language, path }),
        redactions,
        rules: [...rules],
        windowLines: `${win.startLine}-${win.endLine}`,
      };
    }

    // Explain and diagnose read a SELECTION when the user made one and fall back
    // to the cursor window when they did not. The fallback is what makes
    // "explain this" work with nothing highlighted, which is how most people
    // invoke it.
    let code = scrubbedWindow.text;
    if (body.selection && body.selection.trim().length > 0) {
      const s = scrubSecrets(body.selection);
      redactions += s.redactions;
      for (const r of s.rules) rules.add(r);
      code = s.text;
    }

    if (kind === 'explain') {
      return {
        prompt: buildExplainPrompt({ code, language, path, level: body.level }),
        redactions,
        rules: [...rules],
        windowLines: `${win.startLine}-${win.endLine}`,
      };
    }

    const e = scrubSecrets(body.errorText ?? '');
    redactions += e.redactions;
    for (const r of e.rules) rules.add(r);
    return {
      prompt: buildDiagnosePrompt({ errorText: e.text, code, language, path }),
      redactions,
      rules: [...rules],
      windowLines: `${win.startLine}-${win.endLine}`,
    };
  }

  function makeHandler(kind: AssistKind) {
    return async function handler(
      request: FastifyRequest<{ Body: AssistBody }>,
      reply: FastifyReply,
    ): Promise<void> {
      const actor = await resolveActor(request, reply);
      if (!actor) return;

      const { requestId, workspaceId } = request.body;

      // ── Everything that can fail with a STATUS CODE happens above the SSE
      // headers. Once `writeSseHeaders` runs the response is a 200 forever and
      // the only way left to report a problem is an `error` frame, which a
      // client has to parse to notice. A misconfigured provider is not a stream
      // event, it is a 503.
      if (!openrouter.apiKey) {
        request.log.error({ op: 'assist_provider_unconfigured', kind }, 'assist_provider_unconfigured');
        await reply.status(503).send({
          error: {
            code: 'ASSIST_PROVIDER_NOT_CONFIGURED',
            message: 'No LLM provider API key is configured for this deployment.',
          },
        });
        return;
      }

      const model = request.body.model ?? DEFAULT_MODEL[kind];
      if (!ALLOWED_MODELS.has(model)) {
        await reply.status(400).send({
          error: {
            code: 'ASSIST_MODEL_NOT_ALLOWED',
            message: `Model '${model}' is not configured for this deployment.`,
          },
        });
        return;
      }

      const { prompt, redactions, rules, windowLines } = buildPrompt(kind, request.body);
      const startedAt = Date.now();
      let firstChunkAt: number | null = null;

      request.log.info(
        {
          op: 'assist_request',
          kind,
          requestId,
          workspaceId,
          actor,
          model,
          path: request.body.file?.path,
          windowLines,
          // COUNTS AND RULE NAMES ONLY. A rule name says a credential shape was
          // present; logging the value would defeat the module that removed it.
          redactions,
          redactionRules: rules,
        },
        'assist_request',
      );

      writeSseHeaders(reply);
      const stopHeartbeat = startSseHeartbeat(reply);

      let nextEventId = 1;
      const frame = (event: string, data: unknown): void => {
        if (reply.raw.writableEnded) return;
        try {
          reply.raw.write(`id: ${nextEventId++}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          /* socket gone; the abort below stops the upstream */
        }
      };

      // `reply.raw`, NOT `request.raw` — see the header. This is the whole of
      // the abort: the controller's signal goes to `streamChatCompletions`,
      // which hands it to `fetch`, which errors the SSE body read, which ends
      // the upstream generation.
      const abort = new AbortController();
      const onClientGone = (): void => {
        // A response also closes when it ends normally. Only a close BEFORE the
        // last byte was flushed is a client hanging up.
        if (reply.raw.writableFinished || abort.signal.aborted) return;
        request.log.info(
          { op: 'assist_client_gone', kind, requestId, workspaceId },
          'assist_client_gone',
        );
        abort.abort();
      };
      reply.raw.on('close', onClientGone);
      // A client that hung up while the membership SELECT was in flight is
      // ALREADY gone by the time we get here, and 'close' will not be emitted a
      // second time for it. Not checking this is how the original bug worked.
      if (reply.raw.destroyed) onClientGone();

      // A BOX rather than a `let`. The hook that fills this runs inside
      // `streamChatCompletions`, so TypeScript's control-flow analysis cannot
      // see the assignment and narrows a `let recorded = null` to the literal
      // `null` at every use below — which typechecks, and silently makes the
      // metering branch dead. A property on an object is not narrowed that way.
      const usageBox: { value: RecordedUsage | null } = { value: null };
      try {
        const result = await streamChatCompletions(
          {
            systemPrompt: prompt.system,
            userPrompt: prompt.user,
            apiKey: openrouter.apiKey,
            model,
            maxTokens: prompt.maxTokens,
            temperature: prompt.temperature,
            timeoutMs: openrouter.timeoutMs,
            appUrl: fastify.config.github.frontendUrl,
            caller: STAGE_FOR[kind],
            log: request.log,
            onUsage: (u) => {
              usageBox.value = u;
            },
            signal: abort.signal,
          },
          (delta) => {
            firstChunkAt ??= Date.now();
            frame('chunk', { requestId, text: delta });
          },
        );

        // Meter BEFORE the terminal frame. The `done` frame is the client's
        // signal that the call is finished and paid for; emitting it while the
        // row is still in flight would make "the stream said done" and "the
        // ledger has it" two different moments a reader has to reconcile.
        if (usageBox.value) await meter(request, kind, { requestId, workspaceId, actor }, usageBox.value);

        if (result.aborted) {
          // No `done` frame, deliberately: there is nobody left to read it, and
          // `done` means "finished and paid for", which this is not. The ledger
          // row written just above is the record of the call.
          request.log.info(
            {
              op: 'assist_aborted',
              kind,
              requestId,
              workspaceId,
              actor,
              model: result.servedModel ?? result.requestedModel,
              // CHARACTERS, not tokens. A chars/4 estimate here would sit in
              // the same field the completed path fills with the provider's own
              // count, and nothing downstream could tell them apart.
              chars: result.text.length,
              // The key that makes the real billed cost recoverable later.
              providerGenId: usageBox.value?.providerGenId ?? null,
              ttfbMs: firstChunkAt === null ? null : firstChunkAt - startedAt,
              abortedAfterMs: Date.now() - startedAt,
            },
            'assist_aborted',
          );
          return;
        }

        frame('done', {
          requestId,
          usage: {
            promptTokens: result.tokensIn ?? 0,
            completionTokens: result.tokensOut ?? 0,
            costUsd: result.costUsd ?? 0,
          },
          model: result.servedModel ?? result.requestedModel,
        });
        request.log.info(
          {
            op: 'assist_complete',
            kind,
            requestId,
            model: result.servedModel ?? result.requestedModel,
            chars: result.text.length,
            ttfbMs: firstChunkAt === null ? null : firstChunkAt - startedAt,
            totalMs: Date.now() - startedAt,
            costUsd: result.costUsd,
          },
          'assist_stream_complete',
        );
      } catch (err) {
        // A partial stream still costs money. If the provider reported usage
        // before it failed, the row is written anyway.
        if (usageBox.value) await meter(request, kind, { requestId, workspaceId, actor }, usageBox.value);
        // An OpenRouterError's message is ours and carries no key material, so
        // it is safe to hand to the client. An unknown throw's is not, so it
        // goes to the log and the client gets a constant.
        if (err instanceof OpenRouterError) {
          request.log.warn({ op: 'assist_provider_error', kind, requestId, code: err.code }, err.message);
          frame('error', { requestId, code: err.code, message: err.message });
        } else {
          request.log.error({ err, op: 'assist_failed', kind, requestId }, 'assist_failed');
          frame('error', {
            requestId,
            code: 'internal_error',
            message: 'The assistant request failed.',
          });
        }
      } finally {
        stopHeartbeat();
        if (!reply.raw.writableEnded) reply.raw.end();
      }
    };
  }

  const routeOpts = (schema: Record<string, unknown>): RouteShorthandOptions => ({
    bodyLimit: ASSIST_BODY_LIMIT,
    schema: { body: schema },
  });

  fastify.post<{ Body: AssistBody }>(
    '/complete',
    // `cursor` is required here and only here: a completion IS a position, and a
    // request without one silently completes line 1 of a file the user is not
    // looking at.
    routeOpts(bodySchema({}, ['content', 'cursor'])),
    makeHandler('complete'),
  );

  fastify.post<{ Body: AssistBody }>(
    '/explain',
    routeOpts(
      bodySchema(
        { level: { type: 'string', enum: ['brief', 'detailed', 'withExamples'] } },
        ['content'],
      ),
    ),
    makeHandler('explain'),
  );

  fastify.post<{ Body: AssistBody }>(
    '/diagnose',
    routeOpts(bodySchema({ errorText: { type: 'string', minLength: 1 } }, ['content', 'errorText'])),
    makeHandler('diagnose'),
  );
}
