// The post-build catch for a form the model added on its own initiative into a
// workspace with nowhere to put the data.
//
// The scan has to be conservative: a false positive spends a whole audit turn
// re-examining a form that was fine.

import { describe, it, expect, vi } from 'vitest';
import {
  parseDeadFormScan,
  renderDeadFormAudit,
  collectDeadFormAudit,
  deadFormScanScript,
} from './dead-form-audit.js';

const SEP = '@@FORM@@';

function scan(parts: { forms?: string; tables?: string; actions?: string }): string {
  return [
    `${SEP}forms\n${parts.forms ?? ''}`,
    `${SEP}tables\n${parts.tables ?? ''}`,
    `${SEP}actions\n${parts.actions ?? ''}`,
  ].join('\n');
}

describe('parseDeadFormScan', () => {
  it('flags a form in a workspace with no persistence at all', () => {
    const f = parseDeadFormScan(scan({ forms: 'app/contact/page.tsx' }));
    expect(f.found).toBe(true);
    expect(f.files).toEqual(['app/contact/page.tsx']);
  });

  it('leaves a project alone once a table is declared', () => {
    // Deciding whether one PARTICULAR form is wired needs the submit handler
    // followed; guessing wrong is worse than the audit's own generic advice.
    expect(
      parseDeadFormScan(scan({ forms: 'app/contact/page.tsx', tables: 'lib/db/schema.ts' })).found,
    ).toBe(false);
  });

  it('accepts a server action as somewhere for the data to go', () => {
    expect(
      parseDeadFormScan(scan({ forms: 'app/contact/page.tsx', actions: 'app/actions.ts' })).found,
    ).toBe(false);
  });

  it('says nothing when there is no form', () => {
    expect(parseDeadFormScan(scan({ tables: 'lib/db/schema.ts' })).found).toBe(false);
    expect(parseDeadFormScan(scan({})).found).toBe(false);
  });

  it('says nothing when the scan could not run', () => {
    expect(parseDeadFormScan('').found).toBe(false);
    expect(parseDeadFormScan('command not found').found).toBe(false);
  });

  it('caps the files it names', () => {
    const many = Array.from({ length: 10 }, (_, i) => `app/p${i}/page.tsx`).join('\n');
    expect(parseDeadFormScan(scan({ forms: many })).files).toHaveLength(3);
  });
});

describe('renderDeadFormAudit', () => {
  it('renders nothing for a clean finding', () => {
    expect(renderDeadFormAudit({ found: false, files: [] })).toBe('');
  });

  it('demands honesty rather than ordering a database', () => {
    // Adding one unasked changes the shape of the project on a guess. What the
    // model must not do is keep pretending.
    const out = renderDeadFormAudit({ found: true, files: ['app/contact/page.tsx'] });
    expect(out).toMatch(/no fake `fetch`, no `setTimeout` standing in for a save/i);
    expect(out).toMatch(/Never invent a backend to look finished/i);
  });

  it('points the model at the answer the user was already asked for', () => {
    // The host detects this and asks directly, so the instruction must not tell
    // the model to raise the question itself — the gate that would have read
    // its question file has already run by this point, so it would be written
    // and never seen.
    const out = renderDeadFormAudit({ found: true, files: ['app/contact/page.tsx'] });
    expect(out).toMatch(/USER PREFERENCES block above/i);
    expect(out).not.toContain('.vessel/questions.json');
  });

  it('defaults to the honest non-storing behaviour when no answer arrived', () => {
    const out = renderDeadFormAudit({ found: true, files: ['a.tsx'] });
    expect(out).toMatch(/If no answer is present, treat it as the second case/i);
  });

  it('names the files so the model does not have to go looking', () => {
    expect(renderDeadFormAudit({ found: true, files: ['a.tsx', 'b.tsx'] })).toContain('a.tsx, b.tsx');
  });
});

describe('collectDeadFormAudit', () => {
  it('scopes the scan to the workspace it was given', async () => {
    const calls: string[] = [];
    await collectDeadFormAudit(async (cmd: string) => {
      calls.push(cmd);
      return scan({});
    }, '/app/website');
    expect(calls[0]).toContain('"/app/website"');
  });

  it('returns nothing rather than throwing when the exec fails', async () => {
    expect(await collectDeadFormAudit(vi.fn().mockRejectedValue(new Error('gone')), '/app')).toBe('');
  });

  it('does not mistake a useForm import for a form element', () => {
    // react-hook-form is imported all over a project that has no <form> at all.
    expect(deadFormScanScript('/app')).toContain("'<form'");
  });
});
