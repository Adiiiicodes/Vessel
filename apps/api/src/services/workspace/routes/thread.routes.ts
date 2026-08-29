// thread.routes.ts — threads, turns and runs. (T097.)
//
// THE SHAPE, and why it is not the generation route's shape.
//
// `POST /generate/plan/stream` is one request that IS the run: it opens an SSE
// response, drives the pipeline inside the handler, and writes the turn's
// frames straight down the socket. That works for a wizard — one prompt, one
// long wait, one page — and it makes three things structurally impossible that
// an IDE needs. A client cannot ask "is it done yet" without holding the
// stream. A second turn has nowhere to go while the first is running. And the
// run's life is tied to a TCP connection, so a closed tab is an ambiguity
// nobody can resolve.
//
// So the turn and the watching of it are separate here:
//
//   POST /threads/:id/turns   opens a run, writes the user's message, starts
//                             the turn, and answers 202 {runId} at once.
//   GET  /runs/:id/events     replays and tails that run's frames. It is a
//                             READER. It never starts anything and closing it
//                             cannot stop anything — there is no path from this
//                             handler back to the driver at all.
//   POST /runs/:id/cancel     the ONLY way a client stops a run.
//   GET  /runs/:id            the same answer without a stream, for a poll.
//
// The stream is keyed by RUN, not by workspace, which also closes the
// cross-turn cursor hazard `stream-contract.md` §3 documents as needing a
// client-side fix: each run is its own URL with its own id counter from 1, so a
// `Last-Event-ID` held from another turn has nothing here to be applied to.
//
// ACCESS. Every handler resolves the workspace and runs `hasWorkspaceAccess`
// before anything else — membership, not ownership, so a teammate can work in a
// shared workspace. A caller without access gets 404, not 403, matching every
// sibling route: whether a workspace exists is not something they learn.
//
// The deny-by-default route guard (`plugins/route-guard.ts`) already Bearer-
// gates `/workspaces/*`, `/threads/*` and `/runs/*` the moment they exist,
// because none of them is on its allow-list. `route-guard.test.ts` pins that,
// because if it were ever wrong the failure is somebody else's workspace
// readable without a token and nothing else in the suite would notice.

import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { hasWorkspaceAccess } from '../../team/membership.js';
import { ThreadsRepository } from '../thread.repository.js';
import { RunsRepository } from '../run.repository.js';
import { GenerationEventStore } from '../../generation/utils/generation-event-store.js';
import {
  openRunStream,
  openRunStreamAppender,
  openRunStreamReader,
} from '../../generation/utils/run-stream.util.js';
import {
  startSseHeartbeat,
  writeSseHeaders,
} from '../../generation/utils/sse-persist.util.js';
import { runThreadTurn, THREAD_WORK_DIR } from '../../run/thread-turn.js';
import {
  userRejectionFeedback,
  type PermissionReply,
} from '../../controller/permission-responder.js';
import { normaliseQuestionAnswers } from '../../controller/question-responder.js';
import { filePatchFromSnapshot } from '../../controller/file-patch.js';
import { BillingService } from '../../billing/billing.service.js';
import { RunChargeService } from '../../billing/run-charge.service.js';
import { isTurnIntent, type TurnIntent } from '../../run/thread-policy.js';
import { cancelMarkerKey } from '../../sandbox/cancel-registry.js';
import { OpencodeClient } from '../../controller/opencode-client.js';

/** Longest prompt a turn accepts. Matches the safety gate's own ceiling. */
const MAX_PROMPT_CHARS = 100_000;

const TurnBody = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS }),
  intent: Type.Optional(
    Type.Union([Type.Literal('build'), Type.Literal('chat'), Type.Literal('refine')]),
  ),
  attachments: Type.Optional(Type.Array(Type.Unknown(), { maxItems: 20 })),
});

const CreateThreadBody = Type.Object({
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
});

