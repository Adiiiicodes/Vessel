// The phase sequencer: what makes "the pipeline has phases" a fact the code can
// be asked about rather than a story told in comments.
//
// `runGenerationInWarmContainer` always ran six phases in a fixed order. Nothing
// said so. There was no name for "the turn", no way to ask which phase a run died
// in, and the only timing anyone could recover afterwards was the whole run's
// wall clock — so a 43-minute generation that spent 38 of them in one gate looked
// exactly like one that spent them evenly. Worse, when a phase threw, the route's
// `finally` filed it as `failed_pipeline` whatever had happened: a user pressing
// Stop during the agent turn, a container dying under the gates and a hydrate
// that never found a workspace all produced the same terminal line.
//
// Two functions fix both. `runPhase` wraps a phase call: it times it, records it
// on the context IN THE ORDER IT RAN, and on a throw stamps the context with the
// failing phase and the termination reason that phase failure implies.
// `routePhaseFailureToFinalize` is the other half — the orchestrator's outermost
// frame, which turns that stamp into the terminal event and then rethrows,
// because a run that ends is a run that reports.

import type {
  RunContext,
  RunFailure,
  RunPhaseName,
  RunTerminationReason,
} from './run-context.js';
import { terminationReasonForPhaseFailure } from './run-context.js';

/**
 * Run one phase, on the record.
 *
 * The timing is appended whether the phase succeeded or threw — a phase that
 * failed after four minutes is the single most useful number in the run, and
 * recording only successes is how it gets lost. On a throw the context's
 * `failure` is stamped ONCE: the first phase to fail owns the reason, because
 * everything after it fails as a consequence, and a later stamp would overwrite
 * the cause with its own symptom.
 */
export async function runPhase<T>(
  ctx: RunContext,
  phase: RunPhaseName,
  run: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    const out = await run();
    ctx.timings.push({ phase, startedAt, ms: Date.now() - startedAt, ok: true });
    return out;
  } catch (err) {
    ctx.timings.push({ phase, startedAt, ms: Date.now() - startedAt, ok: false });
    ctx.failure ??= { phase, reason: terminationReasonForPhaseFailure(phase, err, ctx), err };
    ctx.logger.warn(
      {
        err,
        projectId: ctx.ids.projectId,
        generationId: ctx.ids.generationId,
        phase,
        reason: ctx.failure.reason,
        ms: Date.now() - startedAt,
      },
      'run_phase_failed',
    );
    throw err;
  }
}

/** What the orchestrator hands the terminal guarantee when a phase has died. */
export type FinalizeOnFailure = (failure: RunFailure) => Promise<void>;

/**
 * The orchestrator's outermost frame: run the phases, and if one of them throws,
 * ROUTE TO FINALIZE before the stack unwinds past every emit site in the body.
 *
 * This is the shape of the defect the terminal guarantee exists for. Web run-4
 * (eee44259) threw inside a gate; the four straight-line terminal emits all sit
 * after the engine promises settle, so the throw went past every one of them and
 * the run ended with no `generation_terminal` line of any class and 42% of its
 * spend still in an undrained recorder. The route's `finally` is the backstop and
 * it stays — but it is called from a place that knows only that something failed.
 * Here we know WHICH PHASE, and therefore whether the run was cancelled, timed
 * out, lost its container, or genuinely broke.
 *
 * The error is always rethrown. Reporting a run's death is not the same as
 * handling it, and swallowing it here would hand the route a resolved promise
 * for a generation that produced nothing.
 */
export async function routePhaseFailureToFinalize<T>(
  ctx: RunContext,
  body: () => Promise<T>,
  finalize: FinalizeOnFailure,
): Promise<T> {
  try {
    return await body();
  } catch (err) {
    const failure: RunFailure = ctx.failure ?? {
      // A throw from BETWEEN phases (the layout decision, the engine routing)
      // still has to be reported. It is attributed to the phase whose work it
      // was preparing, which is the honest answer: nothing else ran.
      phase: lastPhaseOrFirst(ctx),
      reason: terminationReasonForPhaseFailure(lastPhaseOrFirst(ctx), err, ctx),
      err,
    };
    ctx.failure = failure;
    try {
      await finalize(failure);
    } catch (finalizeErr) {
      // The guarantee failing must not replace the error the run actually died
      // of — that swap is how a real fault becomes an unexplained one.
      ctx.logger.warn(
        {
          err: finalizeErr,
          projectId: ctx.ids.projectId,
          generationId: ctx.ids.generationId,
          phase: failure.phase,
        },
        'run_phase_finalize_routing_failed',
      );
    }
    throw err;
  }
}

/** The phase a throw outside `runPhase` belongs to: the last one that ran, else `prepare`. */
function lastPhaseOrFirst(ctx: RunContext): RunPhaseName {
  return ctx.timings[ctx.timings.length - 1]?.phase ?? 'prepare';
}

/** The phases this run actually entered, in order. For logs and for the tests. */
export function phasesRun(ctx: RunContext): RunPhaseName[] {
  return ctx.timings.map((t) => t.phase);
}

/** The reason a finished run should report, given how it ended. */
export function terminationReasonFor(ctx: RunContext, ok: boolean): RunTerminationReason {
  if (ctx.failure) return ctx.failure.reason;
  return ok ? 'completed' : 'failed';
}
