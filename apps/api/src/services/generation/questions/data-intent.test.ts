// "What should happen when someone fills this in?"
//
// The bug being prevented: a clinic site gets a booking form because clinics
// have booking forms, nobody typed the word "database", and the form is wired
// to nothing. The tests below are mostly about the two ways this can go wrong —
// not asking when we should, and asking when the user has already told us.

import { describe, it, expect } from 'vitest';
import {
  detectDataCaptureIntent,
  buildDataIntentQuestion,
  readDataIntentMode,
  dataIntentNeedsDatabase,
  dataIntentNeedsAdminPanel,
  dataIntentDirective,
  DATA_INTENT_QUESTION_ID,
} from './data-intent.js';

describe('detectDataCaptureIntent', () => {
  it.each([
    'a landing page with a contact form',
    'consultation website for my practice',
    'let visitors book an appointment',
    'newsletter sign-up for my blog',
    'a page where people can request a quote',
    'restaurant site with a reservation section',
    'add a waitlist',
  ])('fires on %s', (prompt) => {
    expect(detectDataCaptureIntent(prompt, false).detected).toBe(true);
  });

  it('fires on a business whose form is implied rather than stated', () => {
    // This is the whole point: the surface comes from the DOMAIN, so a keyword
    // match on the prompt could never have caught it.
    expect(detectDataCaptureIntent('a website for my dental clinic', false).detected).toBe(true);
    expect(detectDataCaptureIntent('site for a small law firm', false).detected).toBe(true);
  });

  it('stays quiet for a site with nothing to submit', () => {
    expect(detectDataCaptureIntent('a personal portfolio showing my photography', false).detected).toBe(
      false,
    );
    expect(detectDataCaptureIntent('a documentation site for my open source library', false).detected).toBe(
      false,
    );
  });

  it.each([
    'a landing page for a screen recorder app',
    'a gallery of project previews',
    'a page about our applicant tracking product',
  ])('is not fooled by a substring in %s', (prompt) => {
    // "recorder" contains "order", "previews" contains "review", "applicant"
    // contains "appl" — an unbounded alternation matched all three and asked
    // the user a question about a form that does not exist.
    expect(detectDataCaptureIntent(prompt, false).detected).toBe(false);
  });

  it('does not ask when the user has already decided', () => {
    // They said "database" in the prompt, or turned the admin panel on. Asking
    // again reads as not listening.
    expect(detectDataCaptureIntent('a clinic site with a booking form', true).detected).toBe(false);
  });
});

describe('buildDataIntentQuestion', () => {
  const q = buildDataIntentQuestion();

  it('uses the fixed id the answer is read back by', () => {
    expect(q.id).toBe(DATA_INTENT_QUESTION_ID);
  });

  it('recommends storing submissions', () => {
    // A capture surface that discards what it captures is almost never what
    // someone meant to build.
    expect(q.options.find((o) => o.recommended)?.id).toBe('database');
  });

  it('asks in the user\'s language, not in ours', () => {
    const text = [q.text, ...q.options.map((o) => `${o.label} ${o.description ?? ''}`)].join(' ');
    expect(text).not.toMatch(/database|backend|API|schema|Postgres|table/i);
  });

  it('offers only outcomes the platform can actually deliver', () => {
    // The sandbox has no network egress, so an "email it to me" option would
    // produce a form that looks wired and is not — the exact defect being fixed.
    expect(q.options.map((o) => o.id).sort()).toEqual(['database', 'database_admin', 'ui_only']);
  });
});

describe('readDataIntentMode', () => {
  it('reads the chosen mode back', () => {
    expect(readDataIntentMode([{ questionId: DATA_INTENT_QUESTION_ID, optionIds: ['database'] }])).toBe(
      'database',
    );
    expect(
      readDataIntentMode([{ questionId: DATA_INTENT_QUESTION_ID, optionIds: ['database_admin'] }]),
    ).toBe('database_admin');
    expect(readDataIntentMode([{ questionId: DATA_INTENT_QUESTION_ID, optionIds: ['ui_only'] }])).toBe(
      'ui_only',
    );
  });

  it('is null when the question was not asked or the answer is unrecognisable', () => {
    expect(readDataIntentMode([])).toBeNull();
    expect(readDataIntentMode([{ questionId: 'q1', optionIds: ['a'] }])).toBeNull();
    expect(readDataIntentMode([{ questionId: DATA_INTENT_QUESTION_ID, optionIds: ['nonsense'] }])).toBeNull();
  });
});

describe('mode consequences', () => {
  it('routes storing modes to a database and only the admin mode to a panel', () => {
    expect(dataIntentNeedsDatabase('database')).toBe(true);
    expect(dataIntentNeedsDatabase('database_admin')).toBe(true);
    expect(dataIntentNeedsDatabase('ui_only')).toBe(false);
    expect(dataIntentNeedsDatabase(null)).toBe(false);

    expect(dataIntentNeedsAdminPanel('database_admin')).toBe(true);
    expect(dataIntentNeedsAdminPanel('database')).toBe(false);
  });
});

describe('dataIntentDirective', () => {
  it('says nothing when nothing was chosen', () => {
    expect(dataIntentDirective(null)).toBe('');
  });

  it('forbids faking a backend in UI-only mode', () => {
    // A submit handler that mimics saving is worse than one that plainly does
    // not — it is the thing that makes a lost enquiry invisible.
    const d = dataIntentDirective('ui_only');
    expect(d).toMatch(/Do NOT invent an API route, a fake fetch, or a setTimeout pretending to save/i);
    expect(d).toMatch(/real contact details/i);
  });

  it('requires a committed write, not an optimistic one, when storing', () => {
    const d = dataIntentDirective('database');
    expect(d).toMatch(/Validate on the server/i);
    expect(d).toMatch(/A form that reports success on a failed insert/i);
    expect(d).toMatch(/Do not respond optimistically/i);
  });

  it('adds the review page only for the admin mode', () => {
    expect(dataIntentDirective('database_admin')).toMatch(/private admin page/i);
    expect(dataIntentDirective('database')).not.toMatch(/private admin page/i);
  });
});
