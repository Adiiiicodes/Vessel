// Unit tests for credit-calculator.util — action pricing + progressive revisions

import { describe, it, expect, afterEach } from 'vitest';
import {
  getBaseCreditCost,
  getRevisionCost,
  parseActionType,
  getTransactionType,
  loadScrollVideoClipCredits,
  SCROLL_VIDEO_CLIP_CREDITS_DEFAULT,
} from '../../../src/services/billing/utils/credit-calculator.util.js';
import type { ActionType } from '../../../src/services/billing/types/billing.types.js';

// ─── getRevisionCost ──────────────────────────────────────────────────────────

describe('getRevisionCost', () => {
  it('returns 4 for 1st revision', () => {
    expect(getRevisionCost(1)).toBe(4);
  });

  it('returns 3 for 2nd revision', () => {
    expect(getRevisionCost(2)).toBe(3);
  });

  it('returns 2 for 3rd revision', () => {
    expect(getRevisionCost(3)).toBe(2);
  });

  it('returns 1 for 4th revision', () => {
    expect(getRevisionCost(4)).toBe(1);
  });

  it('returns 1 for any revision beyond 4th', () => {
    expect(getRevisionCost(5)).toBe(1);
    expect(getRevisionCost(10)).toBe(1);
    expect(getRevisionCost(100)).toBe(1);
  });

  it('returns 4 for revision 0 (invalid — treated as first)', () => {
    expect(getRevisionCost(0)).toBe(4);
  });
});

// ─── getBaseCreditCost ────────────────────────────────────────────────────────

describe('getBaseCreditCost', () => {
  it('returns 1 for small_edit', () => {
    expect(getBaseCreditCost('small_edit')).toBe(1);
  });

  it('returns 1 for bug_fix', () => {
    expect(getBaseCreditCost('bug_fix')).toBe(1);
  });

  it('returns 2 for new_component', () => {
    expect(getBaseCreditCost('new_component')).toBe(2);
  });

  it('returns 3 for new_page', () => {
    expect(getBaseCreditCost('new_page')).toBe(3);
  });

  it('returns 5 for full_web_app', () => {
    expect(getBaseCreditCost('full_web_app')).toBe(5);
  });

  it('returns 5 for major_redesign', () => {
    expect(getBaseCreditCost('major_redesign')).toBe(5);
  });

  it('returns 8 for full_mobile_app', () => {
    expect(getBaseCreditCost('full_mobile_app')).toBe(8);
  });

  it('returns 3 for app_store_submission', () => {
    expect(getBaseCreditCost('app_store_submission')).toBe(3);
  });

  it('returns 3 for play_store_submission', () => {
    expect(getBaseCreditCost('play_store_submission')).toBe(3);
  });

  it('delegates to getRevisionCost for revision action (revision 1 = 4)', () => {
    expect(getBaseCreditCost('revision', 1)).toBe(4);
  });

  it('delegates to getRevisionCost for revision action (revision 2 = 3)', () => {
    expect(getBaseCreditCost('revision', 2)).toBe(3);
  });

  it('delegates to getRevisionCost for revision action (revision 4+ = 1)', () => {
    expect(getBaseCreditCost('revision', 5)).toBe(1);
  });

  it('defaults revision to 1 when revisionNumber is not provided', () => {
    expect(getBaseCreditCost('revision')).toBe(4); // 1st revision
  });
});

// ─── scroll_video_clip (AI scroll-video hero metering) ───────────────────────
//
// One fal.ai clip per eligible generation is real provider spend that used to
// ship unbilled. It is priced FLAT (no cost_inputs — the metered cost→credits
// formula is calibrated on LLM spend, not video), from SCROLL_VIDEO_CREDIT_COST.

