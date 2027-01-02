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
//                             409 `turn_in_progress` (with the run that holds
//                             it) while another turn is running anywhere in
//                             the workspace — see `workspace-turn-lease.ts`.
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
import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { AppError } from '@vessel/shared';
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
import { capturePagesBeforeTurn, runPostTurnChecks } from '../../run/post-turn-checks.js';
import { ensurePreviewAfterTurn } from '../../run/preview.js';
import { withAgentCursor } from '../../run/agent-cursor.js';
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
import { WORKSPACE_USER } from '../../sandbox/workspace-user.js';
import { OpencodeClient } from '../../controller/opencode-client.js';
import {
  MAX_ATTACHMENTS_PER_GENERATION,
  MAX_ATTACHMENT_BYTES,
  type AttachmentUploadResult,
  type UploadedAttachmentFile,
} from '../../generation/attachment.service.js';
import type { AttachmentRecord } from '../../generation/attachment.repository.js';
import {
  attachmentStorageErrorResponse,
  isAttachmentStorageFailure,
} from '../../generation/attachment-storage-error.util.js';
import { takeDesignBrief } from '../../figma/design-brief.store.js';
import { visionPrepassConfigured } from '../../run/thread-attachments.js';
import {
  acquireWorkspaceTurnLease,
  TURN_IN_PROGRESS_CODE,
  readWorkspaceTurnHolder,
} from '../../run/workspace-turn-lease.js';
import { walletCeilingUsd } from '../../run/turn-budget.js';
import { loadPricingConfigFromEnv } from '../../billing/utils/cost-pricing.util.js';
import { currentPriceBasis } from '../../../config/env/billing.js';

/** Longest prompt a turn accepts. Matches the safety gate's own ceiling. */
const MAX_PROMPT_CHARS = 100_000;

/** A uuid, and nothing that could reach the database as a bad cast. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TurnBody = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: MAX_PROMPT_CHARS }),
  intent: Type.Optional(
    Type.Union([Type.Literal('build'), Type.Literal('chat'), Type.Literal('refine')]),
  ),
  // T097 accepted this as `unknown[]` and stored it on the message unread; T107
  // reads it. Narrowed to STRINGS because that is what it always meant — the
  // ids `POST /threads/:id/attachments` handed back — and a schema that still
  // said `unknown` would let a client send an object and get a 404 from the
  // resolver instead of a 400 from the door. The 20-item ceiling stays as the
  // DoS bound; the product limit (5) is the attachment service's and answers
  // with its own code.
  attachments: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 20 })),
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
  /** What the user was told about a turn that did not complete (`turn-failure.ts`). */
  failure: Record<string, unknown> | null;
  /**
   * What was found after a turn that changed files — the agent's own build
   * gate, the preview, the host's checks (`runs.summary.postTurn`). Null when
   * nothing was checked. A `succeeded` run can carry findings here.
   */
  postTurn: Record<string, unknown> | null;
}

/**
 * How long a generation's `runs` row is believed to be live work.
 *
 * The generation pipeline (`POST /workspaces/:id/prompt`, `/generate/*`) does
 * not take the workspace turn lease; its queued/running run row is the only
 * record that it is driving the container. Nothing sweeps a row whose process
 * died, so the row is only believed this long — past it, refusing would lock
 * every thread of the workspace behind a generation that no longer exists.
 * Thirty minutes is longer than any generation's wall clock.
 */
const GENERATION_RUN_LIVE_WINDOW_MS = 30 * 60_000;

