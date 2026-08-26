// Expanding a thin request into something specific enough to build well.
//
// Two failure modes matter more than everything else here: paying for a model
// call on a prompt that was already detailed, and an "expansion" that invents
// features the user never asked for.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { scoreBriefThinness, expandBrief, renderExpandedBrief } from './brief-expander.js';
import * as openrouter from '../openrouter.client.js';

const CONFIG = { apiKey: 'k', model: 'm', timeoutMs: 1000, appUrl: 'https://x.test' };
const LONG_BRIEF = 'a'.repeat(200);

describe('scoreBriefThinness', () => {
  it.each([
    'make me a 3D website',
    'a portfolio site',
    'build a landing page',
    'website for my business',
  ])('calls %s thin', (p) => {
    expect(scoreBriefThinness(p).thin).toBe(true);
  });

  it('leaves a short but densely specific brief alone', () => {
    // Short is not the same as vague. This names the audience, a section and a
    // mood — there is nothing left to work out.
    const p = 'Landing page for Kestrel carbon road bikes, aimed at weekend racers. Dark, minimal, with a pricing section.';
    expect(scoreBriefThinness(p).thin).toBe(false);
  });

  it('still expands a short prompt that names only one or two things', () => {
    // Naming an audience and a section is not yet a page — there is no subject,
    // no tone and no content.
    expect(scoreBriefThinness('a site for dentists with a pricing section').thin).toBe(true);
  });

  it('calls a long but contentless prompt thin', () => {
    // Length is not specificity either.
    const p = 'i want a website and it should be really nice and good and i think it would be great '
      + 'if it looked amazing and people liked it a lot when they came to visit it online yes';
    expect(scoreBriefThinness(p).thin).toBe(true);
  });

  it('reports the measures it judged on', () => {
    const s = scoreBriefThinness('a site for dentists with a pricing section');
    expect(s.words).toBeGreaterThan(0);
    expect(s.signals).toBeGreaterThan(0);
  });
});

describe('expandBrief', () => {
  // Created per test rather than shared through a typed variable: annotating a
  // spy erases its parameter types, and the inferred type is what lets
  // `mockResolvedValue` be checked at all.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never calls the model for a detailed prompt', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    // The thinness check is free and local precisely so a good prompt costs
    // nothing.
    const res = await expandBrief(
      'Landing page for Kestrel carbon road bikes, aimed at weekend racers. Dark, minimal, with a pricing section and testimonials.',
      CONFIG,
    );
    expect(res.brief).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('expands a thin prompt', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_BRIEF } as never);
    const res = await expandBrief('make me a 3D website', CONFIG);
    expect(res.brief).toBe(LONG_BRIEF);
  });

  it('tells the model to expand and never to add features', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_BRIEF } as never);
    await expandBrief('make me a 3D website', CONFIG);
    const call = spy.mock.calls[0]?.[0] as { systemPrompt: string };
    expect(call.systemPrompt).toMatch(/expand, never add/i);
    expect(call.systemPrompt).toMatch(/may NOT introduce a feature they did not ask for/i);
  });

  it('makes the 3D itself the priority on a 3D build', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    // A vague 3D request is the specific case that produces a meaningless
    // abstract shape.
    spy.mockResolvedValue({ text: LONG_BRIEF } as never);
    await expandBrief('make me a 3D website', CONFIG, undefined, { motionLevel: '3d' });
    const call = spy.mock.calls[0]?.[0] as { userPrompt: string };
    expect(call.userPrompt).toMatch(/name the object or scene/i);
  });

  it('builds the expansion around answers the user already gave', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_BRIEF } as never);
    await expandBrief('a website', CONFIG, undefined, { answersSuffix: '- Vibe -> Playful' });
    const call = spy.mock.calls[0]?.[0] as { userPrompt: string };
    expect(call.userPrompt).toContain('Playful');
    expect(call.userPrompt).toMatch(/treat them as decided/i);
  });

  it('fails open when the model call throws', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockRejectedValue(new Error('timeout'));
    const res = await expandBrief('make me a 3D website', CONFIG);
    expect(res.brief).toBeNull();
  });

  it('rejects an expansion too short to be a brief', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: 'A website.' } as never);
    expect((await expandBrief('a site', CONFIG)).brief).toBeNull();
  });

  it('strips a conversational preamble rather than discarding the brief', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: `Sure! Here is the brief: ${LONG_BRIEF}` } as never);
    const res = await expandBrief('a site', CONFIG);
    expect(res.brief).toBe(LONG_BRIEF);
  });
});

describe('renderExpandedBrief', () => {
  it('labels itself as an interpretation and yields to the user', () => {
    // The model has to know which half is the user's actual words, so that
    // where they disagree the user wins.
    const out = renderExpandedBrief('Some brief.');
    expect(out).toMatch(/Interpreted brief/i);
    expect(out).toMatch(/the user wins/i);
  });
});
