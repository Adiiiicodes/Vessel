// Scroll-video intent planning — decide whether a build wants a cinematic
// scroll-driven video hero, and if so derive the strings the media pipeline
// needs: what to shoot, how to PHOTOGRAPH it (the generated-keyframe brief),
// what to search for if generation is unavailable, and how it should move.
//
// The raw build prompt ("a landing page for my espresso bar") answers none of
// those. A cheap/fast classifier LLM (config.openrouter.classifierModel) turns
// it into a MediaIntent, or says no when there is nothing worth filming — a
// dashboard, an admin panel, a CRUD tool, or the marketing page for a B2B/SaaS
// product whose "subject" would only ever be stock footage of an office.
//
// FALSE IS THE DEFAULT and the bar is deliberately high, because the clip is now
// the page's full-page BACKGROUND: a false positive does not add an unwanted
// section, it wallpapers the whole site. See SYSTEM_PROMPT for the rule.
//
// DEGRADED-SAFE: returns the "no scroll video" intent on a missing key, empty
// prompt, LLM failure, or an unparseable response — never throws. Same
// best-effort contract as images/image-plan.ts: a hiccup degrades to a build
// without the video hero.

import { chatCompletions, type RecordedUsage } from '../generation/openrouter.client.js';
import { ALL_SHOT_BEATS, isShotBeat, type ShotBeat } from './camera-choreography.js';
import type { MediaLogger } from './fal.client.js';

/** The classifier's decision plus everything downstream needs to act on it. */
export interface MediaIntent {
  /** True only when a cinematic scroll-scrub hero genuinely fits this build. */
  wantsScrollVideo: boolean;
  /** The visual subject, e.g. "a chrome espresso machine on a cafe counter". */
  subject: string;
  /**
   * Single-shot motion description.
   *
   * KEPT, but no longer what is sent to fal: the video call's motion phrasing now
   * comes from the closed camera-move vocabulary in camera-moves.ts, composed
   * host-side from a deterministic business-type mapping. This field remains the
   * classifier's own reading of the brief and the last-resort fallback.
   */
  motionPrompt: string;
  /**
   * The camera's JOURNEY through the shot, as 2-3 beats from the closed
   * vocabulary in camera-choreography.ts.
   *
   * This is what stops a film being one verb. `motionPrompt` above describes a
   * single move ("a dolly-in"), which over a clip stretched across a whole page
   * of scrolling reads as a car driving forward and nothing else. A journey
   * opens somewhere wide, travels through the space, and lands somewhere
   * composed — inside the same unbroken take.
   *
   * The LLM proposes the sequence (which is what makes two briefs produce two
   * genuinely different films); the HOST validates it against the vocabulary and
   * composes the prompt. An empty array is normal and safe — the caller falls
   * back to the deterministic per-move journey.
   */
  shot: ShotBeat[];
  /**
   * The SPACE the subject sits in — "a wet cobbled street at dusk", "a
   * double-height concrete gallery". Distinct from `subject`, and load-bearing:
   * the travel beats describe the camera moving THROUGH somewhere, and a
   * journey through "the surrounding space" is a weaker instruction than a
   * journey through a named place. May be empty.
   */
  environment: string;
  /**
   * 2-5 word stock-photo query for the SOURCE still image. The FALLBACK path —
   * used when image generation is off, or when it failed.
   */
  imageQuery: string;
  /**
   * PHOTOGRAPHIC BRIEF for the hero still — the A1 change, and the difference
   * between an art-directed film and a stock one. Not a search query: it names
   * subject, lens/framing, lighting, time of day, mood, a colour-palette hint,
   * two separated depth planes, room for the camera to travel into, and an
   * OFF-CENTRE subject with the opposite third left open for the headline.
   *
   * MAY BE EMPTY even on a "yes" — the fallback chain in hero-image-source.ts
   * treats an empty brief as "nothing to generate from" and uses `imageQuery`.
   */
  imagePrompt: string;
}

