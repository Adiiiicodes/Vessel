// audit-session.ts — should the post-build FUNCTIONALITY AUDIT turn continue the
// build's opencode session, or open a fresh one?
//
// WHY THIS EXISTS. The audit turn used to always open a COLD session. Measured
// against real opencode session DBs that costs twice:
//   • cache: a cold session's prompt-cache hit rate ran ~54% vs ~89% for a warm
//     continuation, and uncached input tokens were ~3.8x higher, and
//   • an @explore subagent: a session with no memory of the build re-reads the
//     whole workspace before it can audit anything (~$0.06 of pure re-discovery).
// Continuing the build session removes both — the model already knows every file
// it just wrote, and the audit prompt lands on a hot cache prefix.
//
// THE ONE RISK is context. The build session's history is already most of a
// 131k-token window; appending an audit turn to a nearly-full session makes
// opencode auto-compact (compaction.auto) mid-audit, which costs a summarisation
// round-trip AND throws away exactly the file knowledge we wanted to reuse. So
// reuse is GATED on headroom.
//
// The rule itself now lives in session-reuse.ts, because the REFINEMENT seam
// needs the identical judgement across process restarts (and that seam is the
// expensive one — a user refines a project many times). This file stays as the
// audit seam's named entry point so its call sites and tests read clearly.
//
// Fail-safe by construction: anything we can't measure (no session id, no metered
// step) returns undefined ⇒ fresh session ⇒ today's behaviour.

import {
  SESSION_REUSE_CONTEXT_RATIO,
  SESSION_REUSE_MAX_TOKENS,
  contextTokensFromCalls,
  sameInvocationResumeSessionId,
  type AstraTurnContext,
} from './session-reuse.js';

export type { AstraTurnContext };
export { contextTokensFromCalls };

/** @deprecated Use `SESSION_REUSE_CONTEXT_RATIO` — one rule for both seams. */
export const AUDIT_SESSION_REUSE_CONTEXT_RATIO = SESSION_REUSE_CONTEXT_RATIO;

/** @deprecated Use `SESSION_REUSE_MAX_TOKENS` — one rule for both seams. */
export const AUDIT_SESSION_REUSE_MAX_TOKENS = SESSION_REUSE_MAX_TOKENS;

/**
 * The session id the audit turn should CONTINUE, or undefined to open a fresh
 * one. Undefined whenever we can't prove there is headroom. No liveness probe:
 * the build session was created by this same process moments ago.
 */
export function auditResumeSessionId(build: AstraTurnContext | undefined): string | undefined {
  return sameInvocationResumeSessionId(build);
}
