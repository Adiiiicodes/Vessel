// thread-turn.types.ts — what a thread turn takes, reaches for and returns.
//
// The types of `thread-turn.ts`, in a leaf module so the pieces of the turn
// (`thread-session.ts`, `thread-post-turn.ts`, `thread-turn-result.ts`) can
// share them without importing the driver. `thread-turn.ts` re-exports them.

import type { runAstraOverHttp } from '../controller/index.js';
import type { AstraPlatform } from '../controller/types.js';
import type { AppConfig } from '../../config/index.js';
import type { FastifyBaseLogger } from 'fastify';
import type { LlmCallRow } from '../usage/llm-usage.repository.js';
import type { ThreadsRepository } from '../workspace/thread.repository.js';
import type {
  RunsRepository,
  RunStatus,
  RunTerminationReason,
} from '../workspace/run.repository.js';
import type { PostTurnReport, TurnIntent } from './thread-policy.js';
import type { PostTurnChecksResult } from './post-turn-checks.js';
import type { PreviewAfterTurnResult } from './preview.js';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import type { AttachmentPort, VisionPrepassStatus } from './thread-attachments.js';
import type { WorkspaceTurnLease } from './workspace-turn-lease.js';

/** What the writer needs to be. Structural, so a test passes an array push. */
export interface TurnFrameWriter {
  write(event: string, data: unknown): void;
}

/**
 * Everything a thread turn reaches for.
 *
 * Written out rather than `Pick<SandboxPipelineService, …>` — the convention
 * the generation phases use — because a thread turn is not a phase of the
 * pipeline and most of what it needs (the threads and runs repositories, the
 * frame writer) the pipeline has never heard of. The parts that ARE the
 * pipeline's are declared as the narrowest structural shape that works, so a
 * test can supply four functions instead of a container service.
 */
export interface ThreadTurnDeps {
  // `openrouter` + `github` are the vision pre-pass's (T107): the key and model
  // it calls with, and the `HTTP-Referer` OpenRouter attributes the call to. A
  // turn with no attachments never reads either.
  config: Pick<AppConfig, 'agent' | 'openrouter' | 'github'>;
  log: FastifyBaseLogger;
  threads: Pick<
    ThreadsRepository,
    | 'getAgentSessionFor'
    | 'setAgentSession'
    | 'getAgentSessionMeta'
    | 'setAgentSessionMeta'
    | 'insertMessage'
    | 'listRecentMessages'
  >;
  runs: Pick<RunsRepository, 'markRunning' | 'finish'>;
  /** Absent ⇒ per-call usage simply is not recorded, as elsewhere. */
  llmUsage?: { insertCallEvents(rows: LlmCallRow[]): Promise<number> } | undefined;
  container: {
    getProjectContainerRow(
      workspaceId: string,
    ): Promise<{ container_id: string; status: string } | null>;
    getContainerEndpoints(
      containerId: string,
    ): Promise<{ host: string; ports: { agent: number } } | null>;
  };
  /** Idempotent: a no-op returning `alreadyRunning` when the container is up. */
  resume: { resume(workspaceId: string): Promise<unknown> };
  waitForEngineServices(host: string, ports: { agent: number }): Promise<void>;
  cancelRegistry: {
    register(runId: string, workspaceId: string, controller: AbortController): void;
    release(runId: string): void;
  };
  /**
   * Staging + description for a turn's images (T107).
   *
   * Absent ⇒ a turn that names attachments logs that it could not stage them
   * and runs WITHOUT telling the agent they exist. Optional rather than
   * required because every pre-T107 construction of these deps — six test
   * harnesses and the `POST /workspaces/:id/prompt` path — has no attachment
   * service to give, and a turn with no images must not need one.
   */
  attachments?: AttachmentPort | undefined;
  /**
   * A design brief left by `POST /workspaces/:id/import/figma`, claimed by the
   * NEXT turn of the workspace (T107).
   *
   * `take` rather than `get`: the brief is consumed exactly once. Re-injecting
   * an import's brief into every later turn would spend its tokens forever and,
   * worse, would keep telling a model that has already built the design to
   * build it. Absent ⇒ imports simply do not reach the prompt.
   */
  designBrief?: { take(workspaceId: string): Promise<string | null> } | undefined;
  /**
   * Run a shell command in a workspace container and return its output.
   *
   * What the cold-session workspace primer (`thread-primer.ts`) is gathered
   * with. It must be the SCRUBBED exec seam — the command runs in a directory
   * the tenant controls. Absent ⇒ no primer, and the turn is exactly what it
   * was before there was one; optional for the reason `attachments` is.
   */
  exec?: ((containerId: string, shellCommand: string) => Promise<string>) | undefined;
  /**
   * What follows a turn that CHANGED FILES: the preview ladder and the
   * model-free checks (`preview.ts` → `ensurePreviewAfterTurn`,
   * `post-turn-checks.ts`). Three functions rather than the services behind
   * them, so a test scripts an outcome instead of a container.
   *
   * Absent ⇒ no post-turn phase, and the turn is exactly what it was before
   * there was one. Every function may reject or hang: the phase is bounded and
   * its failure is reported, never the run's.
   */
  postTurn?: PostTurnPort | undefined;
  /** The driver. A seam so the tests can script an agent instead of running one. */
  drive?: typeof runAstraOverHttp;
  /**
   * Is this session still live in the running opencode process?
   *
   * A seam for the same reason `deps.probePreviewPortHealthy` is one in the
   * boot phase: the default reaches a container over HTTP, and a unit test that
   * has to stand one up to answer "would this turn reuse its session" is a test
   * nobody writes. The DEFAULT is the real probe, so production behaviour is
   * unchanged by the seam existing.
   */
  probeSession?: (baseUrl: string, sessionId: string) => Promise<boolean>;
  /**
   * Does the agent process in this container DECLARE `agent`?
   *
   * `true`/`false` is the harness's own answer; `null` is "could not be read",
   * which is not a refusal. A seam for the reason `probeSession` is one; the
   * default is {@link agentDeclared}.
   */
  probeAgent?: (baseUrl: string, workspaceId: string, agent: string) => Promise<boolean | null>;
}