describe('scroll_video_clip pricing', () => {
  const ORIGINAL = process.env.SCROLL_VIDEO_CREDIT_COST;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.SCROLL_VIDEO_CREDIT_COST;
    else process.env.SCROLL_VIDEO_CREDIT_COST = ORIGINAL;
  });

  // 12, raised from 8 with SCROLL_VIDEO_DURATION_SECONDS 5 -> 8: the price is
  // derived from clip LENGTH on the cost-pricing basis (1 credit ≈ 4¢ of
  // marked-up provider cost, a kling-class clip ≈ $0.04-0.06/second), so a
  // 60%-longer clip at the old price would have been sold under cost. The
  // literal is repeated rather than read from the constant on purpose: this
  // test's job is to catch a SILENT change to a price users pay, and asserting
  // `X === X` would pass through any edit.
  it('charges the documented default when the env var is absent', () => {
    delete process.env.SCROLL_VIDEO_CREDIT_COST;
    expect(SCROLL_VIDEO_CLIP_CREDITS_DEFAULT).toBe(23);
    expect(loadScrollVideoClipCredits()).toBe(23);
    expect(getBaseCreditCost('scroll_video_clip')).toBe(23);
  });

  it('honours a real override', () => {
    // Deliberately NOT the default, or the assertion would pass on a broken
    // reader that ignored the env var entirely.
    process.env.SCROLL_VIDEO_CREDIT_COST = '16';
    expect(getBaseCreditCost('scroll_video_clip')).toBe(16);
  });

  // THE BUG THIS GUARDS: a present-but-empty var satisfies the TypeBox string
  // schema and parseInt('') is NaN — which would be charged as NaN credits.
  it('falls back to the default for empty / garbage / non-positive values', () => {
    for (const raw of ['', '   ', 'eight', '0', '-5', 'NaN']) {
      process.env.SCROLL_VIDEO_CREDIT_COST = raw;
      const cost = getBaseCreditCost('scroll_video_clip');
      expect(Number.isFinite(cost)).toBe(true);
      expect(cost).toBe(SCROLL_VIDEO_CLIP_CREDITS_DEFAULT);
    }
  });

  it('ignores revision_number — a clip is never a progressive revision', () => {
    delete process.env.SCROLL_VIDEO_CREDIT_COST;
    expect(getBaseCreditCost('scroll_video_clip', 3)).toBe(23);
  });

  // THE REGRESSION THAT WOULD COST REAL MONEY: the new branch must be inert for
  // every pre-existing action, at ANY value of the new env var.
  it('changes NO other action price, whatever the clip price is set to', () => {
    const before: Record<string, number> = {};
    const others: ActionType[] = [
      'small_edit', 'bug_fix', 'new_component', 'new_page',
      'full_web_app', 'major_redesign', 'full_mobile_app',
      'app_store_submission', 'play_store_submission',
    ];
    delete process.env.SCROLL_VIDEO_CREDIT_COST;
    for (const action of others) before[action] = getBaseCreditCost(action);
    before['revision_1'] = getBaseCreditCost('revision', 1);
    before['revision_4'] = getBaseCreditCost('revision', 4);

    process.env.SCROLL_VIDEO_CREDIT_COST = '99';
    for (const action of others) expect(getBaseCreditCost(action)).toBe(before[action]);
    expect(getBaseCreditCost('revision', 1)).toBe(before['revision_1']);
    expect(getBaseCreditCost('revision', 4)).toBe(before['revision_4']);
  });

  it('is a recognised action type, and bills as a generation charge', () => {
    expect(parseActionType('scroll_video_clip')).toBe('scroll_video_clip');
    // No new ledger vocabulary — the charge is identified by action_type on the
    // usage event / ledger metadata, not by a bespoke transaction_type.
    expect(getTransactionType('scroll_video_clip')).toBe('generation_charge');
  });
});

// ─── parseActionType ──────────────────────────────────────────────────────────

describe('parseActionType', () => {
  it('accepts all valid action types', () => {
    const validTypes = [
      'small_edit', 'bug_fix', 'new_component', 'new_page',
      'full_web_app', 'major_redesign', 'full_mobile_app',
      'app_store_submission', 'play_store_submission', 'revision',
      'scroll_video_clip',
    ];
    for (const type of validTypes) {
      expect(parseActionType(type)).toBe(type);
    }
  });

  it('falls back to small_edit for unknown action type', () => {
    expect(parseActionType('unknown_action')).toBe('small_edit');
    expect(parseActionType('')).toBe('small_edit');
    expect(parseActionType('generate_code')).toBe('small_edit');
  });
});

// ─── getTransactionType ───────────────────────────────────────────────────────

describe('getTransactionType', () => {
  it('returns revision_charge for revision', () => {
    expect(getTransactionType('revision')).toBe('revision_charge');
  });

  it('returns bugfix_charge for bug_fix', () => {
    expect(getTransactionType('bug_fix')).toBe('bugfix_charge');
  });

  it('returns mobile_generation_charge for full_mobile_app', () => {
    expect(getTransactionType('full_mobile_app')).toBe('mobile_generation_charge');
  });

  it('returns app_store_submission_charge for app_store_submission', () => {
    expect(getTransactionType('app_store_submission')).toBe('app_store_submission_charge');
  });

  it('returns play_store_submission_charge for play_store_submission', () => {
    expect(getTransactionType('play_store_submission')).toBe('play_store_submission_charge');
  });

  it('returns generation_charge for all other actions', () => {
    const generationActions = ['small_edit', 'new_component', 'new_page', 'full_web_app', 'major_redesign'];
    for (const action of generationActions) {
      expect(getTransactionType(action as any)).toBe('generation_charge');
    }
  });
});
