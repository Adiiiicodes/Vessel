// post-generation-summary.util.ts — unit tests with a mocked OpenRouter client.
//
// chatCompletions is mocked via vi.mock so no real network call happens.
// Mirrors the mocking pattern in title-generator.util.test.ts.

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../openrouter.client.js', async () => {
  const actual = await vi.importActual<typeof import('../openrouter.client.js')>(
    '../openrouter.client.js',
  );
  return {
    ...actual,
    chatCompletions: vi.fn(),
  };
});

import { chatCompletions, OpenRouterError } from '../openrouter.client.js';
import {
  generateBuildSummaryText,
  buildPostGenerationMessage,
  isDeliveryDegraded,
  FALLBACK_SUMMARY_TEXT,
  DEGRADED_FALLBACK_SUMMARY_TEXT,
  type PostGenerationSummaryDeps,
  type DeliveryGroundingFacts,
} from './post-generation-summary.util.js';

const chatCompletionsMock = chatCompletions as unknown as ReturnType<typeof vi.fn>;

function makeLogger(): { log: PostGenerationSummaryDeps['log']; warnCalls: () => unknown[][] } {
  const warn: ReturnType<typeof vi.fn> = vi.fn();
  const info: ReturnType<typeof vi.fn> = vi.fn();
  return {
    log: { info, warn },
    warnCalls: (): unknown[][] => warn.mock.calls as unknown[][],
  };
}

const baseDeps = {
  apiKey: 'sk-test',
  model: 'test-model',
  timeoutMs: 5_000,
  appUrl: 'https://app.test',
};

describe('generateBuildSummaryText', () => {
  beforeEach(() => {
    chatCompletionsMock.mockReset();
  });

  it('returns the trimmed LLM text on success', async () => {
    chatCompletionsMock.mockResolvedValueOnce({
      text: '  Your booking site is live! Visitors can browse your services and reserve a slot in seconds.  ',
      costUsd: 0.001,
      tokensIn: 40,
      tokensOut: 30,
    });
    const { log } = makeLogger();

    const text = await generateBuildSummaryText('Build me a booking site', { ...baseDeps, log });

    expect(text).toBe(
      'Your booking site is live! Visitors can browse your services and reserve a slot in seconds.',
    );
  });

  it('falls back and logs a warning when OpenRouter throws', async () => {
    chatCompletionsMock.mockRejectedValueOnce(new OpenRouterError('timeout', 504, 'timed out'));
    const { log, warnCalls } = makeLogger();

    const text = await generateBuildSummaryText('Build me a todo app', { ...baseDeps, log });

    expect(text).toBe(FALLBACK_SUMMARY_TEXT);
    expect(warnCalls().some((c) => String(c[1]).includes('openrouter_failed'))).toBe(true);
  });

  it('falls back and logs a warning on an unexpected throw', async () => {
    chatCompletionsMock.mockRejectedValueOnce(new Error('boom'));
    const { log, warnCalls } = makeLogger();

    const text = await generateBuildSummaryText('Build me a todo app', { ...baseDeps, log });

    expect(text).toBe(FALLBACK_SUMMARY_TEXT);
    expect(warnCalls().some((c) => String(c[1]).includes('unexpected_error'))).toBe(true);
  });

  it('falls back when the LLM returns only whitespace', async () => {
    chatCompletionsMock.mockResolvedValueOnce({
      text: '   ',
      costUsd: 0,
      tokensIn: 0,
      tokensOut: 0,
    });
    const { log } = makeLogger();

    const text = await generateBuildSummaryText('Build me a todo app', { ...baseDeps, log });

    expect(text).toBe(FALLBACK_SUMMARY_TEXT);
  });

  it('never rejects, even on failure', async () => {
    chatCompletionsMock.mockRejectedValueOnce(new Error('network down'));
    const { log } = makeLogger();

    await expect(
      generateBuildSummaryText('Build me a todo app', { ...baseDeps, log }),
    ).resolves.toBe(FALLBACK_SUMMARY_TEXT);
  });
});

