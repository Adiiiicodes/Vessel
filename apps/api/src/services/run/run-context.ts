// What a generation run KNOWS about itself, in one object.
//
// Before T100 there was no such object. A run's identity was a `spec` destructured
// at the top of a 2,100-line method and then carried forward as forty-odd
// closure locals — `projectId`, `bridgeIp`, `outputDirFor`, `motionLevelFor`,
// `stagedTemplate`, `appCredentials` — each visible to every line below where it
// happened to be declared and to nothing above it. That is why the phases could
// not be separated: not because the work is entangled, but because the FACTS
// about the run were only ever reachable from inside one function body.
//
// `RunContext` is those facts, named and passed. Phases read it, and the few
// things a run genuinely LEARNS as it goes (which container it claimed, which
// ports it got, what stack the workspace turned out to be) are mutable fields on
// it rather than variables in somebody's scope. Nothing else is shared: a phase
// takes its own input type and returns its own output type, and the only object
// it may write through is this one.

import type { FastifyBaseLogger } from 'fastify';

import type { AstraPlatform } from '../controller/index.js';
import type { StackDetection } from '../sandbox/stack-detector.js';
import type { Lane, MotionLevel } from '../sandbox/pipeline.service.js';

/** The three ids every log line, ledger row and event on this run is keyed by. */
export interface RunIds {
  readonly generationId: string;
  readonly projectId: string;
  readonly userId: string;
}

/**
 * The workspace this run writes into.
 *
 * `containerId` is null until the prepare phase claims one, which is exactly the
 * distinction the old code lost: `prep.containerId` was a string from the moment
 * the local existed, so "we have not claimed a container yet" and "the claim
 * failed" were the same value in every line that read it.
 */
export interface RunWorkspace {
  containerId: string | null;
  /** Where the ENGINE writes — `/app`, or `/app/website` / `/app/mobile-app` on a dual. */
  outputDir: string;
  /** Set once the layout is decided: dual runs write named subfolders. */
  dual: boolean;
  /** The per-lane output dir resolver the layout decision produced. */
  outputDirFor: ((lane: Lane) => string) | null;
}

/** Ports this run holds. Null until allocated. */
export interface RunPorts {
  preview: number | null;
  mobilePreview: number | null;
  backend: number | null;
}

/** What the user asked for, as opposed to what the workspace turned out to be. */
export interface RunIntent {
  readonly platform: AstraPlatform | null;
  readonly lanes: readonly Lane[];
  motionLevel: MotionLevel;
  readonly interactive3d: boolean;
  readonly scrollFilmRequested: boolean;
}

/**
 * What the workspace turned out to BE — filled in by the detector, not by the
 * request. Null means nobody has looked yet, which is not the same as `unknown`
 * (nobody could tell), and the gates act on that difference.
 */
export interface RunStack {
  detection: StackDetection | null;
}

/**
 * Stop, as a value a phase can read.
 *
 * The pipeline has three separate cancel signals — the caller's `AbortSignal`,
 * the Redis `engine:cancel:<projectId>` flag the in-container agent polls, and
 * the cancel registry's controller — and a phase should not have to know which
 * of them is live. It asks one question.
 */
export interface RunCancelToken {
  readonly isCancelled: () => boolean;
  readonly signal: AbortSignal | null;
}

/** The ordered phases of one generation. The order IS the contract. */
export const RUN_PHASES = ['prepare', 'stage', 'turn', 'gates', 'boot', 'finalize'] as const;

export type RunPhaseName = (typeof RUN_PHASES)[number];

/** One phase's measured run. Recorded whether it succeeded or threw. */
export interface RunPhaseTiming {
  readonly phase: RunPhaseName;
  readonly startedAt: number;
  readonly ms: number;
  readonly ok: boolean;
}

/**
 * The terminal reasons `ensureGenerationTerminal` accepts. Repeated here rather
 * than imported so this module stays free of the pipeline's runtime graph — it
 * is a type this file must AGREE with, and the delegator that passes one across
 * is where the compiler checks that.
 */
export type RunTerminationReason =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'container_lost';

/** Which phase failed, and what that means for the terminal event. */
export interface RunFailure {
  readonly phase: RunPhaseName;
  readonly reason: RunTerminationReason;
  readonly err: unknown;
}

