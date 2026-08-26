// Multi-beat camera choreography for the scroll-video hero.
//
// WHY THIS EXISTS: `camera-moves.ts` picks ONE move and describes it in one
// sentence — "a single continuous push", "one full revolution". Executed over a
// clip that is stretched across an entire page of scrolling, that reads exactly
// as it is: a car moving forward, and pretty much nothing else. The reader
// scrolls a whole document and watches one verb.
//
// A cinematic scroll film is a JOURNEY. It opens somewhere wide, it travels
// through the space, and it lands somewhere composed — three distinct things
// happening at three distinct depths, inside ONE unbroken take. That is what
// this module models: a small closed vocabulary of camera BEATS, and a renderer
// that welds 2-4 of them into a single continuous-take instruction.
//
// ## The constraint that shapes every fragment in here
//
// `ScrollVideoFrames` maps scroll to frame LINEARLY. There is no timeline, no
// playhead and no easing — frame index is a pure function of scroll position. So
// a clip that pauses between phases does not read as a dramatic beat, it reads
// as a screenful of DEAD SCROLL where the reader turns the wheel and the page
// does not move. Every fragment below is therefore phrased as a phase of
// CONTINUOUS travel at ONE CONSTANT SPEED. The camera may change direction
// between beats. It may never stop, slow, hold, hesitate or reset.
//
// This is also why each fragment states a DISPLACEMENT rather than an adverb —
// the hard-won lesson already recorded in `camera-moves.ts`. A video model
// honours "closing roughly half the distance" far more reliably than "slowly",
// and displacement is the only property that matters when the SCROLL, not the
// clock, is what plays the clip.
//
// PURE — no I/O, no clock, no randomness, no config. Same contract as
// `camera-moves.ts` and `sandbox/scene-catalog.ts`, for the same reason: a
// deterministic choreography is testable, reviewable, and means two identical
// briefs get the same film rather than two different ones.

import { NO_CUTS_CLAUSE, type CameraMove } from './camera-moves.js';

/**
 * One phase of the camera's journey.
 *
 * Deliberately small and closed. Nine beats cover every journey the reference
 * vocabulary describes, and a tenth would mostly be a synonym — but unlike the
 * six moves in `camera-moves.ts` these COMPOSE, so nine beats in sequences of
 * three already describe far more distinct films than six moves ever could.
 */
export type ShotBeat =
  | 'establish'
  | 'push-in'
  | 'pass-through'
  | 'arc-around'
  | 'sweep-past'
  | 'crane-up'
  | 'crane-down'
  | 'pull-back'
  | 'settle';

/**
 * Where a beat can sit in the arc.
 *
 * - `open` — states the geography. Only makes sense first.
 * - `travel` — crosses distance. The middle of any journey.
 * - `land` — arrives on a composed frame. Only makes sense last.
 *
 * This is what {@link normalizeBeats} validates against, and it is the reason a
 * classifier LLM can be handed the vocabulary without being able to produce a
 * film that ends mid-motion — the last frame is what the reader RESTS ON at the
 * bottom of the page, behind the footer.
 */
export type BeatRole = 'open' | 'travel' | 'land';

interface BeatSpec {
  role: BeatRole;
  /**
   * The instruction, written as a PHASE that continues from whatever came
   * before: verb-first, present tense, no leading subject, so the renderer can
   * splice it after "the camera" or after "without stopping it then".
   *
   * `{subject}` and `{environment}` are substituted by the renderer.
   */
  fragment: string;
}

/**
 * The vocabulary itself.
 *
 * Every `travel` fragment names something that must MEASURABLY CHANGE between
 * its first and last frame ("closing roughly half the distance", "the background
 * slides completely across", "nothing from the opening frame is still on
 * screen"). That is the only defence against a video model that renders an
 * eight-second clip in which the picture is essentially static — the failure
 * that makes a scroll film feel broken rather than slow.
 */
