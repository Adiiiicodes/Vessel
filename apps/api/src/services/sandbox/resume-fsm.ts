// Pure resume finite-state machine for V2's in-container model (TASK 1.3).
//
// This is the single source of truth for "given the project_containers row's
// current status and a resume-lifecycle event, what state do we move to and what
// side effect must ResumeService run". It is PURE: no db/redis/docker imports, no
// timers, no clock. ResumeService is the only I/O driver — it maps a row's status
// to a ResumeState, asks transition() for the action, runs it, and (for the
// out-of-lock phase) feeds the resulting event back in.
//
// States are V2's project_containers.status enum, plus the synthetic `absent`
// (no row at all). They are intentionally the Postgres vocabulary (not the demo's
// ContainerState) because ResumeService transitions that column directly.

export type ResumeState =
  | 'absent' // no project_containers row
  | 'stopped'
  | 'failed'
  | 'resuming'
  | 'provisioning'
  | 'running'
  | 'destroyed';

export type ResumeEvent =
  | 'resume_requested'
  | 'running_probe_healthy' // short /health probe on a running row passed
  | 'running_probe_unhealthy' // ...did not pass → relaunch
  | 'provision_succeeded' // out-of-lock provision + restore finished
  | 'provision_failed'; // out-of-lock work threw → roll back

export interface ResumeContext {
  /** A `running` row only fast-paths if it also has a usable preview port. */
  hasPreviewPort?: boolean;
}

export type ResumeAction =
  | { kind: 'reject_not_resumable' } // 409 CONTAINER_NOT_RESUMABLE
  | { kind: 'reject_in_progress' } // 202 RESUME_IN_PROGRESS
  | { kind: 'begin_resume' } // set status=resuming, run out-of-lock work
  | { kind: 'probe_running' } // commit, then short /health probe the running row
  | { kind: 'serve_already_running' } // probe ok → return alreadyRunning=true
  | { kind: 'mark_failed_then_retry' } // probe bad → mark failed + re-acquire lock
  | { kind: 'flip_running' } // provision ok → status=running
  | { kind: 'rollback_failed' } // provision err → status=failed
  | { kind: 'none' };

export interface ResumeTransition {
  next: ResumeState;
  action: ResumeAction;
}

/** Runtime list of every state (TS unions aren't enumerable at runtime). */
export const RESUME_STATES: readonly ResumeState[] = [
  'absent',
  'stopped',
  'failed',
  'resuming',
  'provisioning',
  'running',
  'destroyed',
];

export const RESUME_EVENTS: readonly ResumeEvent[] = [
  'resume_requested',
  'running_probe_healthy',
  'running_probe_unhealthy',
  'provision_succeeded',
  'provision_failed',
];

// Compile-time exhaustiveness: adding a state/event member breaks these until the
// arrays above are updated (the arrays drive the exhaustive unit test).
const _STATE_EXHAUSTIVE: Record<ResumeState, true> = {
  absent: true,
  stopped: true,
  failed: true,
  resuming: true,
  provisioning: true,
  running: true,
  destroyed: true,
};
const _EVENT_EXHAUSTIVE: Record<ResumeEvent, true> = {
  resume_requested: true,
  running_probe_healthy: true,
  running_probe_unhealthy: true,
  provision_succeeded: true,
  provision_failed: true,
};
void _STATE_EXHAUSTIVE;
void _EVENT_EXHAUSTIVE;

type Handler = (ctx: ResumeContext) => ResumeTransition;

const TABLE: Partial<Record<ResumeState, Partial<Record<ResumeEvent, Handler>>>> = {
  absent: {
    resume_requested: () => ({ next: 'absent', action: { kind: 'reject_not_resumable' } }),
  },
  destroyed: {
    resume_requested: () => ({ next: 'destroyed', action: { kind: 'reject_not_resumable' } }),
  },
  resuming: {
    resume_requested: () => ({ next: 'resuming', action: { kind: 'reject_in_progress' } }),
    provision_succeeded: () => ({ next: 'running', action: { kind: 'flip_running' } }),
    provision_failed: () => ({ next: 'failed', action: { kind: 'rollback_failed' } }),
  },
  provisioning: {
    // An in-flight generation owns this row — resuming would orphan it. Poll.
    resume_requested: () => ({ next: 'provisioning', action: { kind: 'reject_in_progress' } }),
  },
  running: {
    // A running row with a preview port is the fast path: commit, then short-probe
    // /health. Without a port it can't serve, so relaunch like a stopped row.
    resume_requested: (ctx) =>
      ctx.hasPreviewPort
        ? { next: 'running', action: { kind: 'probe_running' } }
        : { next: 'resuming', action: { kind: 'begin_resume' } },
    running_probe_healthy: () => ({ next: 'running', action: { kind: 'serve_already_running' } }),
    running_probe_unhealthy: () => ({ next: 'failed', action: { kind: 'mark_failed_then_retry' } }),
  },
  stopped: {
    resume_requested: () => ({ next: 'resuming', action: { kind: 'begin_resume' } }),
  },
  failed: {
    resume_requested: () => ({ next: 'resuming', action: { kind: 'begin_resume' } }),
  },
};

/**
 * Compute the next state + side effect for `(state, event)`. An unmodelled pair
 * is an explicit no-op self-loop — never a throw, never silent fall-through.
 */
export function resumeTransition(
  state: ResumeState,
  event: ResumeEvent,
  ctx: ResumeContext = {},
): ResumeTransition {
  const handler = TABLE[state]?.[event];
  if (!handler) return { next: state, action: { kind: 'none' } };
  return handler(ctx);
}
