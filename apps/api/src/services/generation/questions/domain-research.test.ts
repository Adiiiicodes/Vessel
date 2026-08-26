// Domain research grounds a thin brief in real domain facts. Same failure
// modes matter as brief-expander.ts, plus one more: this feature ships OFF by
// default, and "off" has to mean truly free — no scoring, no model call.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { researchDomain, renderDomainResearch } from './domain-research.js';
import * as openrouter from '../openrouter.client.js';
import { OpenRouterError } from '../openrouter.client.js';

const BASE_CONFIG = { apiKey: 'k', model: 'm', timeoutMs: 1000, appUrl: 'https://x.test', enabled: true };
const DISABLED_CONFIG = { ...BASE_CONFIG, enabled: false };
const LONG_RESEARCH = 'a'.repeat(150);

const THIN_PROMPT = 'a site for dentists';
const DETAILED_PROMPT =
  'Landing page for Kestrel carbon road bikes, aimed at weekend racers. Dark, minimal, ' +
  'with a pricing section and testimonials.';

describe('researchDomain', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips entirely when the flag is off, without calling the model', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    const res = await researchDomain(THIN_PROMPT, DISABLED_CONFIG);
    expect(res).toEqual({ research: null, thinness: null });
    expect(spy).not.toHaveBeenCalled();
  });

  it('never calls the model for a detailed prompt, even when enabled', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    const res = await researchDomain(DETAILED_PROMPT, BASE_CONFIG);
    expect(res.research).toBeNull();
    expect(res.thinness).not.toBeNull();
    expect(res.thinness!.thin).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('calls the model for a thin prompt when enabled', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    const res = await researchDomain(THIN_PROMPT, BASE_CONFIG);
    expect(res.research).toBe(LONG_RESEARCH);
    expect(res.thinness?.thin).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('uses a distinct caller string for usage attribution', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    await researchDomain(THIN_PROMPT, BASE_CONFIG);
    const call = spy.mock.calls[0]?.[0] as { caller: string };
    expect(call.caller).toBe('astra_domain_research');
  });

  it('tells the model to describe the domain and never add features (EXPAND-NEVER-ADD)', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    await researchDomain(THIN_PROMPT, BASE_CONFIG);
    const call = spy.mock.calls[0]?.[0] as { systemPrompt: string };
    expect(call.systemPrompt).toMatch(/describe the domain, never add to the brief/i);
    expect(call.systemPrompt).toMatch(/may NOT invent a feature, section, or claim/i);
    expect(call.systemPrompt).toMatch(/this is RESEARCH, not a spec/i);
  });

  it('asks for terminology, real sections, audience evaluation, and proof points', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    await researchDomain(THIN_PROMPT, BASE_CONFIG);
    const call = spy.mock.calls[0]?.[0] as { systemPrompt: string };
    expect(call.systemPrompt).toMatch(/TERMINOLOGY/);
    expect(call.systemPrompt).toMatch(/SECTIONS a credible site/);
    expect(call.systemPrompt).toMatch(/AUDIENCE is evaluating/);
    expect(call.systemPrompt).toMatch(/CLAIMS and PROOF POINTS/);
  });

  it('forbids inventing facts about the specific business, only the domain\'s norms', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    await researchDomain(THIN_PROMPT, BASE_CONFIG);
    const call = spy.mock.calls[0]?.[0] as { systemPrompt: string };
    expect(call.systemPrompt).toMatch(/Do not invent facts about THIS specific business/);
  });

  it('builds the research around answers the user already gave', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    await researchDomain(THIN_PROMPT, BASE_CONFIG, undefined, { answersSuffix: '- Vibe -> Playful' });
    const call = spy.mock.calls[0]?.[0] as { userPrompt: string };
    expect(call.userPrompt).toContain('Playful');
    expect(call.userPrompt).toMatch(/already answered these/i);
  });

  it('mentions domain-specific 3D conventions only for a 3D build, and stays cautious about it', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    await researchDomain(THIN_PROMPT, BASE_CONFIG, undefined, { motionLevel: '3d' });
    const call = spy.mock.calls[0]?.[0] as { userPrompt: string };
    expect(call.userPrompt).toMatch(/3D experience/);
    expect(call.userPrompt).toMatch(/genuine convention of the domain/);
  });

  it('says nothing extra about 3D for a non-3D build', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    await researchDomain(THIN_PROMPT, BASE_CONFIG, undefined, { motionLevel: 'animated' });
    const call = spy.mock.calls[0]?.[0] as { userPrompt: string };
    expect(call.userPrompt).not.toMatch(/3D experience/);
  });

  it('fails open when the model call throws', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockRejectedValue(new OpenRouterError('timeout', 504, 'timed out'));
    const res = await researchDomain(THIN_PROMPT, BASE_CONFIG);
    expect(res.research).toBeNull();
    // The thinness verdict is still reported even on failure — only the model output is lost.
    expect(res.thinness?.thin).toBe(true);
  });

  it('fails open on a generic network/parse error too', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockRejectedValue(new Error('boom'));
    const res = await researchDomain(THIN_PROMPT, BASE_CONFIG);
    expect(res.research).toBeNull();
  });

  it('rejects research too short to be usable', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: 'Dentists like clean sites.' } as never);
    const res = await researchDomain(THIN_PROMPT, BASE_CONFIG);
    expect(res.research).toBeNull();
  });

  it('strips a conversational preamble rather than discarding usable research', async () => {
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: `Sure! Here is the research: ${LONG_RESEARCH}` } as never);
    const res = await researchDomain(THIN_PROMPT, BASE_CONFIG);
    expect(res.research).toBe(LONG_RESEARCH);
  });

  it('passes the request through the shared thinness heuristic, not a second one', async () => {
    // Same fixtures brief-expander.test.ts uses to prove scoreBriefThinness's
    // verdict — if domain-research reimplemented its own heuristic, these could
    // disagree with brief-expander's without either suite noticing.
    const spy = vi.spyOn(openrouter, 'chatCompletions');
    spy.mockResolvedValue({ text: LONG_RESEARCH } as never);
    const densePrompt =
      'Landing page for Kestrel carbon road bikes, aimed at weekend racers. Dark, minimal, with a pricing section.';
    const res = await researchDomain(densePrompt, BASE_CONFIG);
    expect(res.thinness?.thin).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('renderDomainResearch', () => {
  it('labels itself as background context, not instructions, and yields to the user', () => {
    const out = renderDomainResearch('Dental patients look for licensing and same-day availability.');
    expect(out).toMatch(/Domain background/i);
    expect(out).toMatch(/NOT instructions/);
    expect(out).toMatch(/the user wins/i);
    expect(out).toContain('Dental patients look for licensing and same-day availability.');
  });
});
