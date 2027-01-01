// turn-failure.ts — ONE PLACE THAT DECIDES WHAT A USER IS TOLD WHEN A TURN FAILS.
//
// WHAT THIS REPLACES. `thread-turn.ts` wrote its terminal frame as
//
//     writer.write('run_error', { code, message: res.errorMessage ?? … })
//                                              // ^ opencode's `session.error`
//
// so whatever the provider or the engine happened to say went down the stream
// and into the panel: rate-limit bodies, key prefixes in an auth error, model
// ids, upstream URLs. And when there was no message, a user saw `engine_failed`
// with nothing to do about it. An earlier version had the same problem on
// its own stream and answered it with a failure taxonomy; this is that taxonomy in the
// thread vocabulary (a run, a turn, `RunTerminationReason`).
//
// THE RULE: a client renders only strings that came from here. `title` and
// `detail` are written for a person; the raw error goes to the log under the
// same `incidentId`, so support starts from "what does the screen say".
//
// Adding a case is the ONLY way to add a user-visible failure message. Do not
// pass a detail through from a call site — that is how `errorMessage` got onto
// the wire the first time.

import { randomUUID } from 'node:crypto';
import type { AstraRunResult } from '../controller/types.js';
import type { RunTerminationReason } from '../workspace/run.repository.js';

/**
 * Stable, machine-readable codes. A client switches on these for copy and
 * iconography, so they are API: rename one and you break a client.
 */
export type TurnFailureCode =
  /** The provider refused the platform's credentials. Not the user's to fix. */
  | 'provider_auth'
  /** The PLATFORM's account with the provider is out of credit (402). Not the user's to fix. */
  | 'provider_quota'
  /** The provider is down, overloaded, rate-limiting (429) or unreachable. Retrying later works. */
  | 'provider_unavailable'
  /** The turn hit the platform's configured per-turn spend cap. */
  | 'spend_cap'
  /** The turn hit a cap set by what the caller's wallet could pay. */
  | 'credits_exhausted'
  | 'timed_out'
  /** An ask reached a person and nobody answered it. */
  | 'permission_unanswered'
  /** The user stopped it. Not a failure; here so every ending has a code. */
  | 'cancelled'
  /** The agent in the workspace container could not be reached at all. */
  | 'agent_unreachable'
  /** The turn lost the workspace to another run and was stopped. */
  | 'interrupted'
  /** The workspace's container predates the agent this turn needs. Nothing was run. */
  | 'workspace_outdated'
  /** Everything else. Deliberately says nothing specific. */
  | 'unknown';

/** What the user can usefully do about it. Drives the button, not the copy. */
export type TurnFailureAction = 'retry' | 'topup' | 'contact_support' | 'none';

export interface TurnFailure {
  code: TurnFailureCode;
  /** One short sentence. No internals, no error text. */
  title: string;
  /** One or two sentences of context and what to do next. */
  detail: string;
  action: TurnFailureAction;
  /**
   * Correlates this message with the server-side log line that has the raw
   * error. Safe to show: a random id, not a hash of anything.
   */
  incidentId: string;
}

const COPY: Record<TurnFailureCode, Omit<TurnFailure, 'code' | 'incidentId'>> = {
  provider_auth: {
    title: 'The AI provider rejected the request',
    detail:
      'This is a configuration problem on our side, not something in your workspace. Trying again will not help until it is fixed — contact support with the incident id.',
    action: 'contact_support',
  },
  // The driver's `quota` is HTTP 402 — OUR account with the provider is out of
  // money, not a rate limit. This used to say "usually clears within a few
  // minutes — try again", which had every user retrying through an outage only
  // an operator can end and nobody contacting support.
  provider_quota: {
    title: 'The AI provider account is out of credit',
    detail:
      'This is on our side, not something in your workspace or your balance. Trying again will not help until it is topped up — contact support with the incident id.',
    action: 'contact_support',
  },
  provider_unavailable: {
    title: 'The AI provider is not responding',
    detail:
      'The model provider is down, over capacity or limiting requests. Anything the turn already changed is still in the workspace. Try again shortly.',
    action: 'retry',
  },
  spend_cap: {
    title: 'This turn reached its spend limit',
    detail:
      'The turn was stopped before it could cost more. Anything it already changed is still in the workspace — ask for the rest in a smaller step.',
    action: 'retry',
  },
  credits_exhausted: {
    title: 'You ran out of credits',
    detail:
      'The turn was stopped when it reached what your balance could cover. Anything it already changed is still in the workspace — top up to carry on.',
    action: 'topup',
  },
  timed_out: {
    title: 'The agent stopped making progress',
    detail:
      'The turn went quiet or ran too long, and was stopped rather than left hanging. Anything it already changed is still in the workspace. Try again, or ask for a smaller step.',
    action: 'retry',
  },
  permission_unanswered: {
    title: 'The agent was waiting for your answer',
    detail:
      'The agent asked for permission to continue and the request timed out unanswered. Send the message again and answer the prompt when it appears.',
    action: 'retry',
  },
  cancelled: {
    title: 'Turn stopped',
    detail: 'You stopped this turn. Anything it already changed is still in the workspace.',
    action: 'none',
  },
  agent_unreachable: {
    title: 'The workspace agent could not be reached',
    detail:
      'The agent inside your workspace did not answer, so nothing was run. The workspace may still be starting — try again in a moment.',
    action: 'retry',
  },
  interrupted: {
    title: 'The turn was interrupted',
    detail:
      'Another run took over this workspace and this turn was stopped. Check what changed, then send the message again.',
    action: 'retry',
  },
  workspace_outdated: {
    title: 'This workspace cannot answer questions yet',
    detail:
      'Its agent was started before read-only question turns existed, and a question is never handed to an agent that can change your files. Nothing was run, and build turns still work. Contact support with the incident id to have the workspace refreshed.',
    action: 'contact_support',
  },
  unknown: {
    title: 'Something went wrong',
    detail:
      'This one is on us. The details have been logged — trying again is usually enough, and support can find it by the incident id.',
    action: 'contact_support',
  },
};

