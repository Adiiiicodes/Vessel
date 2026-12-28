// session-reuse.ts — when should a turn CONTINUE an existing opencode session
// instead of opening a cold one?
//
// There are two seams where this question comes up, and they used to be answered
// differently for no good reason:
//
//   1. build → functionality audit, inside ONE pipeline invocation. The session
//      is trivially live (same process, seconds old) and the only question is
//      headroom. audit-session.ts has gated this correctly for a while.
//   2. build → REFINEMENT, minutes or days later, across process restarts and
//      possibly a container recycle. This one always opened a cold session, so
//      every refine re-discovered the whole workspace from scratch: measured on
//      the audit seam, a cold session ran ~54% prompt-cache hit rate vs ~89%
//      warm, ~3.8x the uncached input tokens, plus an @explore subagent re-reading
//      the tree before it could do anything.
//
// Seam 2 is the expensive one, because a user refines many times per project.
// This module answers both with the same rule, and the rule is deliberately
// FAIL-COLD: every input we cannot verify resolves to "open a fresh session",
// which is exactly the behaviour that shipped before.
//
// Two independent conditions must hold to reuse:
//
//   LIVENESS — the session must still exist in the running opencode process.
//     A persisted session id is not a live one: a warm container boots opencode
//     against an EMPTY /app, and hydrate then drops the project's real session DB
//     underneath a process that never re-reads it. Prompting a dead id 404s and
//     the turn silently does no work. We never infer liveness from container
//     bookkeeping — the caller PROBES `GET /session/:id` (OpencodeClient
//     .sessionExists) and passes the answer in. `containerId` is used only as a
//     free negative: a different container than the one that created the session
//     is definitely cold, so we can skip the probe entirely.
//
//   HEADROOM — the session's context must be under-full. Appending a turn to a
//     nearly-full session makes opencode auto-compact mid-turn, which costs a
//     summarisation round-trip AND throws away the file knowledge that made
//     reuse worth doing. Unknown occupancy counts as "no headroom".
//
// When reuse is refused the caller is expected to hand the fresh session a
// workspace primer instead (see project-context.ts) so it still does not have to
// re-read the tree.

import { MODEL_CONTEXT_TOKENS } from '../controller/opencode-config.js';

/**
 * Reuse a session only while its last-known prompt fits in this fraction of the
 * model context window. 55% leaves room for the next turn's prompt, that turn's
 * own tool output, and the compaction reserve opencode keeps — so a reused
 * session should finish WITHOUT triggering auto-compaction.
 */
export const SESSION_REUSE_CONTEXT_RATIO = 0.55;

/** Absolute prompt-token ceiling for reusing a session. */
export const SESSION_REUSE_MAX_TOKENS = Math.floor(MODEL_CONTEXT_TOKENS * SESSION_REUSE_CONTEXT_RATIO);

/** What a finished Astra turn tells us about the session it ran in. */
export interface AstraTurnContext {
  /** The opencode session the turn ran in (created or resumed). */
  sessionId: string | null;
  /**
   * Prompt tokens carried by the turn's LAST metered step
   * (input + cache.read + cache.write) — i.e. how full the context was when the
   * turn ended. NOT the turn's token SUM, which would over-count enormously
   * (every step re-sends the conversation).
   */
  contextTokens: number;
}

/**
 * Durable per-platform session metadata (`projects.astra_session_meta`,
 * migration 056). Every field is optional because a row written before 056, or
 * by an older build, legitimately has nothing to say.
 */
export interface AstraSessionMeta {
  /** Context occupancy when the session was last driven. */
  contextTokens?: number | undefined;
  /** Container the session was created in — a changed id means definitely cold. */
  containerId?: string | undefined;
  /** ISO-8601 timestamp of the last write. Diagnostics only. */
  updatedAt?: string | undefined;
}

/** Why a reuse decision went the way it did — logged, and surfaced in tests. */
export type SessionReuseReason =
  | 'reuse'
  | 'no_session'
  | 'unknown_context'
  | 'context_full'
  | 'container_changed'
  | 'not_live';

export interface SessionReuseDecision {
  /** The session id to continue, or null to open a fresh one. */
  resumeSessionId: string | null;
  reason: SessionReuseReason;
}

