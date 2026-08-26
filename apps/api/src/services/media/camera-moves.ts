// Closed camera-move vocabulary for the scroll-video hero (A2).
//
// WHY THIS EXISTS: the motion prompt handed to the image-to-video model used to
// be freeform text invented by the classifier LLM on every generation, so the
// camera move was re-derived from scratch each time and its quality varied with
// the classifier's mood. The competitive teardown found the opposite discipline:
// a small PUBLISHED table of named moves mapped to business type, with one
// canonical prompt fragment per move. That is what this module is.
//
// PURE — no I/O, no clock, no randomness, no config. Same contract as
// sandbox/scene-catalog.ts, and for the same reason: a deterministic decision is
// testable, reviewable and cheap, and it means two identical briefs get the same
// film rather than two different ones.
//
// The LLM still owns `subject` and `imagePrompt` (media-plan.ts) — the taste
// judgements only a language model can make. It no longer owns the CAMERA.

/**
 * The vocabulary. Deliberately small and closed: six moves cover every business
 * type in the reference table, and a seventh would mostly be a synonym.
 */
export type CameraMove =
  | 'turntable'
  | 'fly-through'
  | 'reveal-explode'
  | 'orbit'
  | 'abstract-morph'
  | 'dolly-in';

/**
 * Appended to EVERY move fragment.
 *
 * Non-negotiable for this pipeline: the clip is sliced into ~120 frames and
 * scrubbed by scroll position, so a cut mid-clip reads as the page tearing, and
 * burnt-in text or a hallucinated logo is unremovable from the finished site.
 * This is the single most load-bearing sentence in the file, which is why it is
 * one constant rather than six copies.
 *
 * Three further properties the SCRUB depends on, added after the first live
 * films came back weak. Do not "simplify" any of them away:
 *
 * | Clause | The failure it prevents |
 * | --- | --- |
 * | CONSTANT SPEED, no ramp | `ScrollVideoFrames` maps scroll to frame LINEARLY (`frame[round(progress × (N-1))]`), so an ease baked into the clip becomes a screenful of DEAD SCROLL at the top and at the bottom of the page. |
 * | Locked-off, no handheld | Scrubbing samples the clip frame by frame; jitter that is invisible at 24fps playback becomes visible juddering when the reader scrolls slowly. |
 * | Composed final frame | With `ScrollVideoBackground` the last frame is what the reader RESTS ON at the bottom of the page, behind the footer — it must not be a motion-blurred half-state. |
 */
export const NO_CUTS_CLAUSE =
  'one continuous shot, no cuts, no scene change, no new subject, no text or logos; ' +
  'CONSTANT SPEED from the first frame to the last with no ease-in, no ease-out, no pause and ' +
  'no speed ramp; locked-off and tripod-steady with no handheld shake and no rolling-shutter ' +
  'wobble; the final frame must be a composed, in-focus shot, not a blur or a half-way state';

/**
 * The canonical prompt fragment per move, written FOR AN IMAGE-TO-VIDEO MODEL:
 * present tense, one sentence, camera-first, and phrased so the opening frame is
 * the supplied still (which it literally is — the model is handed our keyframe).
 *
 * EVERY fragment states a DISTANCE, not a speed. The clip is a few seconds
 * (`SCROLL_VIDEO_DURATION_SECONDS`) stretched across the entire document scroll,
 * so "slow"/"gentle"/"unhurried" — which is what five of these six used to say —
 * means the last frame is nearly identical to the first and the reader scrolls a
 * whole page to watch nothing happen. `turntable` was the only one that got this
 * right ("exactly one complete revolution") and it is the template for the rest:
 * a video model honours "one full revolution" or "ends twice as close" far more
 * reliably than it honours an adverb, and displacement is the only property that
 * matters when the SCROLL — not the clock — is what plays the clip.
 *
 * `{subject}` is substituted with the planner's subject, or elided when there is
 * none (a fragment that says "around the subject" reads fine on its own and is
 * far safer than injecting an empty string mid-sentence).
 */
const MOVE_FRAGMENTS: Readonly<Record<CameraMove, string>> = Object.freeze({
  turntable:
    'seamless 360-degree turntable rotation around {subject}, completing exactly one full revolution from the first frame to the last, the subject staying the same size and fully in frame throughout, studio-steady camera',
  'fly-through':
    'continuous forward camera move that travels INTO {subject}: the camera starts outside, passes fully through the entrance about halfway through the clip, and ends deep inside with the exterior no longer visible, strong parallax between foreground and background, the camera never stops, slows or reverses',
  'reveal-explode':
    'the elements of {subject} separate and drift outward until they are clearly apart and the interior is fully revealed by the final frame, floating steadily and evenly the whole way, no reassembly, no return',
  orbit:
    'cinematic orbit around {subject}, the camera travelling a continuous 90-degree arc to one side at a constant speed, arriving at a clearly different angle by the final frame, the subject staying centred, gentle parallax against the background',
  'abstract-morph':
    'liquid-metal and glass forms drifting and rotating around {subject}, travelling far enough that the final frame shares no shape with the first, soft volumetric light, continuous and even throughout',
  'dolly-in':
    'cinematic dolly-in toward {subject}, a single continuous push that brings the camera roughly twice as close by the final frame so the subject clearly fills more of the frame, steady and level, shallow depth of field',
});