type ProviderFailure = 'authentication' | 'quota' | 'unavailable';

const PROVIDER_CODE: Record<ProviderFailure, TurnFailureCode> = {
  authentication: 'provider_auth',
  quota: 'provider_quota',
  unavailable: 'provider_unavailable',
};

/**
 * The provider-failure class of a driven turn, or null.
 *
 * The driver's own verdict (`AstraRunResult.providerFailure.kind`,
 * `controller/provider-failure.ts`) is believed when it is there. When it is
 * not — a hand-built result, or an error the driver's classifier did not place —
 * the engine's error text is matched instead, read ONLY to choose a code, never
 * forwarded.
 *
 * The fallback uses the DRIVER'S definitions (`classifyProviderFailure`), so the
 * two paths cannot tell a user different things about the same error: 402 and
 * "insufficient credit" are `quota`; 429 and "rate limit" are `unavailable`.
 *
 * ponytail: text matching is the fallback, and it is fragile by nature — what
 * it cannot place becomes `unknown`, which says nothing specific on purpose.
 */
function providerFailureOf(res: AstraRunResult): ProviderFailure | null {
  if (res.providerFailure) return res.providerFailure.kind;
  const text = (res.errorMessage ?? '').toLowerCase();
  if (!text) return null;
  if (/\b(401|403)\b|unauthori[sz]ed|invalid.{0,12}api.?key|authentication|forbidden/.test(text)) {
    return 'authentication';
  }
  if (/\b402\b|payment required|billing limit|quota.{0,8}(exceeded|exhausted)|insufficient.{0,12}(credit|balance|fund)/.test(text)) {
    return 'quota';
  }
  if (/\b(408|429|500|502|503|504|529)\b|rate.?limit|too many requests|overloaded|unavailable|bad gateway|econnre|enotfound|etimedout|socket hang up|fetch failed/.test(text)) {
    return 'unavailable';
  }
  return null;
}

function codeFor(args: TurnFailureInput): TurnFailureCode | null {
  const { result: res, terminationReason: reason } = args;
  // Before the cancel: losing the lease aborts the driver, which reports that
  // abort as `cancelled` — and telling a user "you stopped this" about a turn
  // they did not stop is the wrong party blamed.
  if (args.leaseLost) return 'interrupted';
  if (args.agentMissing) return 'workspace_outdated';
  // The same precedence as `classifyTurn`, for the same reason: a Stop outranks
  // a breach outranks a failure.
  if (res?.cancelled || reason === 'aborted_by_user' || reason === 'client_disconnect') {
    return 'cancelled';
  }
  if (res?.spendCapped) return args.walletBound ? 'credits_exhausted' : 'spend_cap';
  if (res?.permissionUnanswered || reason === 'unanswered_permission') return 'permission_unanswered';
  if (reason === 'completed' || reason === 'completed_no_preview') return null;
  if (res) {
    // An explicit provider verdict outranks the stall it usually arrives as: a
    // turn that timed out BECAUSE the provider kept failing is a provider
    // failure, and "the agent stopped making progress" would send the user to
    // rephrase a prompt that was never the problem.
    const provider = providerFailureOf(res);
    if (provider && (res.timedOut || res.outcome !== 'completed')) return PROVIDER_CODE[provider];
    if (res.timedOut) return 'timed_out';
    if (res.connectFailed) return 'agent_unreachable';
    return 'unknown';
  }
  return reason === 'timed_out' ? 'timed_out' : 'unknown';
}

export interface TurnFailureInput {
  /** The driver's result, or null when the turn died before the driver returned. */
  result: AstraRunResult | null;
  terminationReason: RunTerminationReason;
  /** The spend cap in force was the caller's wallet, not the platform's cap. */
  walletBound?: boolean | undefined;
  /** The workspace turn lease was lost and that is what stopped the turn. */
  leaseLost?: boolean | undefined;
  /** The container's sealed config does not declare the agent this turn runs as. */
  agentMissing?: boolean | undefined;
  /** Override the generated id to match one already logged. */
  incidentId?: string | undefined;
}

/**
 * What to tell the user about how this turn ended, or null when it completed.
 *
 * Pure apart from the generated `incidentId`, so a caller that wants its log
 * line and its frame to match logs the value it gets back rather than calling
 * this twice.
 */
export function turnFailure(args: TurnFailureInput): TurnFailure | null {
  const code = codeFor(args);
  if (!code) return null;
  return { code, ...COPY[code], incidentId: args.incidentId ?? randomUUID().slice(0, 8) };
}