/**
 * Everything the refinement seam knows before it decides. `probeLive` is only
 * called when the cheap checks have already passed, so a cold project never pays
 * for an HTTP round-trip.
 */
export interface RefineReuseInput {
  /** Persisted session id for this platform, if any. */
  sessionId: string | null;
  /** Persisted metadata for this platform, if any. */
  meta: AstraSessionMeta | null;
  /** The container this refinement will actually be driven against. */
  containerId: string;
  /** Probes `GET /session/:id` against the live opencode process. */
  probeLive: (sessionId: string) => Promise<boolean>;
}

/**
 * Decide whether a refinement turn should continue the project's existing
 * opencode session.
 *
 * Ordering is deliberate — every check that can refuse for free runs before the
 * one that costs a network call.
 */
export async function decideRefineSessionReuse(input: RefineReuseInput): Promise<SessionReuseDecision> {
  if (!input.sessionId) return { resumeSessionId: null, reason: 'no_session' };

  const meta = input.meta;
  // Unknown occupancy is not "empty" — it is "we cannot prove there is room".
  // Resuming on a guess risks landing straight in a mid-turn compaction, which
  // is strictly worse than the cold session we would otherwise have opened.
  if (!meta || !(typeof meta.contextTokens === 'number' && meta.contextTokens > 0)) {
    return { resumeSessionId: null, reason: 'unknown_context' };
  }
  if (meta.contextTokens >= SESSION_REUSE_MAX_TOKENS) {
    return { resumeSessionId: null, reason: 'context_full' };
  }
  // NO CONTAINER SHORT-CIRCUIT. This used to refuse for free whenever the
  // refinement was running against a different container than the one that
  // created the session — "a session cannot be live in a container that did not
  // create it".
  //
  // That premise is false, and it was quietly the most expensive line in this
  // file. The session DB is at `/app/.astra-engine/astra.db` (agent-server.sh),
  // which is INSIDE the project volume — so it is dehydrated and hydrated with
  // the project and travels across containers by design. And every resume claims
  // a fresh warm container, so this test was true on essentially every refine
  // that mattered: reuse was refused unconditionally, before the probe that
  // would have said otherwise ever ran.
  //
  // The probe is the real test and it is one cheap GET. Paying it is worth far
  // more than a free negative that is always wrong: the alternative is a cold
  // session at ~3.8x the uncached input tokens, every single refinement, for the
  // life of the project.
  //
  // `meta.containerId` is still recorded — it is useful in a log line for
  // understanding which container a session was born in — it just no longer
  // decides anything.
  const live = await input.probeLive(input.sessionId).catch(() => false);
  if (!live) return { resumeSessionId: null, reason: 'not_live' };

  return { resumeSessionId: input.sessionId, reason: 'reuse' };
}

/**
 * The session id a same-invocation follow-up turn (the functionality audit)
 * should CONTINUE, or undefined to open a fresh one. No liveness probe is needed
 * here: the session was created by this same process moments ago.
 */
export function sameInvocationResumeSessionId(build: AstraTurnContext | undefined): string | undefined {
  if (!build?.sessionId) return undefined;
  // 0 ⇒ no step-finish was metered, so we have no idea how full the session is.
  // Treat "unknown" as "no headroom" (fresh session) rather than guessing.
  if (!(build.contextTokens > 0)) return undefined;
  if (build.contextTokens >= SESSION_REUSE_MAX_TOKENS) return undefined;
  return build.sessionId;
}

/**
 * Context occupancy at the end of a turn, read off the per-call ledger the
 * Controller already returns. The LAST call's prompt is the whole conversation
 * as the provider saw it, so it is the cheapest true proxy for "how full is this
 * session" — no extra API call, no new plumbing through opencode.
 */
export function contextTokensFromCalls(
  calls: ReadonlyArray<{ tokens: { input: number; cache: { read: number; write: number } } }>,
): number {
  const last = calls.length > 0 ? calls[calls.length - 1] : undefined;
  if (!last) return 0;
  return last.tokens.input + last.tokens.cache.read + last.tokens.cache.write;
}