/** The move used when nothing in the brief matches — see pickCameraMove. */
export const DEFAULT_CAMERA_MOVE: CameraMove = 'dolly-in';

/**
 * The business-type → move table, ported from the published reference vocabulary
 * (product launch → turntable, real estate/architecture → fly-through, agency /
 * personal brand → abstract morph, fitness / events / travel → sweeping orbit,
 * component-led products → reveal/explode) with a slow dolly-in as the default.
 *
 * ORDER IS SIGNIFICANT and is the tie-break: a brief matching two families
 * equally ("a restaurant interior") resolves to whichever rule appears FIRST,
 * so the ordering is the priority ranking and moving a row changes behaviour.
 */
interface MoveRule {
  move: CameraMove;
  /** Lowercase substrings matched against `prompt + ' ' + subject`. */
  keywords: readonly string[];
  /** Human-readable justification, surfaced in the return value and the logs. */
  rationale: string;
}

const RULES: readonly MoveRule[] = Object.freeze([
  {
    move: 'turntable',
    keywords: Object.freeze([
      'product launch',
      'new product',
      'sneaker',
      'shoe',
      'watch',
      'jewelry',
      'jewellery',
      'perfume',
      'fragrance',
      'bottle',
      'can of',
      'packaging',
      'headphone',
      'earbud',
      'handbag',
      'furniture',
      'ceramic',
      'cosmetic',
      'skincare',
      'coffee',
      'espresso',
      'roastery',
      'restaurant',
      'bakery',
      'patisserie',
      'dessert',
      'cocktail',
      'pizza',
      'burger',
      'sushi',
      'chocolate',
      'wine',
      'whisky',
      'brewery',
    ]),
    rationale:
      'a single hero object (product or dish) is the subject — a full turntable shows every side of it',
  },
  {
    move: 'fly-through',
    keywords: Object.freeze([
      'real estate',
      'property',
      'realty',
      'apartment',
      'villa',
      'house',
      'interior',
      'architect',
      'architecture',
      'building',
      'construction',
      'contractor',
      'jobsite',
      'renovation',
      'hotel',
      'resort',
      'spa',
      'showroom',
      'warehouse',
      'factory',
      'workshop',
      'gallery',
      'museum',
      'venue',
      'coworking',
      'clinic',
      'salon',
    ]),
    rationale:
      'the subject is a space rather than an object — flying through it is what shows its depth',
  },
  {
    move: 'reveal-explode',
    keywords: Object.freeze([
      'components',
      'component',
      'assembly',
      'assemble',
      'modular',
      'teardown',
      'exploded',
      'unbox',
      'kit',
      'parts',
      'engine',
      'mechanism',
      'ingredients',
      'hardware',
      'circuit',
      'drone',
      'robot',
    ]),
    rationale:
      'the brief is about what the thing is MADE of — separating it in slow motion is the reveal',
  },
  {
    move: 'orbit',
    keywords: Object.freeze([
      'gym',
      'fitness',
      'workout',
      'athlete',
      'training',
      'crossfit',
      'yoga',
      'pilates',
      'dance',
      'dancer',
      'sport',
      'running',
      'cycling',
      'climbing',
      'surf',
      'ski',
      'car',
      'vehicle',
      'automotive',
      'motorcycle',
      'bike',
      'yacht',
      'boat',
      'aircraft',
      'travel',
      'tour',
      'trek',
      'safari',
      'expedition',
      'mountain',
      'beach',
      'landscape',
      'wedding',
      'festival',
      'concert',
      'event',
    ]),
    rationale:
      'a subject best read from every angle in motion — a steady arc keeps it centred while the world moves',
  },
  {
    move: 'abstract-morph',
    keywords: Object.freeze([
      'agency',
      'studio',
      'portfolio',
      'personal brand',
      'freelance',
      'branding',
      'creative director',
      'design consultancy',
      'saas',
      'platform',
      'software',
      'fintech',
      'crypto',
      'ai tool',
      'developer tool',
      'abstract',
      'liquid',
      'geometry',
      'geometric',
    ]),
    rationale:
      'there is no single photographable subject — an abstract morphing form is art direction rather than stock filler',
  },
]);

/** Trim anything, tolerating a non-string (never throws). */
function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** The result of the mapping — everything the caller and the logs need. */
export interface CameraMoveChoice {
  move: CameraMove;
  /** The full motion prompt to hand the image-to-video model. */
  motionPrompt: string;
  /** Why this move, in one clause. Logged, never sent to a model. */
  rationale: string;
  /**
   * True when the BRIEF described the shot itself rather than us inferring it
   * from the subject type.
   *
   * Load-bearing: a canned fragment is a good generic move but a poor
   * transcription of a specific request. "Starts outside the car and moves into
   * the cabin" became `fly-through`, whose fragment reads "forward flight
   * THROUGH the subject" — which a video model renders as sweeping PAST a car,
   * never entering it. When this is true the caller must prefer the brief's own
   * description (see `withNoCuts`) so the author's shot survives to the model.
   */
  explicit: boolean;
}

