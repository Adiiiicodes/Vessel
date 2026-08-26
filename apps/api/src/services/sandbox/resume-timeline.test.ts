// Where a resume spends its time.
//
// The user-visible symptom is that a resumed project lists its code in ~2s and
// then makes the user wait a long time for a preview. Every step is already
// timed, but as scattered log lines with no total and nothing to sort by — so
// "which step is the slow one?" has never had an answer, and the temptation is
// to optimise whichever step is easiest to imagine being slow. These tests pin
// the arithmetic that turns those measurements into that answer.

import { describe, it, expect } from 'vitest';
import { summarizeTimeline, renderTimeline, type TimelineEntry } from './resume-timeline.js';

const e = (step: string, durationMs: number, ok = true): TimelineEntry => ({ step, durationMs, ok });

describe('summarizeTimeline', () => {
  it('sorts by duration, not execution order', () => {
    // The question is "what do I cut?", which is a question about size.
    const s = summarizeTimeline([e('hydrate_volume', 1_000), e('deps_reconcile', 40_000), e('app_seed', 500)]);
    expect(s.slices.map((x) => x.step)).toEqual(['deps_reconcile', 'hydrate_volume', 'app_seed']);
    expect(s.slowest?.step).toBe('deps_reconcile');
  });

  it('reports each step as a share of measured time', () => {
    const s = summarizeTimeline([e('a', 75_000), e('b', 25_000)]);
    expect(s.measuredMs).toBe(100_000);
    expect(s.slices[0]?.pct).toBe(75);
    expect(s.slices[1]?.pct).toBe(25);
  });

  it('names the time no step accounted for', () => {
    // A large unaccounted share IS the finding: the slow part is somewhere we
    // are not measuring, and tuning the measured steps will not help.
    const s = summarizeTimeline([e('hydrate_volume', 3_000)], 60_000);
    expect(s.unaccountedMs).toBe(57_000);
  });

  it('never reports negative unaccounted time when steps overlap', () => {
    // Lanes boot concurrently, so summed step time can legitimately exceed
    // wall-clock. A negative number here would read as a bug in the resume.
    const s = summarizeTimeline([e('boot_preview', 30_000), e('boot_mobile_preview', 30_000)], 35_000);
    expect(s.unaccountedMs).toBe(0);
  });

  it('falls back to measured time when no wall-clock is given', () => {
    const s = summarizeTimeline([e('a', 10_000), e('b', 5_000)]);
    expect(s.totalMs).toBe(15_000);
    expect(s.unaccountedMs).toBe(0);
  });

  it('keeps a failed step in the accounting', () => {
    // A step that threw still consumed the user's time. Dropping it would make
    // the summary understate exactly the runs worth investigating.
    const s = summarizeTimeline([e('boot_preview', 180_000, false), e('hydrate_volume', 2_000)]);
    expect(s.measuredMs).toBe(182_000);
    expect(s.slices[0]).toMatchObject({ step: 'boot_preview', ok: false });
  });

  it('survives an empty timeline', () => {
    const s = summarizeTimeline([]);
    expect(s.slices).toEqual([]);
    expect(s.slowest).toBeNull();
    expect(s.measuredMs).toBe(0);
  });

  it('discards nonsense durations rather than poisoning the total', () => {
    // One NaN would make measuredMs NaN, and every pct NaN with it — turning the
    // whole summary into a line that says nothing.
    const s = summarizeTimeline([
      e('good', 1_000),
      e('nan', Number.NaN),
      e('negative', -5),
      e('infinite', Number.POSITIVE_INFINITY),
    ]);
    expect(s.measuredMs).toBe(1_000);
    expect(s.slices.map((x) => x.step)).toEqual(['good']);
  });

  it('is stable for equal durations', () => {
    const s = summarizeTimeline([e('first', 100), e('second', 100), e('third', 100)]);
    expect(s.slices.map((x) => x.step)).toEqual(['first', 'second', 'third']);
  });
});

describe('renderTimeline', () => {
  it('leads with the slowest step', () => {
    const line = renderTimeline(summarizeTimeline([e('hydrate_volume', 2_000), e('deps_reconcile', 48_000)]));
    expect(line).toMatch(/deps_reconcile 48\.0s/);
    expect(line.indexOf('deps_reconcile')).toBeLessThan(line.indexOf('hydrate_volume'));
  });

  it('marks a failed step', () => {
    const line = renderTimeline(summarizeTimeline([e('boot_preview', 180_000, false)]));
    expect(line).toContain('FAILED');
  });

  it('shows unaccounted time when there is any', () => {
    const line = renderTimeline(summarizeTimeline([e('a', 1_000)], 30_000));
    expect(line).toContain('unaccounted 29.0s');
  });

  it('says so plainly when nothing was measured', () => {
    expect(renderTimeline(summarizeTimeline([]))).toBe('resume timeline: nothing measured');
  });
});
