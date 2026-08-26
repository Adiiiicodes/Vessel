// A model's scratchpad must never reach a human.
//
// Run 2d464e3b persisted a chat message that rendered
// "<think> Okay, I've got this! … </think>" in full and then stopped mid-word
// ("Fantastic news, Str"). The three tag shapes below are exactly the ones that
// failure produces, and the naive `<think>[\s\S]*?</think>` regex catches only
// the first of them — a budget-truncated response has an UNCLOSED opener, and a
// gateway that streams reasoning separately can emit an ORPHAN CLOSER.

import { describe, it, expect } from 'vitest';

import {
  stripReasoningBlocks,
  hasReasoningMarkup,
  dropTrailingPartialSentence,
  sanitizeUserFacingModelText,
} from './reasoning-strip.util.js';

describe('stripReasoningBlocks', () => {
  it('removes a balanced <think> block', () => {
    expect(
      stripReasoningBlocks("<think>Okay, I've got this! The user wants…</think>Your app is ready!"),
    ).toBe('Your app is ready!');
  });

  it('removes several blocks and keeps the prose between them', () => {
    expect(stripReasoningBlocks('<think>a</think>One. <think>b</think>Two.')).toBe('One. Two.');
  });

  // The reported production shape: finish_reason "length" cut the response
  // INSIDE the block, so there is no closing tag at all and everything after the
  // opener is scratchpad.
  it('removes an unterminated opener and everything after it', () => {
    expect(stripReasoningBlocks("Here goes.\n<think>Okay, I've got this! Fantastic news, Str")).toBe(
      'Here goes.',
    );
  });

  // Reasoning streamed before the opener was emitted (or the opener arrived in a
  // separate `reasoning_content` field): the closer is the boundary.
  it('removes everything up to an orphan closing tag', () => {
    expect(stripReasoningBlocks('the user asked for a diary app</think>Your app is ready!')).toBe(
      'Your app is ready!',
    );
  });

  it('handles <thinking> and <reasoning> spellings, and is case-insensitive', () => {
    expect(stripReasoningBlocks('<THINKING>x</THINKING>ok')).toBe('ok');
    expect(stripReasoningBlocks('<reasoning>x</reasoning>ok')).toBe('ok');
  });

  it('tolerates attributes on the opening tag', () => {
    expect(stripReasoningBlocks('<think type="internal">x</think>ok')).toBe('ok');
  });

  it('returns empty when the response was nothing but reasoning', () => {
    expect(stripReasoningBlocks('<think>all budget spent thinking')).toBe('');
  });

  it('leaves ordinary text completely alone', () => {
    const clean = 'Your app is ready! You can add entries and see them on a calendar.';
    expect(stripReasoningBlocks(clean)).toBe(clean);
  });
});

describe('hasReasoningMarkup', () => {
  it('detects openers and orphan closers', () => {
    expect(hasReasoningMarkup('<think>x')).toBe(true);
    expect(hasReasoningMarkup('x</think>y')).toBe(true);
    expect(hasReasoningMarkup('a perfectly normal message')).toBe(false);
  });
});

describe('dropTrailingPartialSentence', () => {
  it('cuts back to the last complete sentence', () => {
    expect(dropTrailingPartialSentence('Your app is ready! Fantastic news, Str')).toBe(
      'Your app is ready!',
    );
  });

  it('keeps a single truncated sentence rather than emptying the message', () => {
    expect(dropTrailingPartialSentence('Fantastic news, Str')).toBe('Fantastic news, Str');
  });
});

describe('sanitizeUserFacingModelText', () => {
  // The exact production string shape, end to end.
  it('strips reasoning and ends on a sentence when the budget ran out', () => {
    const raw =
      "<think>Okay, I've got this! They asked for a mood diary, so I should…</think>" +
      'Your mood diary is ready! Fantastic news, Str';
    expect(sanitizeUserFacingModelText(raw, 'length')).toBe('Your mood diary is ready!');
  });

  it('does NOT trim a completion that finished on its own', () => {
    expect(sanitizeUserFacingModelText('Ready! Have a look', 'stop')).toBe('Ready! Have a look');
  });

  it('returns empty when only reasoning came back, so the caller can fall back', () => {
    expect(sanitizeUserFacingModelText('<think>thinking forever', 'length')).toBe('');
  });
});
