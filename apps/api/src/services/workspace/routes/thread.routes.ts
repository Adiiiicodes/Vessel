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
  openRunStreamReader,
} from '../../generation/utils/run-stream.util.js';
import {
  startSseHeartbeat,
  writeSseHeaders,
} from '../../generation/utils/sse-persist.util.js';
import { runThreadTurn } from '../../run/thread-turn.js';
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
    app: FastifyInstance,
    workspaceId: string,
    threadId: string,
  ): Promise<boolean> {
    const sessionId = await threads.getAgentSessionFor(threadId, 'web');
    if (!sessionId) return false;
    const row = await app.containerService.getProjectContainerRow(workspaceId);
    if (!row?.container_id) return false;
    const endpoints = await app.containerService.getContainerEndpoints(row.container_id);
    if (!endpoints?.host) return false;
    const client = new OpencodeClient({
      baseUrl: `http://${endpoints.host}:${endpoints.ports.agent}`,
      directory: '/app',
    });
    await client.abort(sessionId);
    return true;
  }
}