const BEATS: Readonly<Record<ShotBeat, BeatSpec>> = Object.freeze({
  establish: {
    role: 'open',
    fragment:
      'opens wide on {environment} with {subject} small in the frame and the near foreground ' +
      'clearly separated from the far background, already drifting forward from the very first frame',
  },
  'push-in': {
    role: 'travel',
    fragment:
      'drives forward toward {subject}, closing roughly half the remaining distance so it grows ' +
      'clearly larger in the frame, the foreground sliding out past the edges with strong parallax',
  },
  'pass-through': {
    role: 'travel',
    fragment:
      'carries straight on through the nearest opening in {environment} — a doorway, an archway, a gap ' +
      'between foreground objects — so that what filled the edges of the frame passes behind the camera ' +
      'and a new part of the space opens up ahead',
  },
  'arc-around': {
    role: 'travel',
    fragment:
      'swings laterally around {subject} through a clear 90-degree arc, holding it centred while the ' +
      'background slides all the way across the frame and the side that was hidden comes into view',
  },
  'sweep-past': {
    role: 'travel',
    fragment:
      'tracks sideways across {environment}, the near foreground streaking past close to the lens while ' +
      'the far background barely shifts, travelling far enough that nothing visible in the opening frame ' +
      'is still on screen',
  },
  'crane-up': {
    role: 'travel',
    fragment:
      'rises up and over {subject}, gaining enough height that the ground plane opens out below and the ' +
      'horizon drops toward the bottom of the frame',
  },
  'crane-down': {
    role: 'travel',
    fragment:
      'descends toward {subject} from above, the ground rising to meet the frame until the subject sits ' +
      'level with the lens',
  },
  'pull-back': {
    role: 'land',
    fragment:
      'draws back away from {subject} to reveal roughly twice as much of {environment} as was visible ' +
      'before, the subject settling into the wider scene as a composed final frame',
  },
  settle: {
    role: 'land',
    fragment:
      'arrives on a composed final frame of {subject}, level and in focus, still travelling at the same ' +
      'constant speed as it reaches the last frame rather than decelerating or stopping short',
  },
});

/** Every beat, in vocabulary order. Exported so a new beat cannot be added untested. */
export const ALL_SHOT_BEATS: readonly ShotBeat[] = Object.freeze(
  Object.keys(BEATS) as ShotBeat[],
);

/** True when `value` is a member of the vocabulary. Narrows, and never throws. */
export function isShotBeat(value: unknown): value is ShotBeat {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(BEATS, value);
}

/** The role of a beat. Exported for the gate and the tests. */
export function beatRole(beat: ShotBeat): BeatRole {
  return BEATS[beat].role;
}

/**
 * Journey length bounds.
 *
 * THREE IS THE TARGET. An 8-second image-to-video clip has room for about three
 * legible camera phases (~2.7s each); asking for five produces mush or, worse,
 * the model inserting a cut to fit them all in — and a cut mid-clip reads as the
 * page tearing when the sequence is scrubbed. Two is the floor because a
 * two-beat journey is still a journey; one beat is just the old single-move
 * behaviour and is what this module exists to replace.
 */
export const MIN_BEATS = 2;
export const MAX_BEATS = 4;

/**
 * The multi-beat guarantee, appended to every choreography.
 *
 * Distinct from {@link NO_CUTS_CLAUSE}, which forbids cuts and burnt-in text.
 * This one exists solely because we are now asking for SEVERAL phases and the
 * obvious way for a model to render "then" is to stop, or to cut. Both are fatal
 * here: a stop is dead scroll, a cut is a tear.
 */
export const CONTINUOUS_JOURNEY_CLAUSE =
  'these phases run together as ONE unbroken camera move at a single constant speed from the first ' +
  'frame to the last: the camera changes direction between phases but never stops, pauses, slows, ' +
  'hesitates, holds or resets between them, and the location, the subject and the lighting stay the ' +
  'same the whole way through — it is one shot travelling through one place, not a sequence of shots';

/**
 * Subject-side action for the two moves whose essence is the SUBJECT moving
 * rather than the camera.
 *
 * The choreography describes where the camera goes; for `reveal-explode` and
 * `abstract-morph` that is only half the shot, and dropping the other half would
 * regress those two moves to a plain fly-around. Everything else in the
 * vocabulary is camera-only and correctly has no entry here.
 */
const MOVE_SUBJECT_ACTION: Readonly<Partial<Record<CameraMove, string>>> = Object.freeze({
  'reveal-explode':
    'while the camera travels, the elements of {subject} separate and drift steadily apart until the ' +
    'interior is fully revealed by the final frame — they never reassemble and never return',
  'abstract-morph':
    'while the camera travels, the liquid-metal and glass forms morph continuously under soft ' +
    'volumetric light, far enough that the final frame shares no shape with the first',
});

