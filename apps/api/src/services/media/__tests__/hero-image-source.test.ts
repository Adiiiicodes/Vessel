// The hero-still resolution order (A1) — pure, so the product decision is
// pinned here rather than inferred from pipeline.service.ts.
//
// The expensive failures this guards:
//  1. Generating an image when the user ALREADY attached one — ignoring the only
//     unambiguous signal in the request, and paying for it.
//  2. Showing the 4-candidate image-choice question on the GENERATED path. There
//     is one image, made to the brief; four "candidates" would have to be
//     fabricated, which is both a lie and 4x the spend.
//  3. Suppressing the question on the UNSPLASH path. That is the pre-existing
//     flow and a stock search genuinely does need the user to pick.

import { describe, it, expect } from 'vitest';
import { planHeroImageSource, type HeroImageSourceInput } from '../hero-image-source.js';

const BRIEF =
  'The illuminated dashboard of an S-Class at dusk, 24mm wide, warm amber ambient light; ' +
  'keep the centre third of the frame clear and uncluttered so a headline can be overlaid.';

/** Generation is on and there is a brief — the new happy path. */
const GENERATE: HeroImageSourceInput = {
  hasUsableAttachment: false,
  imageGenEnabled: true,
  imagePrompt: BRIEF,
};

describe('planHeroImageSource()', () => {
  it('lets the user attachment win over everything else', () => {
    // Generation is enabled and a brief exists — the attachment still wins.
    const plan = planHeroImageSource({ ...GENERATE, hasUsableAttachment: true });
    expect(plan.source).toBe('attachment');
    expect(plan.askImageChoice).toBe(false);
    expect(plan.reason).toContain('attached');
  });

  it('generates when generation is enabled and a photographic brief exists', () => {
    const plan = planHeroImageSource(GENERATE);
    expect(plan.source).toBe('generated');
    // THE PRODUCT DECISION: one image made to the brief ⇒ nothing to choose.
    expect(plan.askImageChoice).toBe(false);
  });

  it('falls back to Unsplash WITH the question when generation is disabled', () => {
    const plan = planHeroImageSource({ ...GENERATE, imageGenEnabled: false });
    expect(plan.source).toBe('unsplash');
    // The pre-existing flow, untouched — this is the regression that would be
    // invisible in a build and only visible as a missing question.
    expect(plan.askImageChoice).toBe(true);
  });

  it('falls back to Unsplash when the planner produced no brief', () => {
    for (const imagePrompt of ['', '   ', undefined as unknown as string, 7 as unknown as string]) {
      const plan = planHeroImageSource({ ...GENERATE, imagePrompt });
      expect(plan.source).toBe('unsplash');
      expect(plan.askImageChoice).toBe(true);
    }
  });

  it('re-planning with generation off is what restores the degraded path', () => {
    // The caller calls this a second time after a failed fal image, and this is
    // the property that makes that safe: the question comes back.
    const plan = planHeroImageSource({
      hasUsableAttachment: false,
      imageGenEnabled: false,
      imagePrompt: '',
    });
    expect(plan.source).toBe('unsplash');
    expect(plan.askImageChoice).toBe(true);
    expect(plan.reason).toContain('disabled');
  });

  it('never asks the question on a non-Unsplash source, and always asks on Unsplash', () => {
    const inputs: HeroImageSourceInput[] = [
      { hasUsableAttachment: true, imageGenEnabled: true, imagePrompt: BRIEF },
      { hasUsableAttachment: true, imageGenEnabled: false, imagePrompt: '' },
      { hasUsableAttachment: false, imageGenEnabled: true, imagePrompt: BRIEF },
      { hasUsableAttachment: false, imageGenEnabled: true, imagePrompt: '' },
      { hasUsableAttachment: false, imageGenEnabled: false, imagePrompt: BRIEF },
    ];
    for (const input of inputs) {
      const plan = planHeroImageSource(input);
      expect(plan.askImageChoice).toBe(plan.source === 'unsplash');
    }
  });

  it('is total over the 2x2x2 matrix and never invents a fourth source', () => {
    for (const hasUsableAttachment of [false, true]) {
      for (const imageGenEnabled of [false, true]) {
        for (const imagePrompt of ['', BRIEF]) {
          const plan = planHeroImageSource({ hasUsableAttachment, imageGenEnabled, imagePrompt });
          expect(['attachment', 'generated', 'unsplash']).toContain(plan.source);
          if (hasUsableAttachment) expect(plan.source).toBe('attachment');
          else if (imageGenEnabled && imagePrompt !== '') expect(plan.source).toBe('generated');
          else expect(plan.source).toBe('unsplash');
        }
      }
    }
  });

  it('degrades to the stock path for a malformed input rather than throwing', () => {
    const plan = planHeroImageSource(undefined as unknown as HeroImageSourceInput);
    expect(plan.source).toBe('unsplash');
    expect(plan.askImageChoice).toBe(true);
  });

  it('treats a truthy-but-not-true flag as false (no accidental spend)', () => {
    const plan = planHeroImageSource({
      hasUsableAttachment: 'yes' as unknown as boolean,
      imageGenEnabled: 1 as unknown as boolean,
      imagePrompt: BRIEF,
    });
    expect(plan.source).toBe('unsplash');
  });
});