/**
 * Append the no-cuts guarantee to a caller-supplied motion description,
 * without duplicating it if the text already carries one.
 *
 * This is what lets an explicitly-described shot bypass the canned fragments
 * while keeping the one property every fragment must have: a single continuous
 * take, which is the whole premise of scroll-scrubbing the result.
 */
export function withNoCuts(description: string): string {
  const text = trimmedString(description);
  if (text === '') return '';
  if (/no cuts/i.test(text)) return text;
  return `${text.replace(/[.\s]+$/, '')}. ${NO_CUTS_CLAUSE}`;
}

/**
 * Compose the motion prompt for a move + subject. Exported so a caller that
 * already knows the move (e.g. a future per-page camera choice shared with the
 * WebGL scene) does not have to re-run the keyword mapping.
 *
 * The no-cuts clause is ALWAYS appended, which is the property the tests pin.
 */
export function renderMotionPrompt(move: CameraMove, subject: string): string {
  const fragment = MOVE_FRAGMENTS[move] ?? MOVE_FRAGMENTS[DEFAULT_CAMERA_MOVE];
  const cleanSubject = trimmedString(subject);
  const body = fragment.replace(
    '{subject}',
    // No subject is a real case (the classifier can answer "yes" with an empty
    // subject). "around the subject" is a coherent instruction; "around ," is not.
    cleanSubject.length > 0 ? cleanSubject : 'the subject',
  );
  return `${body}, ${NO_CUTS_CLAUSE}`;
}

/**
 * Map a build prompt + planned subject onto ONE camera move, deterministically.
 *
 * Scoring, not first-match: the number of DISTINCT keyword hits per rule, with
 * the rule order above as the tie-break. That makes "a landing page for our
 * modular drone kit — show the components" land on reveal-explode (3 hits)
 * rather than on whichever family happened to be checked first.
 *
 * Zero hits ⇒ DEFAULT_CAMERA_MOVE. A slow dolly-in is the move that flatters the
 * widest range of stills and is the safest thing to spend money on when the
 * brief does not say.
 *
 * Never throws — a non-string argument is treated as an empty one.
 */
/**
 * Camera motion the BRIEF asks for in so many words, keyed to the move that
 * delivers it. Checked before the business-type table because an author who
 * describes their shot has stated a requirement, not a hint: "the camera goes
 * from outside the car to inside" must not lose to `car` ⇒ orbit.
 *
 * Deliberately phrase-level, not word-level — "inside" alone is far too common
 * in ordinary marketing copy to mean a camera move.
 */
const EXPLICIT_MOVE_PHRASES: ReadonlyArray<readonly [CameraMove, readonly string[]]> = [
  [
    'fly-through',
    [
      'outside to inside',
      'exterior to interior',
      'from outside the',
      'goes inside',
      'go inside',
      'move inside',
      'moves inside',
      'push in through',
      'fly through',
      'fly-through',
      'travel through',
      'enter the',
      'walk through',
      'step inside',
      'into the cabin',
      'into the interior',
    ],
  ],
  ['turntable', ['spins around', 'rotates slowly', 'turntable', 'rotating platform', 'spin around']],
  ['orbit', ['orbit around', 'circles around', 'camera circles', 'arcs around', 'sweeps around']],
  ['reveal-explode', ['exploded view', 'parts separate', 'comes apart', 'breaks apart', 'disassembles']],
  ['abstract-morph', ['morphs into', 'melts into', 'transforms into', 'flows into']],
];

export function pickCameraMove(prompt: string, subject: string): CameraMoveChoice {
  const haystack = `${trimmedString(prompt)} ${trimmedString(subject)}`.toLowerCase();

  // An explicitly described shot outranks the business-type table entirely.
  for (const [move, phrases] of EXPLICIT_MOVE_PHRASES) {
    const hit = phrases.find((phrase) => haystack.includes(phrase));
    if (hit !== undefined) {
      return {
        move,
        motionPrompt: renderMotionPrompt(move, subject),
        rationale: `the brief describes this shot directly ("${hit}") — an explicit camera direction outranks the subject-type default`,
        explicit: true,
      };
    }
  }

  let best: MoveRule | null = null;
  let bestScore = 0;
  for (const rule of RULES) {
    let score = 0;
    for (const keyword of rule.keywords) {
      if (haystack.includes(keyword)) score += 1;
    }
    // STRICTLY greater: an equal score leaves the earlier rule in place, which
    // is what makes the table order the documented tie-break.
    if (score > bestScore) {
      best = rule;
      bestScore = score;
    }
  }

  const move = best?.move ?? DEFAULT_CAMERA_MOVE;
  return {
    move,
    motionPrompt: renderMotionPrompt(move, subject),
    rationale:
      best?.rationale ??
      'nothing in the brief named a camera-worthy family — a slow push flatters almost any still',
    explicit: false,
  };
}