describe('buildPostGenerationMessage', () => {
  it('returns just the summary when no credentials are given', () => {
    const msg = buildPostGenerationMessage('Your app is ready!');
    expect(msg).toBe('Your app is ready!');
    expect(msg).not.toMatch(/password/i);
  });

  it('appends the credentials block, unadorned password on its own line', () => {
    const msg = buildPostGenerationMessage('Your app is ready!', {
      email: 'owner@example.com',
      password: 'SwiftHarbor4821',
    });

    const lines = msg.split('\n');
    const passwordLine = lines.find((l) => l.startsWith('Password:'));
    expect(passwordLine).toBe('Password: SwiftHarbor4821');
    // No backticks, no trailing punctuation adjacent to the password value.
    expect(msg).not.toMatch(/`SwiftHarbor4821`/);
    expect(msg).not.toMatch(/SwiftHarbor4821[.,;:]/);
    expect(lines.find((l) => l.startsWith('Email:'))).toBe('Email: owner@example.com');
  });

  it('never includes SESSION_SECRET in the rendered message', () => {
    const msg = buildPostGenerationMessage('Your app is ready!', {
      email: 'owner@example.com',
      password: 'SwiftHarbor4821',
    });
    expect(msg).not.toMatch(/SESSION_SECRET/);
  });

  it('trims the summary text before assembling', () => {
    const msg = buildPostGenerationMessage('  Your app is ready!  \n');
    expect(msg).toBe('Your app is ready!');
  });
});

// DELIVERY GROUNDING (night3/admin-db-precedence, 2026-08-05) — the fix for the
// confabulated-success bug: an admin-panel build whose database never came up,
// or any build whose clean_build_gate exhausted its repair budget, must not get
// the plain "your app is ready!" message.
describe('isDeliveryDegraded', () => {
  it('is false when no facts are given — the pre-existing byte-identical path', () => {
    expect(isDeliveryDegraded(undefined)).toBe(false);
  });

  it('is false for an ordinary clean completion', () => {
    const facts: DeliveryGroundingFacts = {
      adminPanelRequested: false,
      adminDbProvisioned: null,
      cleanBuildVerified: true,
    };
    expect(isDeliveryDegraded(facts)).toBe(false);
  });

  it('is false when admin panel was requested and its database DID come up', () => {
    const facts: DeliveryGroundingFacts = {
      adminPanelRequested: true,
      adminDbProvisioned: true,
      cleanBuildVerified: true,
    };
    expect(isDeliveryDegraded(facts)).toBe(false);
  });

  it('is true when admin panel was requested but its database did NOT come up', () => {
    const facts: DeliveryGroundingFacts = {
      adminPanelRequested: true,
      adminDbProvisioned: false,
      cleanBuildVerified: true,
    };
    expect(isDeliveryDegraded(facts)).toBe(true);
  });

  it('is false when adminDbProvisioned is false but admin panel was never requested', () => {
    // Only relevant when the panel was actually asked for — a plain non-DB app
    // reporting adminDbProvisioned:false is not a finding.
    const facts: DeliveryGroundingFacts = {
      adminPanelRequested: false,
      adminDbProvisioned: false,
      cleanBuildVerified: true,
    };
    expect(isDeliveryDegraded(facts)).toBe(false);
  });

  it('is true when clean_build_gate never reached clean', () => {
    const facts: DeliveryGroundingFacts = {
      adminPanelRequested: false,
      adminDbProvisioned: null,
      cleanBuildVerified: false,
    };
    expect(isDeliveryDegraded(facts)).toBe(true);
  });

  it('treats null signals as "no finding", never as a negative one', () => {
    const facts: DeliveryGroundingFacts = {
      adminPanelRequested: true,
      adminDbProvisioned: null,
      cleanBuildVerified: null,
    };
    expect(isDeliveryDegraded(facts)).toBe(false);
  });
});