export interface PlanMediaIntentConfig {
  /** OPENROUTER_API_KEY. Empty ⇒ no LLM call, "no video" intent returned. */
  apiKey: string;
  /** Cheap/fast model — config.openrouter.classifierModel. */
  model: string;
  timeoutMs: number;
  /** Sent as HTTP-Referer on the OpenRouter call. */
  appUrl: string;
  log?: MediaLogger | undefined;
  /**
   * The user has ALREADY authorised a film by an act outside this prompt — the
   * composer's "Scroll film" switch, or an affirmative answer to a clarifying
   * question. The decision is made; this classifier's only job is to describe
   * the shot well.
   *
   * Needed because the brief itself may say nothing about video ("a site for my
   * Mercedes dealership" with the switch on). Without it the classifier would
   * see no film language, answer `wantsScrollVideo: false`, and silently cancel
   * a film the user deliberately turned on.
   */
  filmAlreadyRequested?: boolean | undefined;
  /**
   * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
   * ⇒ unreported, the pre-existing behaviour, under which this call's spend was
   * invisible to every per-generation cost the product displayed.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

/**
 * The total fallback. Every failure path returns a COPY of this, so callers can
 * treat `wantsScrollVideo === false` as the single "nothing to do" signal.
 */
export const NO_SCROLL_VIDEO: Readonly<MediaIntent> = Object.freeze({
  wantsScrollVideo: false,
  subject: '',
  motionPrompt: '',
  // A frozen EMPTY array, not a shared mutable one: callers spread this object
  // and would otherwise all share the same `shot` reference.
  shot: Object.freeze([]) as unknown as ShotBeat[],
  environment: '',
  imageQuery: '',
  imagePrompt: '',
});

/**
 * Phrases that mean the author has ALREADY decided they want a film.
 *
 * Deliberately narrow and noun-led: "video", "film", "footage" and explicit
 * camera language. Not "motion", "animated" or "cinematic" — those describe a
 * feel and appear in briefs that want nothing more than CSS transitions, and a
 * false positive here spends real money on a clip nobody asked for.
 *
 * Word-boundary matched so "filming" counts but "filmy" does not, and
 * "videographer" (a business type, not a request) is excluded explicitly.
 *
 * THE SECOND GROUP was added after the first group was measured to miss the
 * exact vocabulary a user reaching for this feature actually types. Every one of
 * these names a piece of FOOTAGE or this feature by its product name — none of
 * them is a feel word, so the "false is the default" judgement above is intact:
 *
 * | User writes | before | now |
 * | --- | --- | --- |
 * | "a cinematic scroll-scrubbed hero" | false | true |
 * | "a scroll film behind the page" | false (`scroll[- ]video` only) | true |
 * | "put our showreel behind the hero" | false | true |
 * | "a moving background" | false | true |
 * | "b-roll of the roastery" | false | true |
 * | "a time-lapse of the build" | false | true |
 *
 * Deliberately NOT added: bare "slow motion". Unlike the rows above it modifies
 * CSS animation at least as often as footage ("elements drift in slow motion"),
 * so it belongs with "cinematic"/"animated" on the excluded side.
 */
const EXPLICIT_VIDEO_REQUEST_RE =
  /\b(?:video|videos|film|films|filmed|footage|clip|reel|cinematic film|scroll[- ]video)\b|\bthe camera\b|\bcamera (?:moves?|travels?|pushes?|glides?|flies|pans?|orbits?|starts?)\b|\bone (?:continuous|unbroken) (?:shot|take)\b|\bscroll[- ]?(?:film|scrub\w*)\b|\bshowreel\b|\bshow reel\b|\bb-?roll\b|\bmoving background\b|\bmotion background\b|\btime-?lapse\b/i;

/** Business types that merely CONTAIN the word, without requesting one. */
const VIDEO_WORD_FALSE_FRIENDS_RE = /\bvideograph|\bvideo (?:production|agency|editor|editing) (?:company|studio|agency)\b/i;

/**
 * True when the brief asks for a film in so many words.
 *
 * Exported for tests and for callers that need the same judgement without
 * paying for a classifier round-trip.
 */
export function briefRequestsVideo(prompt: string): boolean {
  const text = typeof prompt === 'string' ? prompt : '';
  if (text.trim() === '') return false;
  if (VIDEO_WORD_FALSE_FRIENDS_RE.test(text) && !/\bthe camera\b/i.test(text)) return false;
  return EXPLICIT_VIDEO_REQUEST_RE.test(text);
}

function noScrollVideo(): MediaIntent {
  // `shot` is re-created rather than spread, so no two callers share the array.
  return { ...NO_SCROLL_VIDEO, shot: [] };
}

/**
 * The classifier's brief.
 *
 * TIGHTENED after live feedback: the clip now becomes the page's full-page
 * BACKGROUND, so a false positive does not add a section nobody asked for — it
 * wallpapers the entire site with stock footage. The bar is therefore a
 * GENUINELY FILMABLE SUBJECT, and the whole B2B/SaaS/dashboard/internal-tool
 * family is an explicit no even when the brief is their *marketing* page (the
 * previous wording said "marketing … sites usually DO want one", which is
 * exactly the clause that over-triggered on "a landing page for our analytics
 * platform"). Two escape hatches keep it from being a blanket vertical ban: the
 * prompt naming a concrete physical subject, or asking for video outright.
 */
const SYSTEM_PROMPT =
  'You decide whether a website that is about to be built calls for a CINEMATIC ' +
  'SCROLL-DRIVEN VIDEO HERO — a short live-action clip scrubbed frame-by-frame as ' +
  'the user scrolls, used as the FULL-PAGE BACKGROUND of the site. It is expensive ' +
  'and it is impossible to ignore, so the bar is high and FALSE IS THE DEFAULT. ' +
  'Answer true ONLY when the brief has a GENUINELY FILMABLE SUBJECT — something a ' +
  'camera can point at, that a viewer would actually want to watch move: a physical ' +
  'product, food or drink, a place or interior, a vehicle, a building or landscape, ' +
  'an athlete or dancer, an animal, a material or a craft/manufacturing process, ' +
  'fashion, cosmetics, travel or hospitality. ' +
  'Dashboards, admin panels, internal tools, CRUD apps, developer utilities, ' +
  'calculators, spreadsheets and APIs are noes — and so is the MARKETING or landing ' +
  'page for B2B SaaS, analytics, data platforms, fintech, cybersecurity, HR/CRM/ERP ' +
  'software, AI tooling, and agencies or consultancies selling a service. ' +
  '"A landing page for our analytics platform" is FALSE: the product is a screen, ' +
  'and a stock clip of an office, a skyline or a laptop is generic filler rather ' +
  'than art direction. Answer false whenever the only subject you can name is ' +
  'abstract — data, growth, innovation, security, productivity, AI, the cloud, ' +
  'teamwork, a logo, an app UI, code on a monitor. ' +
  'A brief in that family is true ONLY IF the prompt itself NAMES a concrete ' +
  'physical subject to film (e.g. "our roastery", "the drone in flight", "our ' +
  'Bangalore office fit-out") or EXPLICITLY ASKS for video / a cinematic / a ' +
  'scroll-scrubbed hero. When in doubt, answer false. ' +
  'Output STRICT JSON only (no prose, no markdown ' +
  'fences): {"wantsScrollVideo":true|false,"subject":"...","environment":"...",' +
  '"shot":["...","...","..."],"motionPrompt":"...",' +
  '"imageQuery":"...","imagePrompt":"..."}. When false, return empty strings for ' +
  'the other string fields and an empty array for `shot`. ' +
  'When true: `subject` is the concrete visual subject of the shot; ' +
  '`environment` is the PLACE it sits in, in a short phrase ("a wet cobbled ' +
  'street at dusk", "a double-height concrete gallery", "a misted pine ridge at ' +
  'first light") — the camera travels THROUGH this place, so name it concretely; ' +
  '`imageQuery` is a 2-5 word stock-photo search query for the SOURCE still ' +
  'image (concrete, photographable nouns — not the brand name, not an abstract ' +
  'concept); ' +
  // ── THE JOURNEY. This is the field that decides whether the finished film is
  //    a story or a single verb. A one-move clip stretched over a whole page of
  //    scrolling reads as a car driving forward and nothing else — the exact
  //    complaint this vocabulary exists to answer.
  '`shot` is the camera\'s JOURNEY through that place: an ordered array of ' +
  'EXACTLY 3 beats (2 is acceptable when the space is genuinely small) chosen ' +
  'ONLY from this closed vocabulary — ' +
  ALL_SHOT_BEATS.join(', ') +
  '. Their meanings: `establish` opens wide on the whole place; `push-in` drives ' +
  'forward toward the subject; `pass-through` carries through a doorway, arch or ' +
  'gap so the space beyond opens up; `arc-around` swings laterally around the ' +
  'subject revealing the hidden side; `sweep-past` tracks sideways across the ' +
  'place with the foreground streaking past; `crane-up` rises up and over; ' +
  '`crane-down` descends from above to eye level; `pull-back` retreats to reveal ' +
  'far more of the place; `settle` arrives on the composed final frame. ' +
  'RULES for `shot`: the FIRST beat must be `establish`, `push-in`, `crane-down` ' +
  'or `sweep-past` (never `pull-back` or `settle` — those end a film, they do not ' +
  'open one); the LAST beat must be `pull-back` or `settle`, because the reader ' +
  'RESTS on the final frame at the bottom of the page; the MIDDLE beat must ' +
  'actually cross the space. Never repeat a beat back-to-back. ' +
  'CHOOSE THE JOURNEY FROM THE BRIEF — a restaurant is not filmed like a ' +
  'skatepark. If the brief describes a camera move in words, transcribe THAT into ' +
  'beats ("starts outside and goes into the cabin" is ' +
  '["establish","pass-through","settle"]). ' +
  '`motionPrompt` describes that same journey in prose for an image-to-video ' +
  'model, as ONE unbroken take through all its phases: NO cuts, NO scene ' +
  'change, NO new subject, NO text or logos, and NO stopping or pausing between ' +
  'phases. State the DISTANCE the move completes in EACH phase ("ends roughly ' +
  'twice as close", "one full revolution", "ends deep inside"), never just how ' +
  'fast it is — the ' +
  'clip is a few seconds stretched across a whole page of scrolling, so a move ' +
  'described only as "slow" ends where it started and the page appears frozen. ' +
  'Constant speed throughout, no ease-in or ease-out, and a composed final frame. ' +
  'Example (for "an espresso bar"): "environment":"a narrow brick-walled cafe at ' +
  'golden hour", "shot":["establish","push-in","settle"], "motionPrompt":"one ' +
  'continuous take through the cafe: the camera opens wide on the room with the ' +
  'espresso machine small on the counter and stools blurred in the near ' +
  'foreground, then without stopping drives forward down the counter until the ' +
  'machine fills half the frame with steam rising, and finally arrives on a ' +
  'composed level frame of the group head — one constant speed throughout, no ' +
  'cuts, no pauses". ' +
  // ── The A1 field. This is the one that decides whether the finished film
  //    looks art-directed or looks like stock, so the brief is spelled out as a
  //    checklist rather than left to the model's taste.
  '`imagePrompt` is a PHOTOGRAPHIC BRIEF for generating that still image with a ' +
  'text-to-image model. It is NOT a search query and NOT a list of keywords — ' +
  'it is the direction you would give a photographer, in one or two sentences. ' +
  'It MUST specify all nine of: (1) the SUBJECT and what it is doing; ' +
  '(2) the LENS and CAMERA FRAMING (e.g. "35mm wide angle, low three-quarter ' +
  'view", "85mm macro close-up", "drone aerial"); (3) the LIGHTING (e.g. ' +
  '"golden-hour rim light", "neon-lit night", "soft studio box light", ' +
  '"overcast morning fog"); (4) the TIME OF DAY; (5) the MOOD; (6) a COLOUR ' +
  'PALETTE hint (two or three colours that suit the brand); ' +
  // (7) THE NUMBER-ONE CAUSE of "the video does not move". An image-to-video
  //     model synthesises parallax out of separation that is ALREADY in the
  //     still: a flat, evenly-lit, single-plane product shot has nothing to
  //     parallax, so it comes back a near-static clip with warping edges.
  '(7) DEPTH — the frame MUST contain at least two clearly separated planes: ' +
  'something near the camera (a foreground edge, a surface, a hand, foliage, a ' +
  'doorway) and something far behind the subject. This is mandatory. The still is ' +
  'about to be animated, and a video model can only create movement out of ' +
  'separation that is already in the picture; a flat, single-plane, evenly-lit ' +
  'frame produces a clip that does not appear to move at all. ' +
  // (8) A camera move CONSUMES framing. A tight hero close-up gives a dolly-in
  //     nowhere to travel, so the model invents geometry — the melting/morphing
  //     artifact.
  '(8) ROOM TO MOVE — frame the subject ONE STEP WIDER than the final look you ' +
  'want, with clear space in front of it in the direction the camera will travel. ' +
  'The camera move consumes framing; a shot that is already tight leaves the model ' +
  'nothing to move into and it will invent distorted geometry instead. ' +
  // (9) REPLACES the old "keep the centre third clear" rule, which was the single
  //     biggest quality defect in this pipeline: it authored an EMPTY MIDDLE, and
  //     four of the six camera moves (dolly-in, orbit, turntable, fly-through) are
  //     centre-seeking. The camera drove into a void the model then filled with
  //     whatever it hallucinated, or revolved around nothing. Off-centre subject +
  //     open opposite third gives the type a home AND the camera a subject.
  'and (9) PLACEMENT — put the subject OFF-CENTRE, occupying the left or the right ' +
  'third, and leave the OPPOSITE third open and low-detail so large type can sit ' +
  'there. Do NOT centre the subject and do NOT empty the middle of the frame: the ' +
  'camera move travels toward or around the subject, so an empty middle is filled ' +
  'within the first second and a centred subject leaves nowhere for the headline. ' +
  'Clauses (7), (8) and (9) are mandatory — this image is the page background, ' +
  'large type sits on top of it, and it is the first frame of a film. ' +
  // MEASURED FAILURE that this paragraph exists to prevent. A brief asking for
  // "the camera starts outside the car and travels into the cabin" produced two
  // wrong films in a row: first an all-exterior orbit, then an all-interior
  // push. Both were the keyframe's fault, not the motion prompt's — the
  // image-to-video model can only animate FORWARD FROM THE STILL IT IS GIVEN,
  // so a still of the destination makes the journey impossible to render.
  'CRITICAL — `imagePrompt` describes the FIRST FRAME OF THE FILM, not a summary ' +
  'of it. It must depict EXACTLY WHERE THE CAMERA STARTS — the place the FIRST ' +
  'BEAT of `shot` begins — and nothing else; every later beat is reached by the ' +
  'motion, never by the still. ' +
  'For "outside the car, then into the cabin", the still is the EXTERIOR of the ' +
  'car; the interior must NOT appear in it. Getting this backwards makes the ' +
  'requested move physically impossible to animate. ' +
  'Because `shot` now travels through THREE phases rather than one, the still ' +
  'must be framed wide enough to fund all of them: if the journey ends on a ' +
  'close settle, it must START far enough back that the camera has somewhere to ' +
  'travel for two whole phases. A still framed for the destination leaves the ' +
  'model nothing to move through and it invents distorted geometry instead. ' +
  // CROP SAFETY. The still is generated 16:9 and then cover-fitted as a full-page
  // background on everything from a 9:19.5 phone to a 21:9 monitor, so a subject
  // composed to the 16:9 edges is simply cropped away on mobile.
  'CROP SAFETY — this still becomes the full-page background of a website and will ' +
  'be cover-fitted to every screen shape from a tall phone (9:19) to an ultrawide ' +
  'monitor (21:9). Keep the subject and anything that must survive well inside the ' +
  'middle 60% of the width and the middle 80% of the height. Nothing load-bearing ' +
  'at the extreme edges. ' +
  'Match the light to the brand: a luxury watch is not lit like a surfboard. ' +
  'Ask for photorealism ("ultra sharp, photorealistic, editorial"). NEVER ask ' +
  'for text, logos, watermarks, people looking at the camera, a blown-out white ' +
  'sky or any large pure-white area (white type will sit on this image and vanish ' +
  'there), heavy fisheye or tilt-shift distortion, or an over-processed HDR look. ' +
  // The example carries three planes (railing -> car -> facades), an off-centre
  // subject with an open opposite third, and road ahead for the camera to travel
  // down — so the model sees the nine clauses USED, not just listed.
  'Example imagePrompt: "A Mercedes S-Class parked on a wet cobbled street at dusk, ' +
  'seen past a blurred iron railing in the near foreground with the lit facades of ' +
  'the street receding behind it; 35mm, low three-quarter view from the kerb, car ' +
  'occupying the right third with the left third open to the empty street; warm ' +
  'amber street light against deep blue twilight, calm and expensive, palette of ' +
  'black, amber and midnight blue; ultra sharp photorealistic editorial ' +
  'photography; no text, no logos, no people, no blown-out sky."';

/** Strip ```json fences / surrounding prose and extract the first JSON object. */
function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return candidate;
  return candidate.slice(start, end + 1);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Parse + validate the model output into a MediaIntent. Anything malformed —
 * bad JSON, a refusal, a `true` decision with no query or no motion to act on —
 * collapses to the "no scroll video" intent rather than half-configuring the
 * pipeline.
 *
 * `alreadyAuthorised` is the ONE thing that changes that judgement, and it is a
 * narrow one. It is passed only when a USER ACT outside this classifier already
 * bought the film — the composer's "Scroll film" switch, an affirmative answer
 * to a clarifying question, or the words of the brief (see
 * {@link briefRequestsVideo}) — which is the same set `scrollVideoEligible`
 * gates the whole paid path on. `planMediaIntent` already tells the model not to
 * re-litigate that decision, but that instruction is only advisory: a thin
 * classifier that answers `false`, or answers `true` and drops one string,
 * silently cancels a film the user deliberately turned on.
 *
 * It is a DECISION override, never a spend authorisation. With it false — every
 * unrequested brief — the behaviour is byte-for-byte what it always was, and a
 * "no" is still a no.
 */
export function parseMediaIntent(text: string, alreadyAuthorised = false): MediaIntent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(text));
  } catch {
    // Unparseable is unparseable even when authorised: there is no subject to
    // synthesise a shot from, so there is nothing to buy.
    return noScrollVideo();
  }
  // Array.isArray is load-bearing now that `alreadyAuthorised` can carry a
  // decision past a missing `wantsScrollVideo`: `[]` is an object, so without
  // this guard a malformed array response would be promoted to a "yes" on an
  // authorised run and fire fal on synthesised strings.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return noScrollVideo();
  }

  const raw = parsed as Partial<Record<keyof MediaIntent, unknown>>;
  if (raw.wantsScrollVideo !== true && !alreadyAuthorised) return noScrollVideo();

  const subject = str(raw.subject);
  // `imagePrompt` is deliberately NOT required. It is the preferred source but
  // not the only one: an older/cheaper classifier that omits it must still get a
  // working stock-photo hero rather than having its whole decision thrown away.
  // hero-image-source.ts treats an empty brief as "fall back to imageQuery".
  const imagePrompt = str(raw.imagePrompt);
  let motionPrompt = str(raw.motionPrompt);
  let imageQuery = str(raw.imageQuery);
  if (alreadyAuthorised) {
    // A user act authorised this spend, so a thin classifier answer may degrade
    // the ART DIRECTION — it must never cancel the purchase. Both fallbacks are
    // deliberately generic: `pickCameraMove` overrides `motionPrompt` on every
    // non-explicit brief anyway, and `imageQuery` is only read on the degraded
    // stock-photo path.
    if (imageQuery === '') imageQuery = subject !== '' ? subject : 'the product in its setting';
    if (motionPrompt === '') motionPrompt = 'slow continuous camera move toward the subject';
  }
  // A "yes" with nothing to search for or nothing to animate is unusable —
  // treat it as a no rather than firing a fal call on empty strings. imageQuery
  // stays REQUIRED even though generation may replace it, because it is the
  // fallback the degraded path depends on.
  if (imageQuery.length === 0 || motionPrompt.length === 0) return noScrollVideo();

  // `shot` and `environment` are BOTH optional and neither can fail a decision.
  // The journey degrades to the deterministic per-move default (see
  // camera-choreography.resolveChoreography) and the environment degrades to a
  // generic phrase — a classifier too thin to answer them must still buy a film,
  // exactly as it must when it omits `imagePrompt`.
  const shot = Array.isArray(raw.shot) ? raw.shot.filter(isShotBeat) : [];
  const environment = str(raw.environment);

  return { wantsScrollVideo: true, subject, motionPrompt, shot, environment, imageQuery, imagePrompt };
}

