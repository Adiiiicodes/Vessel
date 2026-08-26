// TASK 1.3 — resume FSM: valid transitions, guards, and that unmodelled
// (state, event) pairs are explicit no-op self-loops (never a throw).

import { describe, it, expect } from 'vitest';
import {
  resumeTransition,
  RESUME_STATES,
  RESUME_EVENTS,
  type ResumeState,
  type ResumeEvent,
} from './resume-fsm.js';

describe('resumeTransition — valid transitions', () => {
  it('stopped + resume_requested → resuming / begin_resume', () => {
    expect(resumeTransition('stopped', 'resume_requested')).toEqual({
      next: 'resuming',
      action: { kind: 'begin_resume' },
    });
  });

  it('failed + resume_requested → resuming / begin_resume', () => {
    expect(resumeTransition('failed', 'resume_requested')).toEqual({
      next: 'resuming',
      action: { kind: 'begin_resume' },
    });
  });

  it('absent + resume_requested → reject_not_resumable (409)', () => {
    expect(resumeTransition('absent', 'resume_requested').action).toEqual({ kind: 'reject_not_resumable' });
  });

  it('destroyed + resume_requested → reject_not_resumable (409)', () => {
    expect(resumeTransition('destroyed', 'resume_requested').action).toEqual({ kind: 'reject_not_resumable' });
  });

  it('resuming / provisioning + resume_requested → reject_in_progress (202)', () => {
    expect(resumeTransition('resuming', 'resume_requested').action).toEqual({ kind: 'reject_in_progress' });
    expect(resumeTransition('provisioning', 'resume_requested').action).toEqual({ kind: 'reject_in_progress' });
  });
});

describe('resumeTransition — running guards', () => {
  it('running WITH a preview port → probe_running (fast path)', () => {
    expect(resumeTransition('running', 'resume_requested', { hasPreviewPort: true })).toEqual({
      next: 'running',
      action: { kind: 'probe_running' },
    });
  });

  it('running WITHOUT a preview port → relaunch like stopped (begin_resume)', () => {
    expect(resumeTransition('running', 'resume_requested', { hasPreviewPort: false })).toEqual({
      next: 'resuming',
      action: { kind: 'begin_resume' },
    });
  });

  it('probe healthy → serve_already_running; probe unhealthy → mark_failed_then_retry', () => {
    expect(resumeTransition('running', 'running_probe_healthy').action).toEqual({ kind: 'serve_already_running' });
    expect(resumeTransition('running', 'running_probe_unhealthy')).toEqual({
      next: 'failed',
      action: { kind: 'mark_failed_then_retry' },
    });
  });
});

describe('resumeTransition — out-of-lock provision outcome', () => {
  it('resuming + provision_succeeded → running / flip_running', () => {
    expect(resumeTransition('resuming', 'provision_succeeded')).toEqual({
      next: 'running',
      action: { kind: 'flip_running' },
    });
  });

  it('resuming + provision_failed → failed / rollback_failed', () => {
    expect(resumeTransition('resuming', 'provision_failed')).toEqual({
      next: 'failed',
      action: { kind: 'rollback_failed' },
    });
  });
});

describe('resumeTransition — invalid / unmodelled pairs are no-op self-loops', () => {
  it('stopped + provision_succeeded (nonsensical) is an inert self-loop', () => {
    expect(resumeTransition('stopped', 'provision_succeeded')).toEqual({
      next: 'stopped',
      action: { kind: 'none' },
    });
  });

  it('running + provision_failed (no resume in flight) is an inert self-loop', () => {
    expect(resumeTransition('running', 'provision_failed')).toEqual({
      next: 'running',
      action: { kind: 'none' },
    });
  });

  it('NEVER throws for any (state, event) pair in the vocabulary', () => {
    for (const s of RESUME_STATES as ResumeState[]) {
      for (const e of RESUME_EVENTS as ResumeEvent[]) {
        const t = resumeTransition(s, e);
        expect(RESUME_STATES).toContain(t.next);
        expect(t.action).toHaveProperty('kind');
      }
    }
  });
});