/** opencode's own reply vocabulary, and nothing wider. */
const PermissionReplyBody = Type.Object({
  reply: Type.Union([Type.Literal('once'), Type.Literal('always'), Type.Literal('reject')]),
});

/**
 * Three accepted spellings of one answer — see `normaliseQuestionAnswers`.
 *
 * `answers` is `Unknown` on purpose. It is legitimately `string[][]` OR
 * `{questionId, optionIds}[]`, a union TypeBox would express as a schema nobody
 * can read for a payload that is normalised and re-validated one function later
 * anyway. The ceiling is what the schema is here for: an unbounded answer array
 * is a way to make the agent's reply route the expensive part of a request.
 */
const QuestionAnswerBody = Type.Object({
  answer: Type.Optional(Type.String({ minLength: 1, maxLength: 4_000 })),
  answers: Type.Optional(Type.Unknown()),
});

/** A run's public shape. `cost_usd` stays a decimal STRING — pg returns one and
 *  turning it into a float here is how a ledger loses its last two digits. */
interface RunView {
  id: string;
  threadId: string;
  workspaceId: string;
  status: string;
  terminationReason: string | null;
  intent: Record<string, unknown>;
  costUsd: string;
  creditsCharged: number;
  tokens: Record<string, unknown>;
  startedAt: string;
  finishedAt: string | null;
  error: Record<string, unknown> | null;
}

