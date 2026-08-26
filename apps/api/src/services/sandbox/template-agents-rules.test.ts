/**
 * The template `AGENTS.md` files are the single biggest lever on generated-app quality —
 * they are the standing instructions every Astra turn reads. A functional test of a shipped
 * generated app (p5-admin-panel run-001) root-caused six defect CLASSES, each of which is now
 * an imperative rule in the templates. These tests pin those rules so a future edit cannot
 * quietly drop one: the rules are content, and content regressions are invisible to `tsc`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEMPLATES_ROOT } from '../../test-helpers/paths.js';

const TEMPLATES = TEMPLATES_ROOT;
const agentsFor = (template: string): string =>
  readFileSync(join(TEMPLATES, template, 'AGENTS.md'), 'utf8');

/**
 * Collapse the markdown hard-wraps so an assertion pins the WORDS of a rule, not the column
 * at which the prose happens to wrap. Re-flowing a paragraph must not fail these tests.
 */
const flat = (template: string): string => agentsFor(template).replace(/\s+/g, ' ');

/** Rules that apply to every web template, not just the database tier. */
const GENERAL_TEMPLATES = ['web-blank', 'web-crud-db', 'web-dashboard', 'web-experience'];

describe('web-crud-db AGENTS.md carries all eight production-testing rules', () => {
  const agents = flat('web-crud-db');

  it('has the dedicated correctness section', () => {
    expect(agents).toContain('## Correctness rules from production testing (NON-NEGOTIABLE)');
  });

  it('rule 1 — dates/times are typed columns and typed inputs', () => {
    expect(agents).toMatch(/never `text\('date'\)` \/ `text\('time'\)`/);
    expect(agents).toContain("timestamp('starts_at', { withTimezone: true })");
    expect(agents).toContain('<Input type="date"');
    expect(agents).toContain('<Input type="time"');
    expect(agents).toContain('<Input type="datetime-local"');
    expect(agents).toContain('the picker never opens');
  });

  it('rule 2 — a booking/reservation row carries its own WHEN column', () => {
    expect(agents).toMatch(/MUST carry its own WHEN column/);
    expect(agents).toContain('scheduledFor');
    expect(agents).toContain('has no time model');
  });

  it('rule 3 — imports verified, and notFound()/redirect() never inside try', () => {
    expect(agents).toMatch(/NEVER call `notFound\(\)` \/ `redirect\(\)` inside `try`/);
    expect(agents).toContain('every identifier it uses is imported');
    expect(agents).toContain('throwing a control-flow signal');
    expect(agents).toContain('OUTSIDE the try');
  });

  it('rule 4 — prop threading: price vs title', () => {
    expect(agents).toContain('Thread the RIGHT prop');
    expect(agents).toContain('$Wheel Throwing 101');
    expect(agents).toMatch(/props interface does not name the field/);
  });

  it('rule 5 — error hygiene: never return err.message to the client', () => {
    expect(agents).toContain('never return `err.message` to the client');
    expect(agents).toMatch(/raw SQL and connection detail/);
    expect(agents).toContain('Could not save your booking. Please try again.');
  });

  it('rule 6 — capacity via aggregate count plus a transaction or constraint', () => {
    expect(agents).toContain('oversell race');
    expect(agents).toContain('db.transaction(');
    expect(agents).toContain('select({ n: count() })');
    expect(agents).toContain('.onConflictDoNothing()');
  });

  it('rule 7 — seeded admin credentials in README behind a guarded seed route', () => {
    expect(agents).toMatch(/Ship the seeded credentials — README \+ a guarded seed route/);
    expect(agents).toContain('ADMIN_EMAIL');
    expect(agents).toContain('`README.md`');
    expect(agents).toContain("export const dynamic = 'force-dynamic'");
  });

  it('rule 8 — never ship a public unauthenticated debug/diagnostics route', () => {
    expect(agents).toMatch(/Never ship a public, unauthenticated debug\/diagnostics route/);
    expect(agents).toContain('/debug');
    expect(agents).toMatch(/database connection state, row counts/);
    expect(agents).toContain('requireSession()');
    expect(agents).toMatch(/never render `process\.env` values, connection strings/);
  });

  it('rule 9 — clause-by-clause self-check before declaring done', () => {
    expect(agents).toContain('re-read the brief CLAUSE BY CLAUSE');
    expect(agents).toContain('MISSING FEATURE');
    expect(agents).toContain('proves nothing about whether you built what was asked');
  });
});

describe.each(GENERAL_TEMPLATES)('%s AGENTS.md carries the generalisable rules', (template) => {
  const agents = flat(template);

  it('has the correctness section', () => {
    expect(agents).toContain('## Correctness rules from production testing (NON-NEGOTIABLE)');
  });

  it('imports are verified and notFound()/redirect() stay out of try', () => {
    expect(agents).toMatch(/NEVER call `notFound\(\)` \/ `redirect\(\)` inside `try`/);
    expect(agents).toContain('throwing a control-flow signal');
  });

  it('props are threaded, not improvised from scope', () => {
    expect(agents).toContain('Thread the RIGHT prop');
    expect(agents).toMatch(/nearest variable in scope|nearest prop in scope/);
  });

  it('errors are logged server-side and never painted raw into the UI', () => {
    expect(agents).toMatch(/err\.message/);
    expect(agents).toContain("console.error('[");
  });

  it('the brief is re-read clause by clause before done', () => {
    expect(agents).toContain('CLAUSE BY CLAUSE');
    expect(agents).toContain('MISSING FEATURE');
  });

  it('never ships a public, unauthenticated debug/diagnostics route', () => {
    expect(agents).toMatch(/Never ship a public, unauthenticated debug\/diagnostics route/);
    expect(agents).toContain('/debug');
    expect(agents).toMatch(/never render `process\.env` values, connection strings/);
  });
});

describe('mobile templates are deliberately untouched by the web rules', () => {
  it.each(['mobile-expo', 'mobile-backend'])('%s has no web correctness section', (template) => {
    expect(agentsFor(template)).not.toContain('## Correctness rules from production testing');
  });
});