export async function threadRoutes(fastify: FastifyInstance): Promise<void> {
  const threads = new ThreadsRepository(fastify.db);
  const runs = new RunsRepository(fastify.db);
  // T110 — what bills a finished turn. It re-reads the run row and the call
  // ledger itself, so it needs nothing from the driver except the fact that the
  // turn is over.
  const billing = new BillingService(fastify.db, fastify.log, fastify.redis);
  const runCharge = new RunChargeService({ db: fastify.db, log: fastify.log, billing });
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

  const viewRun = (run: NonNullable<Awaited<ReturnType<RunsRepository['findById']>>>): RunView => {
    const failure = (run.summary?.['failure'] ?? null) as Record<string, unknown> | null;
    return {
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
      // `runs.error` holds the engine's own words — the operator's record. A run
      // that carries a taxonomy failure answers with THAT instead, so a poll
      // cannot read back the provider text the stream was just stopped from
      // sending.
      error:
        run.error && failure
          ? { code: failure['code'], message: failure['title'], incidentId: failure['incidentId'] }
          : run.error,
      failure,
      postTurn: (run.summary?.['postTurn'] ?? null) as Record<string, unknown> | null,
    };
  };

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

  // ─── Attachments ──────────────────────────────────────────────────────────
  //
  // WHY HERE AND NOT ON `/generate/attachments`. That route exists and works —
  // it is the generation composer's, it is owner-scoped, and it has no idea
  // what a thread is. Three things a conversation needs are outside what it can
  // express:
  //
  //   * A THREAD to belong to. `run_id IS NULL` alone is "every pending upload
  //     this user has anywhere", so two threads open in two tabs would each
  //     claim the other's images.
  //   * MEMBERSHIP, not ownership, on the way back out. A teammate reading a
  //     shared thread has to be able to see the screenshot the turn was given,
  //     and `user_id` cannot say that.
  //   * A LIFECYCLE tied to the message being composed: uploaded now, consumed
  //     by the next turn, removable before it is sent.
  //
  // The SERVICE underneath is the same one — same caps, same types, same MinIO
  // key layout, same orphan janitor — because "how big may an image be" is one
  // product answer and two copies of it would drift.
  //
  // Multipart is registered in THIS plugin's encapsulation context only, the
  // way `generation.routes.ts` registers its own. Every other route here keeps
  // parsing JSON. `files: 20` is a DoS backstop well above the product limit;
  // the precise "at most 5 images" 4xx comes from the service.
  await fastify.register(multipart, {
    limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 20 },
  });

  /** The shape every attachment error answers in. */
  const attachmentError = (
    reply: FastifyReply,
    status: number,
    code: string,
    message: string,
  ): FastifyReply => reply.status(status).send({ error: { code, message } });

  /** 404 for an attachment, spelled once — it is the answer to four questions. */
  const attachmentNotFound = (reply: FastifyReply): FastifyReply =>
    attachmentError(reply, 404, 'NOT_FOUND', 'Attachment not found');

  /** A row's public shape. Never the storage key. */
  const viewAttachment = (
    record: AttachmentRecord,
  ): { id: string; contentType: string; bytes: number; url: string; createdAt: string } => ({
    id: record.id,
    contentType: record.contentType,
    bytes: record.bytes,
    // The SERVING url, not the object-store one. `AttachmentService.upload`
    // returns a storage URL that on the MinIO backend points at MINIO_ENDPOINT
    // — an address a real browser cannot reach — which is why the bytes are
    // streamed through an authenticated route instead.
    url: `/attachments/${record.id}`,
    createdAt: new Date(record.createdAt).toISOString(),
  });

  /**
   * Resolve a thread and prove the caller is in its workspace.
   * Null ⇒ answer 404, exactly as an unknown id would.
   */
  const threadForCaller = async (
    threadId: string,
    userId: string,
  ): Promise<{ id: string; workspace_id: string } | null> => {
    const thread = await threads.findById(threadId);
    if (!thread) return null;
    if (!(await hasWorkspaceAccess(fastify.db, thread.workspace_id, userId))) return null;
    return thread;
  };

  // ─── POST /threads/:id/attachments ────────────────────────────────────────
  fastify.post<{ Params: { id: string } }>(
    '/threads/:id/attachments',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const thread = await threadForCaller(request.params.id, request.userId!);
      if (!thread) return reply.code(404).send({ error: 'not_found' });

      const files: UploadedAttachmentFile[] = [];
      for await (const part of request.files()) {
        const buffer = await part.toBuffer();
        // `part.file.truncated` is multipart's own ceiling being hit. It has to
        // be checked HERE rather than left to the service's byte check: the
        // stream was cut at the limit, so what reached the buffer is a valid,
        // under-limit, CORRUPT image, and the service would happily store it.
        if (part.file.truncated) {
          return attachmentError(
            reply,
            413,
            'ATTACHMENT_TOO_LARGE',
            `Image exceeds the ${MAX_ATTACHMENT_BYTES}-byte limit`,
          );
        }
        files.push({ contentType: part.mimetype, buffer });
      }

      let uploaded: AttachmentUploadResult[];
      try {
        uploaded = await fastify.attachmentService.upload(request.userId!, files, {
          threadId: thread.id,
          workspaceId: thread.workspace_id,
        });
      } catch (err) {
        // The service's own 4xx (count, type, size, quota) carry the code the
        // client should branch on; anything else is the object store or its row
        // write, and reads as a 500 unless it is named.
        if (err instanceof AppError) {
          return attachmentError(reply, err.statusCode, err.code, err.message);
        }
        if (isAttachmentStorageFailure(err)) {
          request.log.error({ err, threadId: thread.id }, 'thread_attachment_upload_storage_failed');
          const { status, body } = attachmentStorageErrorResponse();
          return reply.status(status).send(body);
        }
        throw err;
      }

      request.log.info(
        {
          threadId: thread.id,
          workspaceId: thread.workspace_id,
          userId: request.userId,
          count: uploaded.length,
          bytes: uploaded.reduce((sum, a) => sum + a.bytes, 0),
        },
        'thread_attachment_uploaded',
      );

      return reply.code(201).send({
        attachments: uploaded.map((a) => ({
          id: a.id,
          contentType: a.content_type,
          bytes: a.bytes,
          url: `/attachments/${a.id}`,
        })),
        // Said at UPLOAD time, not only after the turn: a composer that shows a
        // thumbnail can also say whether the agent will get a description of it,
        // and on a deployment with no vision key that is the difference between
        // "attached" and "attached, and the agent will have to open it itself".
        visionPrepass: visionPrepassConfigured(fastify.config.openrouter)
          ? 'available'
          : 'unavailable',
      });
    },
  );

  // ─── GET /threads/:id/attachments ─────────────────────────────────────────
  //
  // The PENDING set — what is attached to the message being composed. A
  // consumed attachment is part of a turn's record and is reached through that
  // turn's message, not through this list.
  fastify.get<{ Params: { id: string } }>(
    '/threads/:id/attachments',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const thread = await threadForCaller(request.params.id, request.userId!);
      if (!thread) return reply.code(404).send({ error: 'not_found' });
      const pending = await fastify.attachmentService
        .getRepository()
        .listPendingForThread(thread.id);
      return reply.send({ items: pending.map(viewAttachment) });
    },
  );

  // ─── GET /attachments/:id ─────────────────────────────────────────────────
  //
  // THE ACCESS RULE IS OWNER **OR** MEMBER, and it is two checks rather than
  // one on purpose. `user_id` covers the generation composer's uploads, which
  // have no workspace on them at all; `workspace_id` + `hasWorkspaceAccess`
  // covers a thread upload a teammate needs to see. A non-member gets 404 —
  // never 403 — so an id cannot be probed for existence.
  //
  // The bytes are STREAMED through this authenticated route rather than handed
  // out as a presigned URL, for the reason `getPresignedDownloadUrl` documents:
  // on the MinIO backend that URL points at MINIO_ENDPOINT, which a browser
  // cannot reach. Streaming works on both backends and keeps the object store
  // off the public path.
  fastify.get<{ Params: { id: string } }>(
    '/attachments/:id',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const { id } = request.params;
      // A malformed id must 404, not reach the database as a bad uuid cast and
      // come back as a 500.
      if (!id || !UUID_RE.test(id)) return attachmentNotFound(reply);

      const record = await fastify.attachmentService.getRepository().findById(id);
      if (!record) return attachmentNotFound(reply);

      const owner = record.userId === request.userId;
      const member =
        !owner &&
        record.projectId !== null &&
        (await hasWorkspaceAccess(fastify.db, record.projectId, request.userId!));
      if (!owner && !member) return attachmentNotFound(reply);

      let buffer: Buffer;
      try {
        buffer = await fastify.storageService.downloadAssetBuffer(record.storageKey);
      } catch (err) {
        // The row outlived its object (a swept bucket, a backend swap). Gone,
        // not a server fault — the panel renders a placeholder.
        request.log.warn({ err, attachmentId: id }, 'thread_attachment_fetch_failed');
        return attachmentNotFound(reply);
      }

      void reply.header('content-type', record.contentType);
      void reply.header('content-length', String(buffer.length));
      // Immutable: an attachment's bytes never change and the id is already
      // unguessable. `private` keeps it out of any shared cache.
      void reply.header('cache-control', 'private, max-age=31536000, immutable');
      return reply.send(buffer);
    },
  );

  // ─── DELETE /attachments/:id ──────────────────────────────────────────────
  //
  // Un-attach something picked by mistake, before it is sent. OWNER-only and
  // PENDING-only: an attachment a turn has already been given is part of that
  // turn's record, and deleting it would leave a run whose prompt names a file
  // nothing can serve. A consumed id therefore answers 404, the same as one
  // that never existed — the caller cannot act on the difference.
  fastify.delete<{ Params: { id: string } }>(
    '/attachments/:id',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const { id } = request.params;
      if (!id || !UUID_RE.test(id)) return attachmentNotFound(reply);
      const removed = await fastify.attachmentService
        .getRepository()
        .deletePendingOwned(id, request.userId!);
      if (!removed) return attachmentNotFound(reply);
      // The object is left to the janitor rather than deleted inline: a failed
      // storage delete must not fail a request whose row is already gone, and
      // the sweep is what owns "bytes with no row" everywhere else.
      request.log.info({ attachmentId: id, userId: request.userId }, 'thread_attachment_removed');
      return reply.code(204).send();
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
    Body: { prompt: string; intent?: TurnIntent; attachments?: string[] };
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

      // NO BALANCE, NO TURN. The charge lands after the run, so without this an
      // empty wallet ran every turn on the provider's bill and only a log line
      // (`run_charge_refused`) noticed. `getWallet` also opens the wallet and
      // its starter grant, so a brand-new user is not refused here.
      // ponytail: checks for ANY balance, not for the turn's cost, which is not
      // known yet. How far the turn may then go is bounded below, by the same
      // balance (`walletCeilingUsd`).
      const wallet = await billing.getWallet(request.userId!);
      if (wallet.total_credits <= 0) {
        return reply.code(402).send({ error: 'insufficient_credits' });
      }

      // ── WHICH IMAGES THIS TURN CARRIES ─────────────────────────────────────
      //
      // TWO WAYS IN, and the explicit one always wins.
      //
      // `attachments: [ids]` is the contract (stream-contract.md §5.2) and it is
      // what a client that knows about attachments sends. When the field is
      // ABSENT the turn adopts the thread's pending uploads instead — the ones
      // `POST /threads/:id/attachments` has taken and no turn has consumed.
      //
      // That second path is not convenience. The composer's send button belongs
      // to the agent panel and the attach button belongs here; the pickup is
      // what makes "the images the user can see above the box" and "the images
      // the turn gets" the same set without the two halves having to be wired
      // through one another. It is safe because it is VISIBLE: the pending list
      // is exactly what `GET /threads/:id/attachments` returns and exactly what
      // `DELETE /attachments/:id` removes, so what you see is what gets sent.
      //
      // An EMPTY array is a statement, not an absence: `attachments: []` means
      // "send nothing", and the pending set is left alone for the next turn.
      let attachmentRecords: AttachmentRecord[] = [];
      const explicitIds = request.body.attachments;
      try {
        if (explicitIds !== undefined) {
          attachmentRecords = await fastify.attachmentService.resolveForThread(
            thread.id,
            explicitIds,
          );
        } else {
          attachmentRecords = await fastify.attachmentService
            .getRepository()
            .listPendingForThread(thread.id, MAX_ATTACHMENTS_PER_GENERATION);
        }
      } catch (err) {
        if (err instanceof AppError) {
          return reply
            .status(err.statusCode)
            .send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }

      // A GENERATION IS A TURN TOO, and it does not hold the lease below: the
      // pipeline behind `/prompt` and `/generate/*` drives the same container
      // with its own agent session, and a workspace created from a brief is
      // mid-generation at exactly the moment its IDE opens. Without this the
      // thread turn was accepted and a second agent edited /app beside the
      // first, then force-restarted the dev server the pipeline was booting.
      // Thread turns are excluded by their intent: they ARE serialised by the
      // lease, and a `running` one with no lease behind it is a dead process's.
      // ponytail: closes this direction only. A generation STARTED under a
      // running thread turn is still let through until the pipeline's entry
      // point takes the same lease.
      const newest = await runs.latestForWorkspace(workspaceId);
      if (
        newest &&
        (newest.status === 'queued' || newest.status === 'running') &&
        (newest.intent as { source?: unknown } | null)?.source !== 'thread_turn' &&
        Date.now() - new Date(newest.started_at).getTime() < GENERATION_RUN_LIVE_WINDOW_MS
      ) {
        return reply.code(409).send({
          error: TURN_IN_PROGRESS_CODE,
          message: 'This workspace is still being generated. Wait for it to finish, or stop it.',
          activeRun: { runId: newest.id, threadId: newest.thread_id },
        });
      }

      const runId = randomUUID();

      // ONE TURN PER WORKSPACE. Taken LAST of the refusals and before the first
      // write, so a turn that is refused has left nothing behind — no message,
      // no queued run. The same thread is refused like any other: the driver
      // has no way to join a session that is already mid-turn.
      const claim = await acquireWorkspaceTurnLease(
        fastify.redis,
        { workspaceId, runId, threadId: thread.id },
        fastify.log,
      );
      if (!claim.acquired) {
        return reply.code(409).send({
          error: TURN_IN_PROGRESS_CODE,
          message: 'Another turn is already running in this workspace. Wait for it to finish, or stop it.',
          // The run to watch or cancel. Null only if it ended in the instant
          // between the refusal and the read — retrying then succeeds.
          activeRun: claim.holder
            ? { runId: claim.holder.runId, threadId: claim.holder.threadId }
            : null,
        });
      }
      const { lease } = claim;

      // WHAT THIS CALLER CAN PAY FOR, as a ceiling on the turn's spend. No
      // ceiling when the balance is not what limits them: pay-as-you-go bills
      // the overflow, and flat pricing does not charge by cost at all. A failed
      // read is also no ceiling — the configured cap still stands, and a
      // billing hiccup must not shrink somebody's turn to cents.
      let walletCeiling: number | undefined;
      try {
        const subscription = await billing.getActiveSubscription(request.userId!);
        if (!subscription?.payg_enabled && currentPriceBasis() === 'measured') {
          walletCeiling = walletCeilingUsd(wallet.total_credits, loadPricingConfigFromEnv());
        }
      } catch (err) {
        request.log.warn({ err, runId }, 'thread_turn_wallet_ceiling_unavailable');
      }

      // Between the claim and the hand-off to the turn, nothing else will give
      // the workspace back: a throw here would lock it for a full TTL.
      let writer: Awaited<ReturnType<typeof openRunStream>>['writer'];
      try {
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
          // The RESOLVED ids, not the request's. What is on the message is what
          // the turn was actually given: an id the resolver rejected never
          // reaches here (the request 404s), and an adopted pending upload has no
          // id in the request at all.
          ...(attachmentRecords.length > 0
            ? { attachments: attachmentRecords.map((a) => a.id) }
            : {}),
        });

        ({ writer } = await openRunStream({
          redis: fastify.redis,
          store: eventStore,
          ttlSeconds: replayTtlSeconds,
          workspaceId,
          runId,
          log: fastify.log,
        }));
      } catch (err) {
        await lease.release();
        throw err;
      }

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
          // The cold-session workspace primer's one exec. `makeExec` is the
          // scrubbed seam (exec-env.ts) and it runs as the workspace user: the
          // command lists a tenant's files and has no business being root.
          exec: (containerId, cmd) =>
            fastify.sandboxPipeline.makeExec(containerId, WORKSPACE_USER)(cmd),
          // T107 — the images and the imported design. Both are OPTIONAL on the
          // driver, so a turn with neither reaches exactly the code T097 wrote.
          // After a turn that changed files: is the preview still up, and do
          // the pages still answer. Arrow-wrapped so the pipeline keeps its
          // `this`; every exec underneath is the scrubbed seam, as the
          // workspace user. Findings are reported on the run, never fail it.
          postTurn: {
            capturePages: (spec) =>
              capturePagesBeforeTurn(
                { makeExec: (id, user) => fastify.sandboxPipeline.makeExec(id, user), log: fastify.log },
                spec,
              ),
            ensurePreview: (spec) =>
              ensurePreviewAfterTurn(
                { container: fastify.containerService, pipeline: fastify.sandboxPipeline, log: fastify.log },
                spec,
              ),
            runChecks: ({ budgetMs, ...spec }) =>
              runPostTurnChecks(
                {
                  log: fastify.log,
                  container: fastify.containerService,
                  makeExec: (id, user) => fastify.sandboxPipeline.makeExec(id, user),
                  detectWorkspaceStack: (exec, workDir) =>
                    fastify.sandboxPipeline.detectWorkspaceStack(exec, workDir),
                  budgetMs,
                },
                spec,
              ),
          },
          attachments: fastify.attachmentService,
          designBrief: { take: (id: string) => takeDesignBrief(fastify.redis, id) },
        },
        {
          workspaceId,
          threadId: thread.id,
          runId,
          userId: request.userId!,
          prompt,
          intent,
          platform: 'web',
          // Also tells the room where the agent is working (agent-cursor.ts).
          writer: withAgentCursor(writer, {
            redis: fastify.redis,
            workspaceId,
            runId,
            userId: request.userId!,
            log: fastify.log,
          }),
          // The turn owns the lease from here and releases it on every exit.
          lease,
          // A turn with a post-turn phase closes its row before the phase;
          // charged then, so a restart in the phase does not make it free.
          onRunClosed: () => runCharge.chargeRun({ runId, actorUserId: request.userId! }),
          ...(walletCeiling !== undefined ? { walletCeilingUsd: walletCeiling } : {}),
          ...(attachmentRecords.length > 0 ? { attachments: attachmentRecords } : {}),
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
        // The rejection arm is for the turn that did not run: `runThreadTurn`
        // rejecting is a bug, and a bug must not also lock the workspace. It
        // is NOT a `finally`: a turn that returned has released its own lease,
        // or is deliberately keeping it over post-turn work still running in
        // the container, and releasing it here would hand the workspace to the
        // next turn underneath that work.
        .then(
          () => runCharge.chargeRun({ runId, actorUserId: request.userId! }),
          (err: unknown) => {
            void lease.release();
            throw err;
          },
        )
        .catch((err: unknown) => {
          fastify.log.error({ err, runId, threadId: thread.id }, 'thread_turn_unhandled');
        });

      return reply.code(202).send({
        runId,
        threadId: thread.id,
        workspaceId,
        intent,
        // ONLY when the turn carries images, so an ordinary turn's 202 is
        // byte-identical to what T097 specified.
        //
        // `visionPrepass` here is the DEPLOYMENT's answer — 'pending' means a
        // key and a model exist and the pre-pass is about to run — not the
        // outcome, which cannot be known before the 202 by construction. The
        // outcome lands on `runs.summary.visionPrepass`. Saying `'skipped'` up
        // front is the case that matters: a client can tell the user the agent
        // will be opening the file itself, instead of leaving them to guess
        // from an answer that does not mention the image.
        ...(attachmentRecords.length > 0
          ? {
              attachments: {
                count: attachmentRecords.length,
                ids: attachmentRecords.map((a) => a.id),
                visionPrepass: visionPrepassConfigured(fastify.config.openrouter)
                  ? 'pending'
                  : 'skipped',
              },
            }
          : {}),
      });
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
        // A run's row closes BEFORE its post-turn phase (preview restart, the
        // checks), and Stop has to keep working through it: while this run
        // still holds the workspace's turn slot there is something to stop.
        const holder = await readWorkspaceTurnHolder(fastify.redis, run.workspace_id);
        if (holder?.runId !== run.id) {
          // Already over. Idempotent rather than an error: a user pressing Stop
          // twice, or pressing it as the turn lands, is not doing anything wrong.
          return reply.send({ runId: run.id, status: run.status, cancelled: false });
        }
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
        workspaceId,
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

        // A REVERT REWRITES THE WORKTREE, so it takes the workspace's turn slot
        // like a turn does. The status check above is about THIS run; it says
        // nothing about another thread's turn editing the same files, or about
        // a later run of this thread that has answered and is in its post-turn
        // phase — the session is idle then, so the agent's own busy refusal
        // does not fire, and the checks would report a tree that is neither
        // run's. Held for the revert, so a turn cannot start under it either.
        const claim = await acquireWorkspaceTurnLease(
          fastify.redis,
          { workspaceId: run.workspace_id, runId: run.id, threadId: run.thread_id },
          fastify.log,
        );
        if (!claim.acquired) {
          return reply.code(409).send({
            error: TURN_IN_PROGRESS_CODE,
            message: 'A turn is running in this workspace. Wait for it to finish, or stop it.',
            activeRun: claim.holder,
          });
        }
        try {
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
            // 0 = the agent was never reached. An asleep workspace, not a verdict
            // on the run — and retryable, which the two below are not.
            if (res.status === 0) return reply.code(409).send({ error: 'agent_unavailable' });
            // THE AGENT'S 404 IS THE ANSWER, and only its 404. Its sessions live
            // in its own store, and that store can be younger than the run: the
            // harness was swapped, or the container was recreated without its
            // volume. That used to leave here as a 502 `agent_refused` — "the
            // agent is broken" for what is really "this run's history no longer
            // exists". A code of its own rather than `run_not_revertable`: that
            // one means the run never recorded a message; this one means it did
            // and the snapshots behind it are gone.
            //
            // Decided on the STATUS of the revert itself rather than on a probe
            // beforehand: a probe that reads "not ok" as "gone" turns one 500
            // from a briefly locked store into "your undo history is gone", which
            // a user acts on. Anything that is not a 404 stays a retryable 502.
            if (res.status === 404) {
              fastify.log.info(
                { runId: run.id, workspaceId: run.workspace_id, direction, sessionId },
                'thread_run_revert_session_gone',
              );
              return reply.code(409).send({ error: 'run_session_gone' });
            }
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
        } finally {
          await claim.lease.release();
        }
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