export async function threadRoutes(fastify: FastifyInstance): Promise<void> {
  const threads = new ThreadsRepository(fastify.db);
  const runs = new RunsRepository(fastify.db);
  // T110 — what bills a finished turn. It re-reads the run row and the call
  // ledger itself, so it needs nothing from the driver except the fact that the
  // turn is over.
  const runCharge = new RunChargeService({
    db: fastify.db,
    log: fastify.log,
    billing: new BillingService(fastify.db, fastify.log, fastify.redis),
  });
  const eventStore = new GenerationEventStore(fastify.db, fastify.log);
  const replayTtlSeconds = fastify.config.docker.containerTtlMinutes * 60;

  /** Resolve a run and prove the caller may see it. Null ⇒ answer 404. */
  const runForCaller = async (
    runId: string,
    userId: string,
  ): Promise<Awaited<ReturnType<RunsRepository['findById']>>> => {
    const run = await runs.findById(runId);
    if (!run) return null;
    if (!(await hasWorkspaceAccess(fastify.db, run.workspace_id, userId))) return null;
    return run;
  };

  const viewRun = (run: NonNullable<Awaited<ReturnType<RunsRepository['findById']>>>): RunView => ({
    id: run.id,
    threadId: run.thread_id,
    workspaceId: run.workspace_id,
    status: run.status,
    terminationReason: run.termination_reason,
    intent: run.intent ?? {},
    costUsd: run.cost_usd,
    creditsCharged: run.credits_charged,
    tokens: run.tokens ?? {},
    startedAt: new Date(run.started_at).toISOString(),
    finishedAt: run.finished_at ? new Date(run.finished_at).toISOString() : null,
    error: run.error,
  });

  // ─── POST /workspaces/:workspaceId/threads ────────────────────────────────
  fastify.post<{ Params: { workspaceId: string }; Body: { title?: string } }>(
    '/workspaces/:workspaceId/threads',
    { preHandler: [fastify.authenticate], schema: { body: CreateThreadBody } },
    async (request, reply) => {
      const { workspaceId } = request.params;
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, request.userId!))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const thread = await threads.create({
        workspaceId,
        // A thread is named by its first message in every product that has
        // them, and it has none yet. A placeholder the user can see is better
        // than an empty string that renders as a gap in the sidebar.
        title: request.body?.title?.trim() || 'New thread',
        createdBy: request.userId!,
      });
      return reply.code(201).send({ thread });
    },
  );

  // ─── GET /workspaces/:workspaceId/threads ─────────────────────────────────
  fastify.get<{ Params: { workspaceId: string }; Querystring: { includeArchived?: string } }>(
    '/workspaces/:workspaceId/threads',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const { workspaceId } = request.params;
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, request.userId!))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const items = await threads.listForWorkspace(workspaceId, {
        includeArchived: request.query?.includeArchived === 'true',
      });
      return reply.send({ items });
    },
  );

  // ─── GET /threads/:id ─────────────────────────────────────────────────────
  //
  // `activeRun` is what makes a thread REJOINABLE. Without it the run id exists
  // only in the reply to `POST /threads/:id/turns`, so the tab that started a
  // turn is the only thing in the world that can watch it: a second tab, or the
  // same tab after a reload, sees a conversation with no way to discover that
  // it is still being written to. It is the thread's NEWEST run rather than
  // only a live one, because "the last turn finished" and "I missed the start
  // of a turn" are different states and a client has to be able to tell them
  // apart — `status` is what it switches on.
  //
  // Same shape as `GET /runs/:id`'s `run`, deliberately: one run shape for a
  // client to parse rather than two that drift. `lastEventId` is advisory —
  // a client whose frames are gone replays from the START (no `Last-Event-ID`
  // header at all), because the frames it is missing are the ones BEFORE that
  // number.
  fastify.get<{ Params: { id: string } }>(
    '/threads/:id',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const thread = await threads.findById(request.params.id);
      if (!thread) return reply.code(404).send({ error: 'not_found' });
      if (!(await hasWorkspaceAccess(fastify.db, thread.workspace_id, request.userId!))) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const [messages, latestRun] = await Promise.all([
        threads.listMessages(thread.id),
        runs.latestForThread(thread.id),
      ]);
      let activeRun: (RunView & { lastEventId: number | null }) | null = null;
      if (latestRun) {
        const lastEventId = await eventStore
          .latestSeqForRun(latestRun.id)
          .catch(() => null);
        activeRun = { ...viewRun(latestRun), lastEventId };
      }
      return reply.send({ thread, messages, activeRun });
    },
  );

  // ─── POST /threads/:id/turns ──────────────────────────────────────────────
  //
  // 202 AND A RUN ID, before any work has happened. That is the contract: the
  // caller gets an addressable handle immediately and watches it at
  // `GET /runs/:id/events`, rather than being made to hold the stream that the
  // work happens to be written to.
  fastify.post<{
    Params: { id: string };
    Body: { prompt: string; intent?: TurnIntent; attachments?: unknown[] };
  }>(
    '/threads/:id/turns',
    { preHandler: [fastify.authenticate], schema: { body: TurnBody } },
    async (request, reply) => {
      const thread = await threads.findById(request.params.id);
      if (!thread) return reply.code(404).send({ error: 'not_found' });
      const workspaceId = thread.workspace_id;
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, request.userId!))) {
        return reply.code(404).send({ error: 'not_found' });
      }

      const prompt = request.body.prompt.trim();
      if (!prompt) return reply.code(400).send({ error: 'empty_prompt' });
      const intent: TurnIntent = isTurnIntent(request.body.intent) ? request.body.intent : 'build';

      const runId = randomUUID();

      // ONE STATEMENT OPENS BOTH. `thread_messages.run_id` has a foreign key and
      // the write order is backwards from what that implies — the user's
      // message is written now and the `runs` row is only closed at the end of
      // the turn — so the message insert carries an `ensured_run` CTE that
      // opens the run it names, `queued`, with this turn's intent on it. T096
      // found this the hard way: without it the first statement of every turn
      // dies on the constraint.
      await threads.insertMessage({
        threadId: thread.id,
        workspaceId,
        role: 'user',
        content: prompt,
        runId,
        intent: { kind: intent, source: 'thread_turn' },
        ...(request.body.attachments ? { attachments: request.body.attachments } : {}),
      });

      const { writer } = await openRunStream({
        redis: fastify.redis,
        store: eventStore,
        ttlSeconds: replayTtlSeconds,
        workspaceId,
        runId,
        log: fastify.log,
      });

      // FIRE AND FORGET, deliberately. Awaiting this is the blocking route all
      // over again. `runThreadTurn` never throws — it closes its own run row and
      // writes its own terminals — so the only thing this catch can see is a
      // bug in the shutdown path itself, and it must not become an unhandled
      // rejection that takes the process with it.
      void runThreadTurn(
        {
          config: fastify.config,
          log: fastify.log,
          threads,
          runs,
          llmUsage: fastify.sandboxPipeline.llmUsage,
          container: fastify.containerService,
          resume: fastify.resumeService,
          waitForEngineServices: (host, ports) =>
            fastify.sandboxPipeline.waitForEngineServices(host, ports),
          cancelRegistry: fastify.sandboxPipeline.cancelRegistry,
        },
        {
          workspaceId,
          threadId: thread.id,
          runId,
          userId: request.userId!,
          prompt,
          intent,
          platform: 'web',
          writer,
        },
      )
        // BILL THE TURN (T110). `runThreadTurn` closes its own `runs` row and
        // never throws, so this `.then` is exactly "the run has reached a
        // terminal state" — the seam the charge belongs on.
        //
        // HERE rather than inside the driver, deliberately. The driver's job is
        // to run an agent and close a row; the money is a decision ABOUT a
        // finished run, and `RunChargeService` re-reads the run and the call
        // ledger rather than trusting anything handed to it. Keeping it out of
        // `run/thread-turn.ts` also means no unit test of the driver has to
        // construct a billing service to test an agent.
        //
        // FAILED and CANCELLED runs arrive here too, and are refused inside, so
        // exactly one place in the codebase knows which endings bill.
        .then(() => runCharge.chargeRun({ runId, actorUserId: request.userId! }))
        .catch((err: unknown) => {
          fastify.log.error({ err, runId, threadId: thread.id }, 'thread_turn_unhandled');
        });

      return reply.code(202).send({ runId, threadId: thread.id, workspaceId, intent });
    },
  );

  // ─── GET /runs/:id ────────────────────────────────────────────────────────
  fastify.get<{ Params: { id: string } }>(
    '/runs/:id',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const run = await runForCaller(request.params.id, request.userId!);
      if (!run) return reply.code(404).send({ error: 'not_found' });
      return reply.send({ run: viewRun(run) });
    },
  );

  // ─── GET /runs/:id/events ─────────────────────────────────────────────────
  //
  // Replay from the client's `Last-Event-ID`, then tail. Byte-identical to what
  // was written live, because the buffer stores the exact wire record including
  // its `id:` line — so a client cannot tell a replayed frame from a live one,
  // which is the only way reconnection can be transparent.
  fastify.get<{ Params: { id: string } }>(
    '/runs/:id/events',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const run = await runForCaller(request.params.id, request.userId!);
      if (!run) return reply.code(404).send({ error: 'not_found' });

      const raw = request.headers['last-event-id'];
      const n = Number(Array.isArray(raw) ? raw[0] : (raw ?? '0'));
      const fromId = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;

      const buffer = openRunStreamReader(fastify.redis, replayTtlSeconds);

      // NO BUFFER ⇒ the durable log. The Redis stream expires with the
      // container TTL; `generation_events` does not, so a finished run stays
      // readable long after. There is nothing live to tail on this path, so it
      // is finite by definition and ends on a terminal — synthesised if the run
      // never persisted its own, because a client that never sees `done` keeps
      // reconnecting to a stream that can no longer grow.
      if (!(await buffer.exists(run.id))) {
        const persisted = await eventStore.recordsForRun(run.id, fromId);
        if (persisted.length === 0) {
          return reply.code(404).send({ error: 'no_events' });
        }
        writeSseHeaders(reply);
        for (const record of persisted) reply.raw.write(record);
        if (!persisted.some((r) => /^event: done$/m.test(r))) {
          reply.raw.write('event: done\ndata: {"source":"persisted"}\n\n');
        }
        reply.raw.end();
        return reply;
      }

      writeSseHeaders(reply);
      const stopHeartbeat = startSseHeartbeat(reply);
      // The client going away ends THIS READER and nothing else. The run keeps
      // going, keeps writing frames into the buffer, and is still there to
      // rejoin — which is the whole reason the turn is not driven from here.
      const readerAbort = new AbortController();
      request.raw.on('close', () => readerAbort.abort());
      try {
        await buffer.replay(
          run.id,
          fromId,
          (_event, record) => {
            if (reply.raw.writableEnded) return false;
            reply.raw.write(record);
            return true;
          },
          readerAbort.signal,
        );
      } finally {
        stopHeartbeat();
      }
      if (!reply.raw.writableEnded) reply.raw.end();
      return reply;
    },
  );

  // ─── POST /runs/:id/cancel ────────────────────────────────────────────────
  //
  // THREE MOVES, because a cancel has three ways to miss. The in-process abort
  // is instant but only works on the worker driving the run; the durable marker
  // is what the cancel registry polls, so a cancel that landed on the wrong
  // worker still lands within one poll period; and the direct session abort is
  // what actually stops the MODEL, because dropping our end of a turn does not
  // stop opencode driving the provider — that is what cost web run-4 fourteen
  // minutes and $0.50 after Stop was clicked.
  //
  // It does NOT touch container state. `cancelEnginePipeline` flips the
  // container to `cancelled`, which is right when the run IS the workspace's
  // reason to exist and wrong here: the preview proxy serves only while the
  // status cache says `running`, so cancelling a chat turn would 503 a preview
  // the user is looking at.
  fastify.post<{ Params: { id: string } }>(
    '/runs/:id/cancel',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const run = await runForCaller(request.params.id, request.userId!);
      if (!run) return reply.code(404).send({ error: 'not_found' });
      if (run.status !== 'queued' && run.status !== 'running') {
        // Already over. Idempotent rather than an error: a user pressing Stop
        // twice, or pressing it as the turn lands, is not doing anything wrong.
        return reply.send({ runId: run.id, status: run.status, cancelled: false });
      }

      const signalled = fastify.sandboxPipeline.cancelRegistry.abortLocal(run.id);

      // The durable half. TTL bounded so a marker cannot outlive its run and
      // cancel a later one that somehow reuses the id.
      await fastify.redis
        .setex(cancelMarkerKey(run.id), 3_600, '1')
        .catch((err: unknown) =>
          fastify.log.warn({ err, runId: run.id }, 'thread_cancel_marker_write_failed'),
        );

      // And the half that reaches the model.
      const aborted = await abortThreadSession(fastify, run.workspace_id, run.thread_id).catch(
        (err: unknown) => {
          fastify.log.warn({ err, runId: run.id }, 'thread_cancel_session_abort_failed');
          return false;
        },
      );

      fastify.log.info(
        { runId: run.id, workspaceId: run.workspace_id, signalled, aborted },
        'thread_run_cancel_requested',
      );
      return reply.code(202).send({ runId: run.id, status: 'cancelling', cancelled: true });
    },
  );

  // ─── The agent asks; these four are how it is answered ────────────────────
  //
  // THE ROUTE TALKS TO THE AGENT, NOT TO THE DRIVER, and that is the shape of
  // all four. There is deliberately no path from an HTTP handler back into
  // `runThreadTurn` — T097 built the seam that way so a closed tab could not
  // cancel a run — so a reply that had to reach the driver would need a channel
  // that does not exist and, on more than one worker, could not.
  //
  // It does not need one. opencode's permission and question routes are the
  // authoritative settlers of their own Deferreds: replying to the agent
  // directly unblocks the tool call, and the driver finds out the same way it
  // finds out about everything else — `permission.replied` / `question.replied`
  // arrive on the event stream it is already reading, and IT emits the
  // `permission_resolved` / `question_resolved` frame. One writer per run stays
  // true, and a reply sent from a TUI or a plugin produces the same frames as
  // one sent from here.
  //
  // ACCESS is `hasWorkspaceAccess` on the run's workspace, exactly as the other
  // run routes, answering 404 rather than 403. The ask id in the path is then
  // checked against what the agent actually has pending, because membership
  // proves the RUN is the caller's and says nothing about whether the permission
  // id they named belongs to it.

  /** The agent this thread is talking to, or null when there is nothing to talk to. */
  const agentForThread = async (
    workspaceId: string,
    threadId: string,
  ): Promise<{ client: OpencodeClient; sessionId: string } | null> => {
    const sessionId = await threads.getAgentSessionFor(threadId, 'web');
    if (!sessionId) return null;
    const row = await fastify.containerService.getProjectContainerRow(workspaceId);
    if (!row?.container_id) return null;
    const endpoints = await fastify.containerService.getContainerEndpoints(row.container_id);
    if (!endpoints?.host) return null;
    return {
      client: new OpencodeClient({
        baseUrl: `http://${endpoints.host}:${endpoints.ports.agent}`,
        directory: THREAD_WORK_DIR,
      }),
      sessionId,
    };
  };

  // ─── POST /runs/:id/permissions/:permissionId ─────────────────────────────
  fastify.post<{ Params: { id: string; permissionId: string }; Body: { reply: PermissionReply } }>(
    '/runs/:id/permissions/:permissionId',
    { preHandler: [fastify.authenticate], schema: { body: PermissionReplyBody } },
    async (request, reply) => {
      const run = await runForCaller(request.params.id, request.userId!);
      if (!run) return reply.code(404).send({ error: 'not_found' });
      if (run.status !== 'queued' && run.status !== 'running') {
        // The turn is over, so whatever it was asking about is no longer
        // pending — opencode fails every outstanding ask when the session
        // finalises. Answering now would be answering nothing.
        return reply.code(409).send({ error: 'run_not_active', status: run.status });
      }

      const agent = await agentForThread(run.workspace_id, run.thread_id);
      if (!agent) return reply.code(409).send({ error: 'agent_unavailable' });

      // Prove the id is really outstanding, and recover what it is ABOUT. The
      // second half is why this is not just validation: a refusal has to tell
      // the model what was refused, and the path parameter is only an id.
      const pending = await agent.client.listPermissions();
      const ask = pending.find((p) => p.id === request.params.permissionId);
      if (!ask) return reply.code(404).send({ error: 'permission_not_pending' });
      if (ask.sessionID && ask.sessionID !== agent.sessionId) {
        // Someone else's ask on a shared opencode process. 404, not 403 — the
        // same rule the workspace routes follow.
        return reply.code(404).send({ error: 'permission_not_pending' });
      }

      const decision = request.body.reply;
      const ok = await agent.client.replyPermission(
        request.params.permissionId,
        decision,
        decision === 'reject'
          ? userRejectionFeedback({
              id: ask.id,
              sessionId: ask.sessionID ?? null,
              action: ask.permission ?? 'unknown',
              resources: ask.patterns ?? [],
            })
          : undefined,
      );
      if (!ok) {
        fastify.log.error(
          { runId: run.id, permissionId: request.params.permissionId, decision },
          'thread_permission_reply_failed',
        );
        return reply.code(502).send({ error: 'agent_rejected_reply' });
      }

      fastify.log.info(
        {
          runId: run.id,
          workspaceId: run.workspace_id,
          permissionId: request.params.permissionId,
          action: ask.permission,
          decision,
        },
        'thread_permission_replied',
      );
      // NO `permission_resolved` FROM HERE. The driver writes it when opencode
      // confirms on the event stream — see the header note. Emitting it here as
      // well would put two frames on the stream for one decision, and the one
      // this handler could write is the one that has not happened yet.
      return reply.code(202).send({
        runId: run.id,
        permissionId: request.params.permissionId,
        reply: decision,
      });
    },
  );

  // ─── POST /runs/:id/questions/:questionId ─────────────────────────────────
  //
  // The answer travels as SELECTED LABELS, positionally aligned to the questions
  // — opencode's options have no ids — and the body may state that in any of
  // three ways (`normaliseQuestionAnswers`). The question set is read back from
  // the agent first so the positional array is the right LENGTH: a set of three
  // answered only at index 2 still has to send three entries, because opencode
  // zips the array against its own list.
  fastify.post<{
    Params: { id: string; questionId: string };
    Body: { answer?: string; answers?: unknown };
  }>(
    '/runs/:id/questions/:questionId',
    { preHandler: [fastify.authenticate], schema: { body: QuestionAnswerBody } },
    async (request, reply) => {
      const run = await runForCaller(request.params.id, request.userId!);
      if (!run) return reply.code(404).send({ error: 'not_found' });
      if (run.status !== 'queued' && run.status !== 'running') {
        return reply.code(409).send({ error: 'run_not_active', status: run.status });
      }
      const agent = await agentForThread(run.workspace_id, run.thread_id);
      if (!agent) return reply.code(409).send({ error: 'agent_unavailable' });

      const pending = await agent.client.listQuestions();
      const asked = pending.find((q) => q.id === request.params.questionId);
      if (!asked) return reply.code(404).send({ error: 'question_not_pending' });
      if (asked.sessionID && asked.sessionID !== agent.sessionId) {
        return reply.code(404).send({ error: 'question_not_pending' });
      }

      const answers = normaliseQuestionAnswers(request.body, asked.questions?.length ?? 1);
      if (answers.every((a) => a.length === 0)) {
        // An empty answer is not an answer, and forwarding it would resolve the
        // tool call with nothing in it. `POST /runs/:id/cancel` is how a user
        // gets out of a question they do not want to answer.
        return reply.code(400).send({ error: 'empty_answer' });
      }

      const ok = await agent.client.replyQuestion(request.params.questionId, answers);
      if (!ok) {
        fastify.log.error(
          { runId: run.id, questionId: request.params.questionId },
          'thread_question_reply_failed',
        );
        return reply.code(502).send({ error: 'agent_rejected_reply' });
      }
      fastify.log.info(
        { runId: run.id, workspaceId: run.workspace_id, questionId: request.params.questionId },
        'thread_question_answered',
      );
      return reply
        .code(202)
        .send({ runId: run.id, questionId: request.params.questionId, answers });
    },
  );

  // ─── POST /runs/:id/undo · POST /runs/:id/redo ────────────────────────────
  //
  // THE AGENT OWNS THE HISTORY. `POST /session/:id/revert { messageID }` takes a
  // git snapshot of the worktree as it is now — so redo has something to restore
  // — and then rewrites the files from the snapshots it kept per message. This
  // handler does not touch a file; reimplementing it host-side would mean a
  // second, disagreeing idea of what a workspace's history is, against a session
  // database that lives inside the container.
  //
  // WHICH MESSAGE. `runs.summary.agentMessageId` — the id of the USER message
  // this run sent, captured off the event stream by the driver and written when
  // the run closed. A thread's session is shared by every turn in it, so a run
  // cannot be identified by its session, and reverting the newest message would
  // undo whichever turn happened to be last rather than the one asked for.
  //
  // A run from before T098 has no such id and answers 409 rather than guessing.
  const revertRoute = (
    path: string,
    direction: 'undo' | 'redo',
  ): void => {
    fastify.post<{ Params: { id: string } }>(
      path,
      { preHandler: [fastify.authenticate] },
      async (request, reply) => {
        const run = await runForCaller(request.params.id, request.userId!);
        if (!run) return reply.code(404).send({ error: 'not_found' });
        if (run.status === 'queued' || run.status === 'running') {
          // opencode refuses to revert a BUSY session (409 SessionBusyError) and
          // it is right to: rewriting files underneath a running turn races that
          // turn's own writes. Caught here so the answer names the run rather
          // than relaying an agent error code.
          return reply.code(409).send({ error: 'run_still_active', status: run.status });
        }

        const summary = (run.summary ?? {}) as { agentSessionId?: string; agentMessageId?: string };
        const messageId = summary.agentMessageId;
        if (!messageId) return reply.code(409).send({ error: 'run_not_revertable' });

        const agent = await agentForThread(run.workspace_id, run.thread_id);
        if (!agent) return reply.code(409).send({ error: 'agent_unavailable' });
        // The run's OWN session, not the thread's current one. They are normally
        // the same string; they are not when the thread has since started a cold
        // session, and reverting a message id into a session that never saw it
        // is how an undo silently does nothing.
        const sessionId = summary.agentSessionId ?? agent.sessionId;

        const res =
          direction === 'undo'
            ? await agent.client.revert(sessionId, messageId)
            : await agent.client.unrevert(sessionId);
        if (!res.ok) {
          if (res.status === 409) return reply.code(409).send({ error: 'agent_session_busy' });
          fastify.log.error(
            { runId: run.id, direction, status: res.status },
            'thread_run_revert_failed',
          );
          return reply.code(502).send({ error: 'agent_refused', status: res.status });
        }

        // What moved, from the agent's own snapshot diff — the only source that
        // knows, because no tool call happened here to read arguments off.
        const diff = await agent.client.sessionDiff(sessionId, messageId);
        const wide = diff.length === 0 ? await agent.client.sessionDiff(sessionId) : diff;
        const patches = wide
          .map((entry) => filePatchFromSnapshot(entry))
          .filter((x): x is NonNullable<typeof x> => x !== null);
        const files = patches.map((p) => p.path);
        const additions = patches.reduce((n, p) => n + p.additions, 0);
        const deletions = patches.reduce((n, p) => n + p.deletions, 0);

        // Onto the run's stream, continuing its id space. The turn is over, so
        // nothing else is stamping ids — see `openRunStreamAppender` for why
        // that makes a second writer legitimate here and nowhere else, and for
        // why this response carries the whole result as well.
        const lastSeq = await eventStore.latestSeqForRun(run.id).catch(() => null);
        const writer = openRunStreamAppender({
          redis: fastify.redis,
          store: eventStore,
          ttlSeconds: replayTtlSeconds,
          workspaceId: run.workspace_id,
          runId: run.id,
          log: fastify.log,
          startSeq: lastSeq ?? 0,
        });
        writer.write(direction === 'undo' ? 'run_reverted' : 'run_restored', {
          runId: run.id,
          files,
          additions,
          deletions,
        });
        for (const patch of patches) {
          // BOTH events, in that order, for the same reason the turn emits both:
          // a panel that only knows `file_write` refreshes, and one that knows
          // `file_patch` can show what changed without fetching.
          writer.write('file_write', { engine: 'astra', path: patch.path });
          writer.write('file_patch', { engine: 'astra', ...patch, source: 'revert' });
        }

        fastify.log.info(
          {
            runId: run.id,
            workspaceId: run.workspace_id,
            direction,
            files: files.length,
            additions,
            deletions,
          },
          'thread_run_reverted',
        );
        return reply.send({
          runId: run.id,
          direction,
          files,
          additions,
          deletions,
          patches,
        });
      },
    );
  };
  revertRoute('/runs/:id/undo', 'undo');
  revertRoute('/runs/:id/redo', 'redo');

  /**
   * Ask the agent to stop the session this thread is talking to.
   *
   * Best-effort throughout and non-throwing: the abort signal above is the
   * authoritative stop for the worker that owns the run, and this is what makes
   * the stop real for the provider. `POST /session/:id/abort` is idempotent and
   * answers `true` even for a session it has never heard of, so a stale id
   * costs one request and no confusion.
   */
  async function abortThreadSession(
    _app: FastifyInstance,
    workspaceId: string,
    threadId: string,
  ): Promise<boolean> {
    const agent = await agentForThread(workspaceId, threadId);
    if (!agent) return false;
    await agent.client.abort(agent.sessionId);
    return true;
  }
}