/**
 * The deterministic journey for each move in the existing vocabulary.
 *
 * This is the upgrade path: every caller of `camera-moves.ts` gets a three-beat
 * journey instead of a one-verb move without changing a single call site, and a
 * classifier that proposes nothing usable falls back to a film that is still a
 * journey rather than to the old single push.
 *
 * Each sequence is `open → travel → land`, and each was chosen so the TRAVEL
 * beat is the one that shows the space rather than the object — which is the
 * whole complaint the module answers.
 */
export const DEFAULT_CHOREOGRAPHY: Readonly<Record<CameraMove, readonly ShotBeat[]>> = Object.freeze({
  // A product read from every side: open on the set, revolve, land close.
  turntable: Object.freeze<ShotBeat[]>(['establish', 'arc-around', 'settle']),
  // The archetypal exterior→interior. `pass-through` is the beat that actually
  // crosses the threshold, which the old `fly-through` fragment only asserted.
  'fly-through': Object.freeze<ShotBeat[]>(['establish', 'pass-through', 'settle']),
  // Get in among the parts, travel around them, then open out so the separation
  // is legible in the final frame.
  'reveal-explode': Object.freeze<ShotBeat[]>(['push-in', 'arc-around', 'pull-back']),
  // "Around the whole environment" — the arc shows the subject from a new side
  // and the pull-back then hands back the SPACE it is standing in, so the last
  // third is a genuine reveal rather than more of the same arc. (`crane-up`
  // reads better here but is a `travel` beat: ending on it leaves the reader
  // resting on a mid-rise frame at the bottom of the page. It stays in the
  // vocabulary for briefs that ask for it and simply is not the default.)
  orbit: Object.freeze<ShotBeat[]>(['establish', 'arc-around', 'pull-back']),
  // No fixed subject to orbit, so the journey is through the forms themselves.
  'abstract-morph': Object.freeze<ShotBeat[]>(['push-in', 'sweep-past', 'pull-back']),
  // The default. Still opens wide first — that is the single change that stops
  // it being "a car moving ahead".
  'dolly-in': Object.freeze<ShotBeat[]>(['establish', 'push-in', 'settle']),
});

/** Trim anything, tolerating a non-string (never throws). */
function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Coerce whatever a classifier returned into a journey that is safe to film.
 *
 * Five repairs, in order, each fixing a failure that costs a real ~$0.40 render:
 *
 * 1. **Unknown beats are dropped**, not mapped to a guess. A hallucinated
 *    `"zoom-blur"` has no fragment and must not silently become one.
 * 2. **Adjacent duplicates collapse.** `['push-in','push-in','settle']` is a
 *    two-beat journey written badly, and rendering it emits the same sentence
 *    twice, which reads to the model as emphasis rather than as a phase.
 * 3. **A journey that opens on a landing beat gets an opening beat.** Starting
 *    on `pull-back` means the first frame is already the widest the film gets,
 *    and the keyframe we generated is the establishing shot.
 * 4. **A journey that does not land gets `settle`.** The final frame is what the
 *    reader rests on at the bottom of the page; ending mid-arc leaves them on a
 *    motion-blurred half-state.
 * 5. **Length is clamped to [{@link MIN_BEATS}, {@link MAX_BEATS}]**, keeping
 *    the landing beat when truncating — the tail is the part that must survive.
 *
 * Returns `null` when nothing usable survives, which is the caller's signal to
 * fall back to {@link DEFAULT_CHOREOGRAPHY}.
 */
export function normalizeBeats(value: unknown): ShotBeat[] | null {
  if (!Array.isArray(value)) return null;

  const known = value.filter(isShotBeat);
  if (known.length === 0) return null;

  // 2 — collapse adjacent repeats.
  const deduped: ShotBeat[] = [];
  for (const beat of known) {
    if (deduped[deduped.length - 1] !== beat) deduped.push(beat);
  }

  // 3 — must not open on a landing beat.
  const first = deduped[0];
  if (first !== undefined && BEATS[first].role === 'land') deduped.unshift('establish');

  // 5a — clamp the head, keeping room for the landing beat added below.
  if (deduped.length > MAX_BEATS) deduped.length = MAX_BEATS;

  // 4 — must land. Replace the tail rather than appending past the cap, so a
  // four-beat journey that does not land stays four beats.
  const last = deduped[deduped.length - 1];
  if (last === undefined) return null;
  if (BEATS[last].role !== 'land') {
    if (deduped.length >= MAX_BEATS) deduped[deduped.length - 1] = 'settle';
    else deduped.push('settle');
  }

  // 5b — a single beat is not a journey. Give it somewhere to come from.
  if (deduped.length < MIN_BEATS) {
    const only = deduped[0];
    if (only === undefined) return null;
    deduped.unshift(only === 'establish' ? 'push-in' : 'establish');
  }

  return deduped;
}

