// Where the scroll-video hero's SOURCE STILL comes from — the resolution order,
// as a pure decision so it is provable without docker, redis, fal or Unsplash.
//
// Three sources, and the order between them is a product decision, not an
// implementation detail:
//
//   1. THE USER'S ATTACHMENT always wins. They already told us what to show;
//      generating an alternative or offering them four stock photos instead
//      would be ignoring the only unambiguous signal in the whole request.
//   2. A GENERATED KEYFRAME, when image generation is on AND the planner
//      produced a photographic brief. This is the A1 change: a brief asking for
//      "Mercedes S-Class interior at dusk" gets that image made, instead of
//      Unsplash returning a daylight A-Class.
//   3. UNSPLASH CANDIDATES + the image-choice question — the pre-existing path,
//      unchanged, and still the fallback for every degraded case.
//
// THE QUESTION RULE, which is the subtle half: the image-choice question exists
// because a stock search returns four plausible-but-different photographs and
// only the user can say which is right. Generation returns ONE image made to the
// brief — there is nothing to choose between. So the question is SKIPPED on the
// generated path rather than being shown four fabricated "candidates", which
// would be a lie about what the pipeline did and would cost four times the money
// to make honest.
//
// PURE: no I/O, no clock, no randomness. Never throws.

/** Which of the three sources this generation should use. */
export type HeroImageSource = 'attachment' | 'generated' | 'unsplash';

export interface HeroImageSourceInput {
  /**
   * True only when the caller has an image attachment it can actually use —
   * present, image/*, within the size cap, and readable. A failed read must
   * report FALSE here so the fallback chain still runs.
   */
  hasUsableAttachment: boolean;
  /** config.media.imageEnabled — FAL_IMAGE_ENABLED + a fal key + the master switch. */
  imageGenEnabled: boolean;
  /** MediaIntent.imagePrompt — the photographic brief. Empty ⇒ nothing to generate from. */
  imagePrompt: string;
}

export interface HeroImageSourcePlan {
  source: HeroImageSource;
  /**
   * Whether to run the blocking 4-candidate image-choice question. TRUE only on
   * the Unsplash path — see THE QUESTION RULE above.
   */
  askImageChoice: boolean;
  /** Why, in one clause. Logged; never shown to the user or a model. */
  reason: string;
}

/** Trim anything, tolerating a non-string (never throws). */
function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Decide the hero still's source. See the module header for the reasoning behind
 * each clause.
 *
 * The caller may legitimately call this TWICE in one generation: once as
 * written, and again with `imageGenEnabled: false` after a generation attempt
 * failed, which re-derives the Unsplash path INCLUDING its question. That is the
 * degradation contract — a failed fal image must land on the full stock path, not
 * on a stock path with the question silently suppressed.
 */
export function planHeroImageSource(input: HeroImageSourceInput): HeroImageSourcePlan {
  if (typeof input !== 'object' || input === null) {
    return {
      source: 'unsplash',
      askImageChoice: true,
      reason: 'malformed input — degraded to the stock path',
    };
  }

  if (input.hasUsableAttachment === true) {
    return {
      source: 'attachment',
      askImageChoice: false,
      reason: 'the user attached an image — their own picture always wins',
    };
  }

  const imagePrompt = trimmedString(input.imagePrompt);
  if (input.imageGenEnabled === true && imagePrompt.length > 0) {
    return {
      source: 'generated',
      askImageChoice: false,
      reason: 'a photographic brief exists and image generation is enabled',
    };
  }

  return {
    source: 'unsplash',
    askImageChoice: true,
    reason:
      input.imageGenEnabled === true
        ? 'image generation is enabled but the planner produced no photographic brief'
        : 'image generation is disabled',
  };
}