export interface RunContext {
  readonly ids: RunIds;
  readonly workspace: RunWorkspace;
  readonly ports: RunPorts;
  readonly intent: RunIntent;
  readonly stack: RunStack;
  readonly cancel: RunCancelToken;
  readonly logger: FastifyBaseLogger;
  /** Wall clock the terminal event measures from. */
  readonly startedAt: number;
  /** Appended by `runPhase`, in the order the phases actually ran. */
  readonly timings: RunPhaseTiming[];
  /** Set by `runPhase` when a phase throws. Null on a clean run. */
  failure: RunFailure | null;
}

export interface CreateRunContextInput {
  readonly ids: RunIds;
  readonly logger: FastifyBaseLogger;
  readonly platform?: AstraPlatform | null;
  readonly lanes?: readonly Lane[];
  readonly motionLevel?: MotionLevel;
  readonly interactive3d?: boolean;
  readonly scrollFilmRequested?: boolean;
  readonly outputDir?: string;
  readonly abortSignal?: AbortSignal | null;
  /** Extra cancel sources — the registry's controller, a Redis flag poll. */
  readonly isCancelled?: () => boolean;
  readonly startedAt?: number;
}

/**
 * Build a context for one run.
 *
 * Deliberately total: every field has a defined value, because the alternative
 * is a phase that has to ask whether a field exists before it can ask what it
 * says. `containerId` and the ports are the fields that legitimately start as
 * null, and they are typed that way.
 */
export function createRunContext(input: CreateRunContextInput): RunContext {
  const signal = input.abortSignal ?? null;
  const extra = input.isCancelled;
  return {
    ids: input.ids,
    workspace: {
      containerId: null,
      outputDir: input.outputDir ?? '/app',
      dual: false,
      outputDirFor: null,
    },
    ports: { preview: null, mobilePreview: null, backend: null },
    intent: {
      platform: input.platform ?? null,
      lanes: input.lanes ?? [],
      motionLevel: input.motionLevel ?? 'standard',
      interactive3d: input.interactive3d ?? true,
      scrollFilmRequested: input.scrollFilmRequested ?? false,
    },
    stack: { detection: null },
    cancel: {
      isCancelled: (): boolean => Boolean(signal?.aborted) || Boolean(extra?.()),
      signal,
    },
    logger: input.logger,
    startedAt: input.startedAt ?? Date.now(),
    timings: [],
    failure: null,
  };
}

/**
 * Why a run that died IN THIS PHASE ended the way it did.
 *
 * The route's `finally` records `failed_pipeline` for everything, which is true
 * and useless: it cannot distinguish a user pressing Stop during the agent turn
 * from a container dying under the gates from a hydrate that never found a
 * workspace. The phase knows, and so does the error.
 *
 * Cancellation outranks the phase — a Stop during `gates` is a cancel, not a
 * gate failure — because that is the one classification that decides whether the
 * run is BILLED. Everything else that is not a recognised timeout or a lost
 * container is `failed`, deliberately: inventing a friendlier reason for an
 * unknown error is how a real fault gets filed as a normal outcome.
 */
export function terminationReasonForPhaseFailure(
  phase: RunPhaseName,
  err: unknown,
  ctx?: Pick<RunContext, 'cancel'>,
): RunTerminationReason {
  if (ctx?.cancel.isCancelled()) return 'cancelled';
  const name = err instanceof Error ? err.name : '';
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (name === 'AbortError' || /\baborted\b/i.test(message)) return 'cancelled';
  if (/\btimed?[ _-]?out\b/i.test(message) || name === 'TimeoutError') return 'timed_out';
  // A container that vanished is not a build failure and must not be billed as
  // one — `warmRunOutcome` makes the same distinction on the success path.
  if (/container (?:is )?(?:gone|lost|not running|no longer)/i.test(message)) {
    return 'container_lost';
  }
  // `phase` is deliberately unused past this point: every remaining failure is a
  // failure whichever phase it happened in, and a per-phase reason would be a
  // label rather than a fact. It stays in the signature because the CALLER's
  // log line needs it and because a future reason (a boot that could not find a
  // dev server, say) is a per-phase distinction.
  void phase;
  return 'failed';
}
