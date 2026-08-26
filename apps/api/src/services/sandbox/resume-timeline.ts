// resume-timeline.ts — where a resume actually spends its time.
//
// THE PROBLEM. A resumed project lists its code in about two seconds and then
// makes the user wait a long time for a preview. Every step along the way is
// already timed — `PipelineService.timedStep` logs an `op: 'preview.step'` line
// with a `durationMs` for hydrate, deps reconcile, DB provision, dev-server
// ready, seed, and each preview boot — but they arrive as half a dozen separate
// lines scattered through a busy log, with no total and nothing to sort by. So
// the honest answer to "which step is the slow one?" has been nobody's to give,
// and the temptation is to optimise whichever step is easiest to imagine being
// slow rather than the one that is.
//
// This turns those same measurements into ONE line that answers the question:
// every step, longest first, with its share of the total.
//
// DELIBERATELY MEASUREMENT-ONLY. Nothing here changes what a resume does. The
// decision to cut a step comes after there is a number to cut, not before —
// which is the whole reason this exists as its own step rather than being
// bundled into a speculative fix.
//
// Pure and dependency-free so the arithmetic is unit-testable without Docker.

/** One completed step. */
export interface TimelineEntry {
  step: string;
  durationMs: number;
  /** False when the step threw. A failed step's time still counts — it was still spent. */
  ok: boolean;
}

/** A step's line in the summary. */
export interface TimelineSlice {
  step: string;
  ms: number;
  /** Share of the summed step time, 0-100, rounded to one decimal. */
  pct: number;
  ok: boolean;
}

export interface TimelineSummary {
  /** Wall-clock across the whole resume, when the caller supplies it. */
  totalMs: number;
  /** Summed step durations. Less than `totalMs` by whatever was not instrumented. */
  measuredMs: number;
  /**
   * Time inside the resume that no step accounted for.
   *
   * Reported explicitly rather than left implicit: a large unaccounted share is
   * itself the finding — it means the slow part is somewhere we are not yet
   * measuring, and no amount of tuning the steps we DO measure will help.
   */
  unaccountedMs: number;
  /** Steps, longest first. */
  slices: TimelineSlice[];
  /** The single longest step, or null when nothing was recorded. */
  slowest: TimelineSlice | null;
}

/** Round to one decimal without floating-point noise in the output. */
function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Summarise a resume's steps.
 *
 * Sorted by duration DESCENDING and not by execution order on purpose: the
 * question this answers is "what do I cut?", and that is a question about size.
 * Ties keep their original order so the output is stable for the same input.
 */
export function summarizeTimeline(
  entries: readonly TimelineEntry[],
  totalMs?: number,
): TimelineSummary {
  const usable = entries.filter(
    (e) => typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) && e.durationMs >= 0,
  );
  const measuredMs = usable.reduce((sum, e) => sum + e.durationMs, 0);
  // Percentages are of MEASURED time, not wall-clock: a step's share of the work
  // we actually instrumented is a meaningful number, whereas its share of a
  // total that includes a large unmeasured gap silently understates everything.
  const slices: TimelineSlice[] = usable
    .map((e, i) => ({ e, i }))
    .sort((a, b) => b.e.durationMs - a.e.durationMs || a.i - b.i)
    .map(({ e }) => ({
      step: e.step,
      ms: e.durationMs,
      pct: measuredMs > 0 ? round1((e.durationMs / measuredMs) * 100) : 0,
      ok: e.ok,
    }));

  const total = typeof totalMs === 'number' && Number.isFinite(totalMs) && totalMs >= 0
    ? totalMs
    : measuredMs;

  return {
    totalMs: total,
    measuredMs,
    // Clamped at zero: steps can overlap (a lane boots while another finishes),
    // so the sum can legitimately exceed wall-clock, and a negative "unaccounted"
    // would read as a bug in the resume rather than in this arithmetic.
    unaccountedMs: Math.max(0, total - measuredMs),
    slices,
    slowest: slices[0] ?? null,
  };
}

/**
 * One human-readable line, for the log message body.
 *
 * The structured fields are the machine-readable truth; this is what makes the
 * line answer the question at a glance when someone is reading a log rather than
 * querying it.
 */
export function renderTimeline(summary: TimelineSummary): string {
  if (summary.slices.length === 0) return 'resume timeline: nothing measured';
  const parts = summary.slices.map(
    (s) => `${s.step} ${(s.ms / 1000).toFixed(1)}s (${s.pct}%)${s.ok ? '' : ' FAILED'}`,
  );
  const unaccounted =
    summary.unaccountedMs > 0 ? `, unaccounted ${(summary.unaccountedMs / 1000).toFixed(1)}s` : '';
  return `resume ${(summary.totalMs / 1000).toFixed(1)}s — ${parts.join(', ')}${unaccounted}`;
}