export interface PostTurnPort {
  /** The declared pages BEFORE the agent runs (`capturePagesBeforeTurn`). */
  capturePages(spec: { workspaceId: string; containerId: string }): Promise<string[] | null>;
  /** Rungs 0–3 of the preview ladder; no model turn. */
  ensurePreview(spec: {
    workspaceId: string;
    containerId: string;
    signal: AbortSignal;
    budgetMs: number;
  }): Promise<PreviewAfterTurnResult>;
  runChecks(spec: {
    workspaceId: string;
    containerId: string;
    pagesBefore: readonly string[] | null;
    abortSignal: AbortSignal;
    budgetMs: number;
  }): Promise<PostTurnChecksResult>;
  /** Test seams. Absent ⇒ `THREAD_POST_TURN_BUDGET_MS` / `THREAD_POST_TURN_REPAIR`. */
  budgetMs?: number | undefined;
  repair?: boolean | undefined;
}

export interface ThreadTurnInput {
  workspaceId: string;
  threadId: string;
  runId: string;
  userId: string;
  prompt: string;
  intent: TurnIntent;
  platform: AstraPlatform;
  writer: TurnFrameWriter;
  /**
   * Run this turn with NOBODY WATCHING: the automatic responder answers the
   * agent's permission asks and declines its questions, exactly as every run did
   * before T098.
   *
   * Absent/false is the IDE case and the reason the flag is phrased this way
   * round. A thread turn exists because a person typed into a panel, so asking
   * them is the default and opting out is the thing that has to be stated — by a
   * scheduled job, a batch replay, or anything else driving a thread with no
   * screen attached. Stating it wrongly costs a stalled turn that a fuse ends;
   * defaulting it wrongly would cost every automated caller a ten-minute wait.
   */
  headless?: boolean | undefined;
  /**
   * The images this turn was given, already resolved and ownership-checked by
   * the route (T107). RECORDS rather than ids, because resolving an id is an
   * access decision and the driver is not where access decisions are made.
   */
  attachments?: AttachmentRecord[] | undefined;
  /**
   * The workspace's turn slot, already taken by the route (it has to be: the
   * refusal is a 409, and a 409 cannot be sent after a 202).
   *
   * From here the turn OWNS it: it is released on every way out of
   * `runThreadTurn`, before the terminal frames, so a client that answers
   * `done` with its next turn is not refused by the turn it just watched end.
   * If its signal fires, another run holds the workspace and this turn stops.
   * The one exception to "before the terminal frames": post-turn work that
   * outlived its budget keeps the slot until it stops (`POST_TURN_ABANDONED_HOLD_MS`).
   * Absent ⇒ the caller serialises turns some other way, or is a test.
   */
  lease?: WorkspaceTurnLease | undefined;
  /**
   * What the caller's wallet can pay for, in provider dollars (`turn-budget.ts`).
   * The turn's spend cap is the lower of this and the configured cap. Absent ⇒
   * the balance is unknown or is not what limits this caller, and the
   * configured cap stands.
   */
  walletCeilingUsd?: number | undefined;
  /**
   * Called once, as soon as the run row holds its final status and cost, when
   * that happens BEFORE `runThreadTurn` returns — i.e. ahead of the post-turn
   * phase. The route charges the run here, so the up-to-three-minute tail is
   * not a window in which a deploy turns a finished turn into a free one. The
   * caller still charges when the turn returns; the charge is keyed by run id.
   */
  onRunClosed?: (() => Promise<unknown>) | undefined;
}

export interface ThreadTurnOutcome {
  status: RunStatus;
  terminationReason: RunTerminationReason;
  costUsd: number;
  sessionId: string | null;
  /** Did this turn CONTINUE the thread's session rather than open a new one? */
  resumedSession: boolean;
  /**
   * How the image pre-pass went, or `'none'` when nothing was attached (T107).
   *
   * Reported rather than inferred. "The agent did not mention the image" and
   * "there was no key to describe the image with" look identical from the
   * outside, and only one of them is a deployment problem.
   */
  visionPrepass: VisionPrepassStatus;
  /**
   * How many earlier messages this turn re-told a COLD session, or 0.
   *
   * Non-zero means the agent had forgotten a conversation the thread still
   * holds and was briefed on it — see `renderThreadRecap`.
   */
  recapMessages: number;
  /**
   * How many characters of workspace index this turn handed a COLD session, or
   * 0 — warm, no exec port, or nothing gathered. See `thread-primer.ts`.
   */
  primerChars: number;
  /** What the post-turn phase found, or null when it did not run. Also `runs.summary.postTurn`. */
  postTurn: PostTurnReport | null;
}
