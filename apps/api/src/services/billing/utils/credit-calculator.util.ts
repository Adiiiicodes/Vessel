// Credit cost calculator — base action pricing + progressive revision pricing

import type { ActionType } from '../types/billing.types.js';

/**
 * Flat price of ONE AI scroll-video clip, in credits, when
 * SCROLL_VIDEO_CREDIT_COST is unset/garbage.
 *
 * 23 is derived from the SAME calibration basis as everything else here — one
 * credit = 4 cents of marked-up provider cost (cost-pricing.util.ts) — but from
 * fal's PUBLISHED price rather than the per-second estimate the earlier numbers
 * guessed at. kling v2.5-turbo/pro image-to-video is **$0.35 for 5s, +$0.07 per
 * additional second**, so a 10s clip is $0.70 and `ceil(70 x 1.3 / 4) = 23`.
 *
 * The two previous values were both wrong, and in the same direction:
 *   • 8  assumed ~$0.25/clip
 *   • 12 assumed $0.04-0.06/second on an 8s clip
 * Neither was checked against fal's price list, and `duration: 8` was not even a
 * value the endpoint accepts (see snapClipDuration) — so no clip ever billed at
 * either figure actually existed.
 *
 * Set `SCROLL_VIDEO_DURATION_SECONDS=5` to halve both: that is $0.35/clip and
 * `ceil(35 x 1.3 / 4) = 12` credits. Keep this default,
 * `config.media.creditCost`'s and `FAL_VIDEO_USD_PER_CLIP` in step with whatever
 * duration is configured.
 */
export const SCROLL_VIDEO_CLIP_CREDITS_DEFAULT = 23;

/** Base credits per action at normal plan/topup rate */
const BASE_ACTION_CREDITS: Record<ActionType, number> = {
  small_edit:              1,
  bug_fix:                 1,
  new_component:           2,
  new_page:                3,
  full_web_app:            5,
  major_redesign:          5,
  full_mobile_app:         8,
  app_store_submission:    3,
  play_store_submission:   3,
  revision:                4, // revision_number=1 default; overridden by getRevisionCost()
  // Env-overridable; overridden by loadScrollVideoClipCredits() the same way
  // `revision` is overridden by getRevisionCost().
  scroll_video_clip:       SCROLL_VIDEO_CLIP_CREDITS_DEFAULT,
  // A thread turn ALWAYS bills through cost_inputs (its measured provider cost
  // runs through computeCreditsFromCost), so this number prices nothing today.
  // It is 1 rather than absent because the table is exhaustive over ActionType
  // by type, and 1 is the only honest guess for a turn whose cost is unknown —
  // the floor, not an invented middle.
  thread_turn:             1,
  // Overridden by COMPUTE_CREDITS_PER_INTERVAL, the same way `scroll_video_clip`
  // is overridden by SCROLL_VIDEO_CREDIT_COST. The compute meter passes its own
  // figure, so this is the fallback and not the price.
  compute_minutes:         1,
};

/**
 * Credits for one scroll-video clip, from SCROLL_VIDEO_CREDIT_COST.
 *
 * Reads `process.env` directly rather than `config.media.creditCost` for the
 * reason `loadPricingConfigFromEnv()` (cost-pricing.util.ts) gives: this module
 * is imported by the billing unit tests, and pulling `app.config.ts` in would
 * run `parseEnv()` at import time in every one of them.
 *
 * NaN-proof in the same way `positiveInt()` is: a variable that is PRESENT BUT
 * EMPTY satisfies the TypeBox string schema and `parseInt('')` is NaN, which
 * would otherwise become a NaN credit charge — a silently-free clip, or a
 * wallet write of NaN.
 */
