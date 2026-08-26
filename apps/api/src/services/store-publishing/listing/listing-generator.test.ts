// Listing draft + hosted privacy policy.
//
// The listing limits are enforced by Play at UPLOAD time, not at review, so an
// over-length field is a hard failure after a 20-minute build. The privacy policy
// is checked for the things Google actually rejects on: a policy that contradicts
// the Data Safety declaration, or one that claims no collection when the app has
// accounts.

import { describe, it, expect } from 'vitest';

import {
  buildDataSafetyAnswers,
  buildListingDraft,
  renderPrivacyPolicy,
  truncate,
} from './listing-generator.js';
import { PLAY_LIMITS } from '../store-publishing.types.js';

describe('truncate', () => {
  it('leaves text within the limit untouched', () => {
    expect(truncate('short', 30)).toBe('short');
  });

  it('cuts on a word boundary when one is available late enough', () => {
    expect(truncate('the quick brown fox jumps', 20)).toBe('the quick brown fox');
  });

  it('hard-cuts rather than losing most of the budget to a word boundary', () => {
    // One long word: backing off to the boundary would leave almost nothing.
    const result = truncate('supercalifragilisticexpialidocious', 10);
    expect(result).toHaveLength(10);
  });

  it('never exceeds the limit', () => {
    for (const limit of [5, 12, 30, 80]) {
      expect(truncate('a '.repeat(200), limit).length).toBeLessThanOrEqual(limit);
    }
  });
});

describe('buildListingDraft', () => {
  const projectId = '3f2a1b4c-5d6e-7f80-9a1b-2c3d4e5f6071';

  it('respects every Play field limit', () => {
    const draft = buildListingDraft({
      title: 'A Very Long Application Name That Goes On Well Past Thirty Characters',
      summary: 'x'.repeat(9000),
      projectId,
    });
    expect(draft.title.length).toBeLessThanOrEqual(PLAY_LIMITS.title);
    expect(draft.short_description.length).toBeLessThanOrEqual(PLAY_LIMITS.shortDescription);
    expect(draft.full_description.length).toBeLessThanOrEqual(PLAY_LIMITS.fullDescription);
  });

  it('derives from the project rather than emitting one house template', () => {
    // Identical listings across generated apps are exactly what Play's Repetitive
    // Content policy and Apple 4.3 flag, so two different projects must not
    // produce the same copy.
    const a = buildListingDraft({ title: 'Recipe Box', summary: 'Save your recipes.', projectId });
    const b = buildListingDraft({ title: 'Gym Log', summary: 'Track your lifts.', projectId });
    expect(a.title).not.toBe(b.title);
    expect(a.short_description).not.toBe(b.short_description);
    expect(a.full_description).not.toBe(b.full_description);
  });

  it('still produces a valid draft when the project has no title or summary', () => {
    const draft = buildListingDraft({ title: null, summary: null, projectId });
    expect(draft.title).toBeTruthy();
    expect(draft.short_description).toBeTruthy();
    expect(draft.full_description).toBeTruthy();
    expect(draft.title.length).toBeLessThanOrEqual(PLAY_LIMITS.title);
  });

  it('collapses whitespace in the short description', () => {
    const draft = buildListingDraft({
      title: 'Notes',
      summary: 'Line one\n\n   line two',
      projectId,
    });
    expect(draft.short_description).not.toMatch(/\n/);
    expect(draft.short_description).not.toMatch(/ {2}/);
  });
});

describe('renderPrivacyPolicy', () => {
  const base = {
    appName: 'Recipe Box',
    contactEmail: 'hello@example.com',
    updatedAt: new Date('2026-08-01T00:00:00Z'),
  };

  it('renders a self-contained HTML page (Play rejects PDFs)', () => {
    const html = renderPrivacyPolicy({
      ...base,
      collectsAccountData: true,
      storesUserContent: true,
    });
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('</html>');
    expect(html).toContain('Privacy Policy');
  });

  it('declares collection when the app has accounts', () => {
    const html = renderPrivacyPolicy({
      ...base,
      collectsAccountData: true,
      storesUserContent: true,
    });
    expect(html).toMatch(/email address/i);
    expect(html).toMatch(/Content you create/i);
    // Must name sub-processors — Google requires the policy to match reality.
    expect(html).toMatch(/Neon/);
  });

  it('says so plainly when the app collects nothing', () => {
    const html = renderPrivacyPolicy({
      ...base,
      collectsAccountData: false,
      storesUserContent: false,
    });
    // A zero-data app still needs a policy, and it must state the absence
    // explicitly rather than being silent.
    expect(html).toMatch(/does not collect personal information/i);
    expect(html).not.toMatch(/Content you create/i);
  });

  it('escapes the app name so a generated title cannot inject markup', () => {
    const html = renderPrivacyPolicy({
      ...base,
      appName: '<script>alert(1)</script>',
      collectsAccountData: false,
      storesUserContent: false,
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('omits the contact line rather than rendering a broken mailto', () => {
    const html = renderPrivacyPolicy({
      ...base,
      contactEmail: null,
      collectsAccountData: true,
      storesUserContent: false,
    });
    expect(html).not.toContain('mailto:null');
    expect(html).toMatch(/listed on this app's store page/i);
  });

  it('stamps the update date', () => {
    const html = renderPrivacyPolicy({
      ...base,
      collectsAccountData: false,
      storesUserContent: false,
    });
    expect(html).toContain('2026-08-01');
  });
});

describe('buildDataSafetyAnswers', () => {
  it('agrees with the policy for a zero-data app', () => {
    const answers = buildDataSafetyAnswers({
      collectsAccountData: false,
      storesUserContent: false,
    });
    expect(answers.collectsData).toBe(false);
    expect(answers.dataTypes).toEqual([]);
  });

  it('declares email collection for an app with accounts', () => {
    const answers = buildDataSafetyAnswers({
      collectsAccountData: true,
      storesUserContent: false,
    });
    expect(answers.collectsData).toBe(true);
    const types = answers.dataTypes as { type: string }[];
    expect(types.map((t) => t.type)).toContain('Email address');
  });

  it('adds user-generated content only when the app stores it', () => {
    const withContent = buildDataSafetyAnswers({
      collectsAccountData: true,
      storesUserContent: true,
    }).dataTypes as { type: string }[];
    const withoutContent = buildDataSafetyAnswers({
      collectsAccountData: true,
      storesUserContent: false,
    }).dataTypes as { type: string }[];
    expect(withContent).toHaveLength(2);
    expect(withoutContent).toHaveLength(1);
  });

  it('never declares sharing — we do not share, and a wrong answer is enforceable', () => {
    for (const collects of [true, false]) {
      const answers = buildDataSafetyAnswers({
        collectsAccountData: collects,
        storesUserContent: collects,
      });
      expect(answers.sharesData).toBe(false);
    }
  });
});