describe('generateBuildSummaryText — delivery grounding', () => {
  beforeEach(() => {
    chatCompletionsMock.mockReset();
  });

  const degradedFacts: DeliveryGroundingFacts = {
    adminPanelRequested: true,
    adminDbProvisioned: false,
    cleanBuildVerified: true,
  };

  it('uses the DEGRADED system prompt and asks the model not to claim success', async () => {
    chatCompletionsMock.mockResolvedValueOnce({
      text: 'Your app finished, but the database setup needs another pass.',
      costUsd: 0.001,
      tokensIn: 40,
      tokensOut: 30,
    });
    const { log } = makeLogger();

    await generateBuildSummaryText('Build me a restaurant ordering site', { ...baseDeps, log }, degradedFacts);

    const call = chatCompletionsMock.mock.calls[0]?.[0] as { systemPrompt: string };
    expect(call.systemPrompt).toMatch(/did not fully come together/);
    expect(call.systemPrompt).toMatch(/Do NOT say the app is ready/);
  });

  it('falls back to DEGRADED_FALLBACK_SUMMARY_TEXT, not the success fallback, on failure', async () => {
    chatCompletionsMock.mockRejectedValueOnce(new Error('boom'));
    const { log } = makeLogger();

    const text = await generateBuildSummaryText(
      'Build me a restaurant ordering site',
      { ...baseDeps, log },
      degradedFacts,
    );

    expect(text).toBe(DEGRADED_FALLBACK_SUMMARY_TEXT);
    expect(text).not.toBe(FALLBACK_SUMMARY_TEXT);
  });

  it('is byte-identical to the no-facts call when delivery is not degraded', async () => {
    chatCompletionsMock.mockResolvedValueOnce({
      text: 'Your booking site is live!',
      costUsd: 0.001,
      tokensIn: 40,
      tokensOut: 30,
    });
    const { log } = makeLogger();
    const cleanFacts: DeliveryGroundingFacts = {
      adminPanelRequested: false,
      adminDbProvisioned: null,
      cleanBuildVerified: true,
    };

    await generateBuildSummaryText('Build me a booking site', { ...baseDeps, log }, cleanFacts);

    const call = chatCompletionsMock.mock.calls[0]?.[0] as { systemPrompt: string };
    expect(call.systemPrompt).not.toMatch(/did not fully come together/);
  });
});

describe('buildPostGenerationMessage — the hard gate', () => {
  const degradedFacts: DeliveryGroundingFacts = {
    adminPanelRequested: true,
    adminDbProvisioned: false,
    cleanBuildVerified: true,
  };

  it('prepends a fixed disclaimer when delivery is degraded, EVEN IF the LLM text sounds like a success', () => {
    // The whole point of the hard gate: an LLM ignoring its instructions must
    // not be the only thing standing between a broken run and "ready!" copy.
    const msg = buildPostGenerationMessage(
      'Great news! Your app is ready and fully working!',
      undefined,
      degradedFacts,
    );
    expect(msg).toMatch(/did not complete correctly/);
    expect(msg.indexOf('did not complete correctly')).toBeLessThan(
      msg.indexOf('Great news'),
    );
  });

  it('mentions BOTH the admin-db and clean-build gaps when both are degraded', () => {
    const bothFacts: DeliveryGroundingFacts = {
      adminPanelRequested: true,
      adminDbProvisioned: false,
      cleanBuildVerified: false,
    };
    const msg = buildPostGenerationMessage('Your app is ready!', undefined, bothFacts);
    expect(msg).toMatch(/database\/admin panel setup did not complete/);
    expect(msg).toMatch(/final check found issues/);
  });

  it('mentions the clean-build gap alone when only that gate is degraded', () => {
    const buildOnlyFacts: DeliveryGroundingFacts = {
      adminPanelRequested: false,
      adminDbProvisioned: null,
      cleanBuildVerified: false,
    };
    const msg = buildPostGenerationMessage('Your app is ready!', undefined, buildOnlyFacts);
    expect(msg).toMatch(/final check found issues/);
    expect(msg).not.toMatch(/admin panel/);
  });

  it('still appends credentials after the disclaimer on a degraded run', () => {
    const msg = buildPostGenerationMessage(
      'Your app is ready!',
      { email: 'owner@example.com', password: 'SwiftHarbor4821' },
      degradedFacts,
    );
    const lines = msg.split('\n');
    expect(lines.find((l) => l.startsWith('Password:'))).toBe('Password: SwiftHarbor4821');
    expect(msg.indexOf('did not complete correctly')).toBeLessThan(
      msg.indexOf('Password:'),
    );
  });

  it('is byte-identical to the no-delivery-arg call when facts are not degraded', () => {
    const cleanFacts: DeliveryGroundingFacts = {
      adminPanelRequested: true,
      adminDbProvisioned: true,
      cleanBuildVerified: true,
    };
    const withFacts = buildPostGenerationMessage('Your app is ready!', undefined, cleanFacts);
    const withoutFacts = buildPostGenerationMessage('Your app is ready!');
    expect(withFacts).toBe(withoutFacts);
  });

  it('is byte-identical to the pre-existing call shape when delivery is omitted entirely', () => {
    // Guards the ~all-of-today's-traffic path: every existing call site that
    // never passes a third argument must be completely unaffected.
    const msg = buildPostGenerationMessage('Your app is ready!', {
      email: 'owner@example.com',
      password: 'SwiftHarbor4821',
    });
    expect(msg).not.toMatch(/did not complete/);
    expect(msg).not.toMatch(/final check found issues/);
  });
});