/** Fill `{subject}` / `{environment}`, with coherent copy when either is absent. */
function substitute(fragment: string, subject: string, environment: string): string {
  // A fragment that says "around the subject" reads fine on its own; injecting
  // an empty string mid-sentence does not. Same defence as `renderMotionPrompt`.
  const s = subject.length > 0 ? subject : 'the subject';
  const e = environment.length > 0 ? environment : 'the surrounding space';
  return fragment.replaceAll('{subject}', s).replaceAll('{environment}', e);
}

export interface RenderChoreographyInput {
  beats: readonly ShotBeat[];
  /** The concrete visual subject, from the planner. */
  subject: string;
  /** The SPACE the subject sits in. Empty is tolerated. */
  environment?: string | undefined;
  /** Clip length, used only to tell the model how long the take is. */
  durationSeconds?: number | undefined;
  /** Adds the subject-side action for `reveal-explode` / `abstract-morph`. */
  move?: CameraMove | undefined;
}

/**
 * Weld a journey into one continuous-take instruction for an image-to-video model.
 *
 * Shape of the output, and why:
 *
 * ```
 * one continuous 8-second take through <environment>:
 *   the camera <beat 0>;
 *   without stopping it then <beat 1>;
 *   and finally it <beat 2>.
 *   <subject action, when the move has one>
 *   <CONTINUOUS_JOURNEY_CLAUSE> <NO_CUTS_CLAUSE>
 * ```
 *
 * The ordinal connectives ("then", "and finally") are doing real work: without
 * them a model reads three camera instructions as three ALTERNATIVES and renders
 * whichever it liked best, which is how a three-beat brief comes back as a
 * one-beat film. "Without stopping" is repeated inline rather than left to the
 * trailing clause for the same reason — it is the instruction most likely to be
 * dropped, and it is the one that decides whether the page has dead scroll in it.
 */
export function renderChoreography(input: RenderChoreographyInput): string {
  const subject = trimmedString(input.subject);
  const environment = trimmedString(input.environment);
  const beats = input.beats.filter(isShotBeat);
  if (beats.length === 0) return '';

  const phrases = beats.map((beat) => substitute(BEATS[beat].fragment, subject, environment));

  const clauses: string[] = [];
  phrases.forEach((phrase, index) => {
    if (index === 0) {
      clauses.push(`the camera ${phrase}`);
      return;
    }
    if (index === phrases.length - 1) {
      clauses.push(`and finally it ${phrase}`);
      return;
    }
    clauses.push(`without stopping it then ${phrase}`);
  });

  const duration = Number.isFinite(input.durationSeconds) && (input.durationSeconds ?? 0) > 0
    ? `${Math.round(input.durationSeconds as number)}-second `
    : '';
  const where = environment.length > 0 ? ` through ${environment}` : '';

  const action = input.move !== undefined ? MOVE_SUBJECT_ACTION[input.move] : undefined;
  const actionClause =
    action !== undefined ? ` ${substitute(action, subject, environment)}.` : '';

  return (
    `one continuous ${duration}take${where}: ${clauses.join('; ')}.` +
    `${actionClause} ${CONTINUOUS_JOURNEY_CLAUSE}; ${NO_CUTS_CLAUSE}`
  );
}

/**
 * The journey for a move, honouring a classifier proposal when it survives
 * {@link normalizeBeats} and falling back to the deterministic default when it
 * does not.
 *
 * This is the whole dynamism/safety trade in one function: the LLM gets to
 * sequence the film from a CLOSED vocabulary — which is what makes two different
 * briefs produce two genuinely different camera journeys — and the host keeps
 * the guarantees that a wrong sequence would otherwise cost real money to learn.
 */
export function resolveChoreography(
  move: CameraMove,
  proposed: unknown,
): { beats: ShotBeat[]; fromPlanner: boolean } {
  const normalized = normalizeBeats(proposed);
  if (normalized !== null) return { beats: normalized, fromPlanner: true };
  const fallback = DEFAULT_CHOREOGRAPHY[move] ?? DEFAULT_CHOREOGRAPHY['dolly-in'];
  return { beats: [...fallback], fromPlanner: false };
}