export function loadScrollVideoClipCredits(): number {
  const parsed = parseInt(process.env.SCROLL_VIDEO_CREDIT_COST ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : SCROLL_VIDEO_CLIP_CREDITS_DEFAULT;
}

/**
 * Credits for ONE compute interval of ONE running workspace, from
 * COMPUTE_CREDITS_PER_INTERVAL.
 *
 * The same shape and the same reasoning as `loadScrollVideoClipCredits()`
 * above: `process.env` rather than `config.billing`, so the billing unit tests
 * do not pull `app.config.ts` and its module-scope `parseEnv()` into their
 * import graph; and NaN-proof, because a variable that is present but empty
 * satisfies the TypeBox string schema and `parseInt('')` is NaN — which would
 * become a NaN credit charge, i.e. free compute or a wallet written to NaN.
 *
 * A configured 0 switches the meter off, and the meter checks that itself
 * before it ever prices an interval — so a 0 reaching here means a
 * misconfiguration, and the default is the safer answer.
 */
export function loadComputeIntervalCredits(): number {
  const parsed = parseInt(process.env.COMPUTE_CREDITS_PER_INTERVAL ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * Progressive revision cost at normal rate.
 * 1st = 4, 2nd = 3, 3rd = 2, 4th+ = 1
 */
export function getRevisionCost(revisionNumber: number): number {
  if (revisionNumber <= 0) return 4;
  if (revisionNumber === 1) return 4;
  if (revisionNumber === 2) return 3;
  if (revisionNumber === 3) return 2;
  return 1;
}

/**
 * Get base credit cost for an action at normal rate.
 * If action is 'revision', uses revisionNumber to compute progressive cost.
 */
export function getBaseCreditCost(
  actionType: ActionType,
  revisionNumber?: number,
): number {
  if (actionType === 'revision') {
    return getRevisionCost(revisionNumber ?? 1);
  }
  // Env-priced, like `revision` is revision-number-priced. The table entry
  // above is only the fallback this returns when the var is unset.
  if (actionType === 'scroll_video_clip') {
    return loadScrollVideoClipCredits();
  }
  // Env-priced for the same reason, and the meter always reaches this branch:
  // a compute charge carries no `cost_inputs`, so the action table IS its price.
  if (actionType === 'compute_minutes') {
    return loadComputeIntervalCredits();
  }
  return BASE_ACTION_CREDITS[actionType] ?? 1;
}

/**
 * Map an incoming action_type string to a validated ActionType.
 * Falls back to 'small_edit' (1 credit) for unknown types.
 */
export function parseActionType(raw: string): ActionType {
  const valid: ActionType[] = [
    'small_edit', 'bug_fix', 'new_component', 'new_page',
    'full_web_app', 'major_redesign', 'full_mobile_app',
    'app_store_submission', 'play_store_submission', 'revision',
    'scroll_video_clip', 'thread_turn', 'compute_minutes',
  ];
  return valid.includes(raw as ActionType) ? (raw as ActionType) : 'small_edit';
}

/**
 * Infer TransactionType from ActionType.
 *
 * `scroll_video_clip` and `thread_turn` deliberately fall through to
 * 'generation_charge': a dedicated ledger term would be a new value in a column
 * every existing analytics query groups by, and both charges are already
 * identifiable where it matters — `usage_events.action_type` and the ledger
 * row's `metadata.action_type` carry the exact action.
 *
 * `compute_minutes` does NOT, and it is the one exception. Container rent is
 * not work a run did; leaving it under 'generation_charge' would inflate every
 * existing "what did generations cost" query with a number that has no
 * generation in it. See the `compute_charge` docstring in billing.types.ts.
 */
export function getTransactionType(actionType: ActionType): string {
  switch (actionType) {
    case 'compute_minutes':       return 'compute_charge';
    case 'revision':              return 'revision_charge';
    case 'bug_fix':               return 'bugfix_charge';
    case 'full_mobile_app':       return 'mobile_generation_charge';
    case 'app_store_submission':  return 'app_store_submission_charge';
    case 'play_store_submission': return 'play_store_submission_charge';
    default:                      return 'generation_charge';
  }
}