/**
 * Classify a build prompt into a MediaIntent. Best-effort — returns the
 * "no scroll video" intent on a missing key, an empty prompt, or any LLM/parse
 * failure. Never throws.
 */
export async function planMediaIntent(
  prompt: string,
  cfg: PlanMediaIntentConfig,
): Promise<MediaIntent> {
  // Defensive argument handling: `prompt.trim()` used to sit outside the try, so
  // a non-string prompt THREW past the caller instead of degrading. Every read
  // of `prompt`/`cfg` below is typeof-guarded.
  if (typeof cfg !== 'object' || cfg === null) return noScrollVideo();
  const userPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  if (typeof cfg.apiKey !== 'string' || cfg.apiKey.length === 0) return noScrollVideo();
  if (userPrompt.length === 0) return noScrollVideo();
  // A user who ASKS for a film has already answered the only question this
  // classifier exists to answer — whether by the words of the brief or by an
  // act outside it (see `filmAlreadyRequested`). Measured failure: a brief
  // opening "the hero film begins outside the car at dusk and the camera
  // travels inside" came back `wantsScrollVideo: false` — the tightening that
  // stopped B2B dashboards over-corrected into refusing explicit requests. The
  // instruction is added to the PROMPT rather than patched onto the result so
  // the model still fills the subject and the photographic brief; forcing the
  // flag afterwards would leave those empty and the feature would fail one step
  // later instead.
  const explicitlyRequested =
    cfg.filmAlreadyRequested === true || briefRequestsVideo(userPrompt);
  try {
    const result = await chatCompletions({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: explicitlyRequested
        ? `Build request:\n${userPrompt}\n\n` +
          'NOTE: this brief explicitly asks for video/film/footage or describes a ' +
          'camera move. `wantsScrollVideo` MUST be true — do not re-litigate it. ' +
          'Your job is only to fill `subject`, `environment`, `shot`, ' +
          '`imagePrompt` and `motionPrompt` faithfully to the shot the author ' +
          'described — transcribe THEIR camera move into the beat vocabulary ' +
          'rather than substituting a generic one.'
        : `Build request:\n${userPrompt}`,
      apiKey: cfg.apiKey,
      model: cfg.model,
      // Raised from 300 with the `imagePrompt` field: a seven-clause
      // photographic brief plus the other three strings does not fit in 300
      // tokens, and a truncated response is UNPARSEABLE JSON — i.e. the whole
      // scroll-video feature silently switching itself off.
      // Raised again with clauses (7)-(9) and the crop-safety band: a nine-clause
      // photographic brief is materially longer than the seven-clause one, and a
      // truncated response is UNPARSEABLE JSON.
      // Raised again with `shot` + `environment` and the journey-shaped
      // `motionPrompt`: the worked example alone is longer than the old
      // single-move one, and the same truncation failure applies.
      maxTokens: 1000,
      temperature: 0.2,
      timeoutMs: cfg.timeoutMs,
      appUrl: cfg.appUrl,
      caller: 'media_plan',
      log: cfg.log,
      onUsage: cfg.onUsage,
    });
    // `explicitlyRequested` is the same authorisation `scrollVideoEligible` gates
    // the paid path on, so forcing the decision here cannot let through a film
    // nobody asked for — it only stops an AUTHORISED one being cancelled by a
    // classifier that answered `false` or dropped a string. See parseMediaIntent.
    const intent = parseMediaIntent(result.text, explicitlyRequested);
    cfg.log?.info(
      {
        caller: 'media_plan',
        wants_scroll_video: intent.wantsScrollVideo,
        cost_usd: result.costUsd ?? 0,
      },
      'media_plan',
    );
    return intent;
  } catch (err) {
    cfg.log?.warn({ err: (err as Error).message }, 'media_plan_failed');
    return noScrollVideo();
  }
}
