// Decide what to build before building it.
//
// The format contract is doing real work here: ONE turn has to serve two
// audiences — a few readable lines for the user, and the full decision record
// for the builder. The tests that matter most are the tolerant-parsing ones,
// because the cost of getting them wrong is the user's chat filling up with
// internal planning text, which is exactly what was asked not to happen.

import { describe, it, expect } from 'vitest';
import {
  renderPlanPrompt,
  parsePlanResponse,
  renderBuildAfterPlanPreamble,
  SUMMARY_MARKER,
  PLAN_MARKER,
} from './plan-phase.js';

describe('renderPlanPrompt', () => {
  it('makes the turn read-only', () => {
    // The plan agent is read-only in opencode, but the prompt must say so too —
    // a model that starts writing files during "planning" has skipped the step.
    expect(renderPlanPrompt('a bakery site')).toMatch(/do NOT create, edit or delete files/i);
  });

  it('carries the build request', () => {
    expect(renderPlanPrompt('a site for Kestrel carbon bikes')).toContain('Kestrel carbon bikes');
  });

  it('asks for decisions rather than options', () => {
    // The failure mode of a planning step is a model that restates the brief in
    // longer words, or offers three approaches and picks none.
    const p = renderPlanPrompt('x');
    expect(p).toMatch(/Do not offer options/i);
    expect(p).toMatch(/do not ask questions/i);
  });

  it('forces an explicit answer about where data goes', () => {
    // A form wired to nothing is the most common defect in this system.
    expect(renderPlanPrompt('x')).toMatch(/If nothing is stored, say so explicitly/i);
  });

  it('demands the 3D be concrete', () => {
    expect(renderPlanPrompt('x')).toMatch(/vague answer here reliably produces a meaningless abstract shape/i);
  });

  it('emits both markers so the response can be split', () => {
    const p = renderPlanPrompt('x');
    expect(p).toContain(SUMMARY_MARKER);
    expect(p).toContain(PLAN_MARKER);
  });

  it('tells the model the summary is non-technical', () => {
    // This half goes straight into a chat bubble the user reads.
    expect(renderPlanPrompt('x')).toMatch(/No technical terms, no file names, no framework names/i);
  });
});

describe('parsePlanResponse', () => {
  it('splits the two halves', () => {
    const res = parsePlanResponse(
      `${SUMMARY_MARKER}\nA one-page site for the bakery.\nThree sections.\n\n${PLAN_MARKER}\nRoutes: /\nSections: hero, range, visit\n`,
    );
    expect(res.summary).toBe('A one-page site for the bakery.\nThree sections.');
    expect(res.plan).toContain('Routes: /');
    expect(res.plan).not.toContain('A one-page site');
  });

  it('shows the user nothing when the model ignored the format', () => {
    // THE important case. Guessing which paragraph was "the summary" is how a
    // wall of internal planning text lands in the chat.
    const res = parsePlanResponse('I will build a bakery site with a hero and a footer and some other stuff.');
    expect(res.summary).toBeNull();
    expect(res.plan).toContain('bakery site');
  });

  it('keeps the whole response as the plan when markers are missing', () => {
    // The plan is the load-bearing half — the builder must still get it.
    const raw = 'Routes: /, /menu. Sections: ...';
    expect(parsePlanResponse(raw).plan).toBe(raw);
  });

  it('treats text before a lone plan marker as preamble, not a summary', () => {
    const res = parsePlanResponse(`Sure, here is my plan.\n${PLAN_MARKER}\nRoutes: /`);
    expect(res.summary).toBeNull();
    expect(res.plan).toBe('Routes: /');
  });

  it('handles a lone summary marker', () => {
    const res = parsePlanResponse(`${SUMMARY_MARKER}\nA short site.`);
    expect(res.summary).toBe('A short site.');
    expect(res.plan).toContain('A short site.');
  });

  it('ignores markers emitted in the wrong order', () => {
    // PLAN before SUMMARY is not the documented shape; splitting on it would
    // slice the plan in half and show the tail of it to the user.
    const res = parsePlanResponse(`${PLAN_MARKER}\nRoutes: /\n${SUMMARY_MARKER}\nA site.`);
    expect(res.plan).toContain('Routes: /');
  });

  it('caps a runaway summary by lines', () => {
    const many = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
    const res = parsePlanResponse(`${SUMMARY_MARKER}\n${many}\n${PLAN_MARKER}\nfull plan`);
    expect(res.summary!.split('\n').length).toBeLessThanOrEqual(8);
  });

  it('caps a runaway summary by length', () => {
    const long = 'x'.repeat(5_000);
    const res = parsePlanResponse(`${SUMMARY_MARKER}\n${long}\n${PLAN_MARKER}\nfull plan`);
    expect(res.summary!.length).toBeLessThanOrEqual(901);
  });

  it('strips markdown headings out of the summary', () => {
    // It renders in a chat bubble, not a document.
    const res = parsePlanResponse(`${SUMMARY_MARKER}\n## Overview\nA bakery site.\n${PLAN_MARKER}\nfull`);
    expect(res.summary).toBe('A bakery site.');
  });

  it('returns null summary for an empty one rather than an empty bubble', () => {
    const res = parsePlanResponse(`${SUMMARY_MARKER}\n\n   \n${PLAN_MARKER}\nfull plan`);
    expect(res.summary).toBeNull();
  });

  it('survives an empty response', () => {
    expect(parsePlanResponse('')).toEqual({ summary: null, plan: '' });
    expect(parsePlanResponse('   \n ')).toEqual({ summary: null, plan: '' });
  });
});

describe('renderBuildAfterPlanPreamble', () => {
  it('points at the plan without restating it', () => {
    // The plan is already the previous message in the same session; repeating it
    // would double its token cost.
    const p = renderBuildAfterPlanPreamble();
    expect(p).toMatch(/planned this in the previous message/i);
    expect(p.length).toBeLessThan(500);
  });

  it('forbids quietly building something else', () => {
    const p = renderBuildAfterPlanPreamble();
    expect(p).toMatch(/do not quietly build something else/i);
    expect(p).toMatch(/do not drop a section because it turned out to be work/i);
  });
});
