// Unit tests for scroll-video intent planning — the pure JSON parser plus the
// LLM-backed planMediaIntent (fetch stubbed to an OpenRouter-shaped response).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseMediaIntent, planMediaIntent, briefRequestsVideo, NO_SCROLL_VIDEO } from '../media-plan.js';
import { ALL_SHOT_BEATS } from '../camera-choreography.js';

/** An OpenRouter chat-completions response whose content is `text`. */
function orResponse(text: string): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
    }),
  } as unknown as Response;
}

/** The A1 photographic brief — the field that replaces the stock search. */
const VALID_IMAGE_PROMPT =
  'A chrome espresso machine on a walnut cafe counter seen past a blurred stack of cups in the ' +
  'near foreground, with the lit shelves of the back bar receding behind it; 35mm three-quarter ' +
  'view, the machine occupying the right third and the left third open to the empty counter; ' +
  'warm morning window light with steam catching the beam, calm and artisanal, palette of ' +
  'walnut brown, brass and cream, ultra sharp photorealistic editorial photography; ' +
  'no text, no logos, no people, no blown-out sky.';

const VALID_JSON = JSON.stringify({
  wantsScrollVideo: true,
  subject: 'a chrome espresso machine on a cafe counter',
  environment: 'a narrow brick-walled cafe at golden hour',
  shot: ['establish', 'push-in', 'settle'],
  motionPrompt:
    'slow dolly-in toward the espresso machine, steam rising, shallow depth of field, one continuous shot, no cuts',
  imageQuery: 'espresso machine cafe',
  imagePrompt: VALID_IMAGE_PROMPT,
});

describe('parseMediaIntent()', () => {
  it('parses a well-formed positive decision', () => {
    expect(parseMediaIntent(VALID_JSON)).toEqual({
      wantsScrollVideo: true,
      subject: 'a chrome espresso machine on a cafe counter',
      environment: 'a narrow brick-walled cafe at golden hour',
      shot: ['establish', 'push-in', 'settle'],
      motionPrompt:
        'slow dolly-in toward the espresso machine, steam rising, shallow depth of field, one continuous shot, no cuts',
      imageQuery: 'espresso machine cafe',
      imagePrompt: VALID_IMAGE_PROMPT,
    });
  });

  /**
   * THE JOURNEY FIELDS ARE OPTIONAL, IN BOTH DIRECTIONS.
   *
   * `shot` is what stops a film being one verb, but a classifier too thin to
   * answer it has still made a usable decision: `resolveChoreography` falls back
   * to the deterministic per-move journey. Requiring it would turn a partial
   * answer into no film at all — the same rule `imagePrompt` already lives by.
   *
   * And an INVALID beat is worse than a missing one: a hallucinated
   * "zoom-blur-out" has no fragment to render, so it is dropped here rather than
   * carried into the prompt as a literal unknown word.
   */
  it('accepts a decision with no shot or environment and reports them empty', () => {
    const out = parseMediaIntent(
      '{"wantsScrollVideo":true,"subject":"x","motionPrompt":"pan","imageQuery":"cafe"}',
    );
    expect(out.wantsScrollVideo).toBe(true);
    expect(out.shot).toEqual([]);
    expect(out.environment).toBe('');
  });

  it('drops hallucinated beats and keeps the valid ones', () => {
    const out = parseMediaIntent(
      '{"wantsScrollVideo":true,"subject":"x","motionPrompt":"pan","imageQuery":"cafe",' +
        '"shot":["establish","zoom-blur-out","arc-around",7,null,"settle"]}',
    );
    expect(out.shot).toEqual(['establish', 'arc-around', 'settle']);
  });

  it('ignores a non-array shot rather than propagating it', () => {
    const out = parseMediaIntent(
      '{"wantsScrollVideo":true,"subject":"x","motionPrompt":"pan","imageQuery":"cafe",' +
        '"shot":"establish, push-in, settle"}',
    );
    expect(out.shot).toEqual([]);
  });

  /**
   * imagePrompt is the PREFERRED source but must never be REQUIRED: a cheaper or
   * older classifier that omits it has still made a usable decision, and the
   * resolution order (hero-image-source.ts) reads an empty brief as "use
   * imageQuery". Requiring it would turn a partial answer into no hero at all.
   */
  it('accepts a decision with no imagePrompt and reports it as empty', () => {
    const out = parseMediaIntent(
      '{"wantsScrollVideo":true,"subject":"x","motionPrompt":"pan","imageQuery":"cafe"}',
    );
    expect(out.wantsScrollVideo).toBe(true);
    expect(out.imagePrompt).toBe('');
    expect(out.imageQuery).toBe('cafe');
  });

  it('ignores a non-string imagePrompt rather than propagating it', () => {
    const out = parseMediaIntent(
      '{"wantsScrollVideo":true,"subject":"x","motionPrompt":"pan","imageQuery":"cafe","imagePrompt":42}',
    );
    expect(out.imagePrompt).toBe('');
  });

  it('strips ```json fences and surrounding prose', () => {
    expect(parseMediaIntent(`Sure thing:\n\`\`\`json\n${VALID_JSON}\n\`\`\``).wantsScrollVideo).toBe(
      true,
    );
  });

  it('returns the fallback for an explicit negative decision', () => {
    const out = parseMediaIntent(
      '{"wantsScrollVideo":false,"subject":"","motionPrompt":"","imageQuery":""}',
    );
    expect(out).toEqual({ ...NO_SCROLL_VIDEO });
  });

  it('returns the fallback for malformed JSON, a refusal, or a missing field', () => {
    expect(parseMediaIntent('not json at all')).toEqual({ ...NO_SCROLL_VIDEO });
    expect(parseMediaIntent("I can't help with that.")).toEqual({ ...NO_SCROLL_VIDEO });
    expect(parseMediaIntent('{}')).toEqual({ ...NO_SCROLL_VIDEO });
    expect(parseMediaIntent('[]')).toEqual({ ...NO_SCROLL_VIDEO });
  });

  it('treats a "yes" with no imageQuery or no motionPrompt as a no (unusable)', () => {
    expect(
      parseMediaIntent('{"wantsScrollVideo":true,"subject":"x","motionPrompt":"pan","imageQuery":""}'),
    ).toEqual({ ...NO_SCROLL_VIDEO });
    expect(
      parseMediaIntent('{"wantsScrollVideo":true,"subject":"x","motionPrompt":"","imageQuery":"cafe"}'),
    ).toEqual({ ...NO_SCROLL_VIDEO });
  });

  it('ignores a truthy-but-not-true decision flag', () => {
    expect(
      parseMediaIntent('{"wantsScrollVideo":"yes","motionPrompt":"pan","imageQuery":"cafe"}'),
    ).toEqual({ ...NO_SCROLL_VIDEO });
  });
});

/**
 * THE AUTHORISED-FILM OVERRIDE, and the two directions it has to be right in.
 *
 * A scroll film is a SPEND, and it stays opt-in: `scrollVideoEligible` will not
 * open the paid path at all unless the user performed an explicit act (the
 * composer switch, an affirmative answer, or a brief that asks for one). By the
 * time this classifier runs on such a build the decision is already MADE, and
 * `planMediaIntent` says so in the user message — but that instruction is only
 * advisory, and a thin classifier that answered `false`, or answered `true` and
 * dropped one string, silently cancelled a film the user had turned on.
 *
 * So: the flag must rescue an AUTHORISED film (direction 1), and it must be
 * completely inert on every unauthorised one (direction 2). It is a DECISION
 * override, not a spend authorisation.
 */
describe('parseMediaIntent(text, alreadyAuthorised) — rescue without over-buying', () => {
  const AUTHORISED = true;

  it('DIRECTION 1: keeps a film the user switched on when the classifier says no', () => {
    const out = parseMediaIntent(
      '{"wantsScrollVideo":false,"subject":"a chrome espresso machine","motionPrompt":"","imageQuery":""}',
      AUTHORISED,
    );
    expect(out.wantsScrollVideo).toBe(true);
    // The missing strings are synthesised from the subject rather than collapsing
    // the whole decision — a thin answer degrades the ART DIRECTION, it must not
    // cancel a purchase the user already made.
    expect(out.imageQuery).toBe('a chrome espresso machine');
    expect(out.motionPrompt).not.toBe('');
  });

  it('DIRECTION 1: keeps a yes that dropped imageQuery or motionPrompt', () => {
    const noQuery = parseMediaIntent(
      '{"wantsScrollVideo":true,"subject":"a villa at dusk","motionPrompt":"push in","imageQuery":""}',
      AUTHORISED,
    );
    expect(noQuery.wantsScrollVideo).toBe(true);
    expect(noQuery.imageQuery).toBe('a villa at dusk');
    expect(noQuery.motionPrompt).toBe('push in');

    const noMotion = parseMediaIntent(
      '{"wantsScrollVideo":true,"subject":"a villa at dusk","motionPrompt":"","imageQuery":"villa dusk"}',
      AUTHORISED,
    );
    expect(noMotion.wantsScrollVideo).toBe(true);
    expect(noMotion.motionPrompt).toContain('camera move');
    expect(noMotion.imageQuery).toBe('villa dusk');
  });

  it('DIRECTION 1: falls back to a generic subject when the classifier gave none', () => {
    const out = parseMediaIntent('{"wantsScrollVideo":true}', AUTHORISED);
    expect(out.wantsScrollVideo).toBe(true);
    expect(out.imageQuery).toBe('the product in its setting');
    expect(out.motionPrompt).not.toBe('');
  });

  it('DIRECTION 2: an UNAUTHORISED brief is byte-for-byte unchanged', () => {
    // The whole regression surface of this change. Every one of these was a "no"
    // before the flag existed and must still be a "no" without it.
    const cases = [
      '{"wantsScrollVideo":false,"subject":"a dashboard","motionPrompt":"","imageQuery":""}',
      '{"wantsScrollVideo":true,"subject":"x","motionPrompt":"pan","imageQuery":""}',
      '{"wantsScrollVideo":true,"subject":"x","motionPrompt":"","imageQuery":"cafe"}',
      '{"wantsScrollVideo":true}',
      '{"wantsScrollVideo":"yes","motionPrompt":"pan","imageQuery":"cafe"}',
      '{}',
    ];
    for (const json of cases) {
      expect(parseMediaIntent(json)).toEqual({ ...NO_SCROLL_VIDEO });
      // …and the default argument is the unauthorised one, so no caller can
      // accidentally opt in by forgetting to pass it.
      expect(parseMediaIntent(json, false)).toEqual({ ...NO_SCROLL_VIDEO });
    }
  });

  it('DIRECTION 2: authorisation cannot rescue an unparseable response', () => {
    // There is no subject to synthesise a shot from, so there is nothing to buy —
    // firing fal on invented strings would be spending real money on noise.
    expect(parseMediaIntent('Sorry, I cannot do that.', AUTHORISED)).toEqual({
      ...NO_SCROLL_VIDEO,
    });
    expect(parseMediaIntent('not json at all', AUTHORISED)).toEqual({ ...NO_SCROLL_VIDEO });
    expect(parseMediaIntent('[]', AUTHORISED)).toEqual({ ...NO_SCROLL_VIDEO });
  });
});

describe('planMediaIntent()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const cfg = { apiKey: 'k', model: 'test-model', timeoutMs: 1000, appUrl: 'http://x' };

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('returns the fallback with no api key and never calls the LLM', async () => {
    expect(await planMediaIntent('an espresso bar landing page', { ...cfg, apiKey: '' })).toEqual({
      ...NO_SCROLL_VIDEO,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the fallback for an empty prompt', async () => {
    expect(await planMediaIntent('   ', cfg)).toEqual({ ...NO_SCROLL_VIDEO });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the parsed intent from a valid LLM response', async () => {
    fetchMock.mockResolvedValueOnce(orResponse(VALID_JSON));
    const out = await planMediaIntent('a landing page for my espresso bar', cfg);
    expect(out.wantsScrollVideo).toBe(true);
    expect(out.imageQuery).toBe('espresso machine cafe');
    expect(out.motionPrompt).toContain('no cuts');
    expect(out.imagePrompt).toBe(VALID_IMAGE_PROMPT);
  });

  /** The system prompt the classifier is actually sent, for the assertions below. */
  async function capturedSystemPrompt(): Promise<string> {
    fetchMock.mockResolvedValueOnce(orResponse(VALID_JSON));
    await planMediaIntent('a landing page for my espresso bar', cfg);
    const [, init] = fetchMock.mock.calls[0]! as [unknown, RequestInit];
    const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
    return body.messages[0]!.content;
  }

  it('instructs the model to produce a single continuous take with no cuts', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('NO cuts');
    expect(system).toContain('continuous');
    expect(system).toContain('imageQuery');
    // Functional apps must be steered to false.
    expect(system).toContain('Dashboards');
  });

  /**
   * THE OVER-TRIGGER GUARD. The clip is now the page's full-page background, so
   * a false positive wallpapers an analytics landing page in stock footage of an
   * office. The previous wording ("Marketing, landing, product … sites usually
   * DO want one") is exactly what caused it, and these assertions pin the
   * replacement: a filmable subject is REQUIRED and false is the default.
   */
  it('requires a genuinely filmable subject and makes false the default', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('FILMABLE SUBJECT');
    expect(system).toContain('FALSE IS THE DEFAULT');
    expect(system).toContain('When in doubt, answer false');
    // The old, over-permissive framing must not come back.
    expect(system).not.toMatch(/usually DO want one/);
  });

  it('rules out B2B SaaS / analytics / internal-tool MARKETING pages by name', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('B2B SaaS');
    expect(system).toContain('analytics');
    expect(system).toContain('internal tools');
    // The marketing page for one of those is the case that was over-triggering,
    // so it is called out explicitly rather than left to inference.
    expect(system).toContain('MARKETING or landing');
    expect(system).toContain('"A landing page for our analytics platform" is FALSE');
    // …and an abstract "subject" is not a subject.
    expect(system).toMatch(/abstract/);
  });

  /**
   * A1 — THE PHOTOGRAPHIC BRIEF. This is the change that decides whether the
   * finished film looks art-directed or looks like stock: a brief asking for
   * "Mercedes S-Class interior at dusk, ambient lighting" used to become an
   * Unsplash query and come back a daylight A-Class. The classifier must now be
   * asked for a photographer's direction sheet, not a search string.
   */
  it('asks for a PHOTOGRAPHIC BRIEF, not another search query', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('imagePrompt');
    expect(system).toContain('PHOTOGRAPHIC BRIEF');
    expect(system).toContain('NOT a search query');
  });

  it('demands every element of the brief: subject, lens, lighting, time, mood, palette', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('SUBJECT');
    expect(system).toContain('LENS');
    expect(system).toContain('CAMERA FRAMING');
    expect(system).toContain('LIGHTING');
    expect(system).toContain('TIME OF DAY');
    expect(system).toContain('MOOD');
    expect(system).toContain('COLOUR');
    expect(system).toContain('photorealistic');
  });

  /**
   * THE PLACEMENT RULE, and the reason it replaced the old one. The still is the
   * page's full-bleed background AND the first frame of a film, so it has to be
   * authored knowing BOTH that type will sit on it and that a camera is about to
   * drive into it.
   *
   * The old rule demanded, literally, "keep the centre third of the frame clear
   * and uncluttered so a headline can be overlaid" — an EMPTY MIDDLE. Four of the
   * six camera moves in camera-moves.ts are centre-seeking (dolly-in, orbit,
   * turntable, fly-through), so the camera then drove into a void the video model
   * filled with whatever it hallucinated, or revolved around nothing. That is the
   * "soft, subject-less, stock-looking footage" symptom, and the two prompts were
   * contradicting each other to produce it.
   *
   * The guarantee is unchanged — the headline still gets somewhere legible to
   * live — but it is now bought with an off-centre subject and an open OPPOSITE
   * third, which the camera move cannot destroy.
   */
  it('requires the off-centre placement rule, and NOT the empty-centre rule it replaced', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('PLACEMENT');
    expect(system).toContain('put the subject OFF-CENTRE');
    expect(system).toContain('leave the OPPOSITE third open');
    // The headline still has to have somewhere to go — that was never the bug.
    expect(system).toMatch(/so large type can sit there/);
    expect(system).toContain('mandatory');
    // The contradiction must not come back.
    expect(system).not.toContain(
      'keep the centre third of the frame clear and uncluttered so a headline can be overlaid',
    );
    expect(system).toContain('do NOT empty the middle of the frame');
    // …and the worked example models it, so the model sees it used, not just told.
    expect(system).toContain('Example imagePrompt');
    expect(system).toMatch(/car occupying the right third with the left third open/);
  });

  /**
   * THE DEPTH REQUIREMENT — the number-one cause of "the video doesn't move".
   * An image-to-video model synthesises parallax out of separation that is
   * ALREADY in the still, so a flat, evenly-lit, single-plane product shot comes
   * back as a near-static clip with warping edges. Nothing in the old brief asked
   * for depth at all.
   */
  it('demands two separated depth planes and room for the camera to travel', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('DEPTH');
    expect(system).toMatch(/at least two clearly separated planes/);
    expect(system).toMatch(/only create movement out of\s+separation that is already in the picture/);
    expect(system).toContain('ROOM TO MOVE');
    expect(system).toMatch(/ONE STEP WIDER/);
    // The worked example carries three planes — railing -> car -> facades.
    expect(system).toMatch(/blurred iron railing in the near foreground/);
  });

  /**
   * CROP SAFETY. The still is generated 16:9 and then cover-fitted as a full-page
   * background on everything from a 9:19.5 phone to a 21:9 monitor, so a subject
   * composed to the 16:9 edges is simply cropped away on mobile.
   */
  it('states the crop-safe band for a cover-fitted full-page background', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('CROP SAFETY');
    expect(system).toMatch(/middle 60% of the width/);
    expect(system).toMatch(/middle 80% of the height/);
  });

  /**
   * THE MOTION PROMPT IS A DISTANCE, NOT A SPEED. The clip is 5 seconds stretched
   * across the whole document scroll, so a move described only as "slow" ends
   * where it started and the reader scrolls a page to watch nothing happen. This
   * field is the one used verbatim when the BRIEF described the shot itself
   * (pickCameraMove(...).explicit), so it has to carry the same discipline as the
   * canned fragments in camera-moves.ts.
   */
  it('asks for the DISTANCE the camera move completes, not an adverb', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('DISTANCE the move');
    expect(system).toMatch(/never just how fast it is/);
    expect(system).toContain('Constant speed throughout');
    expect(system).toContain('composed final frame');
  });

  /**
   * THE JOURNEY BRIEF — the answer to "it is just a car moving ahead".
   *
   * The old prompt asked, literally, for "ONE continuous camera/subject
   * movement", and that is exactly what it got: a clip stretched across a whole
   * page of scrolling in which the camera does a single verb and nothing else.
   * The fix is not "ask for more movement" — an open-ended ask produces cuts and
   * scene changes, which break the scrub. It is a CLOSED VOCABULARY of beats the
   * model sequences, so two briefs give two genuinely different films and every
   * one of them is still one unbroken take.
   */
  it('asks for a multi-beat JOURNEY from the closed vocabulary, not one move', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('`shot` is the camera\'s JOURNEY');
    expect(system).toContain('EXACTLY 3 beats');
    expect(system).toContain('closed vocabulary');
    // Every beat must be NAMED in the prompt, or the model cannot pick it — this
    // is what keeps the prompt and camera-choreography.ts from drifting apart.
    for (const beat of ALL_SHOT_BEATS) expect(system).toContain(beat);
    // …and each must carry a meaning, not just appear in the enum list.
    expect(system).toContain('`arc-around` swings laterally');
    expect(system).toContain('`pass-through` carries through a doorway');
  });

  it('pins the open/travel/land rules that make a journey scrollable', async () => {
    const system = await capturedSystemPrompt();
    // The reader RESTS on the final frame at the bottom of the page, so a film
    // that ends mid-travel ends on an arbitrary frame.
    expect(system).toContain('the LAST beat must be `pull-back` or `settle`');
    expect(system).toContain('the MIDDLE beat must');
    expect(system).toContain('Never repeat a beat back-to-back');
    // The journey has to come from the BRIEF, or every site gets the same film.
    expect(system).toContain('CHOOSE THE JOURNEY FROM THE BRIEF');
    expect(system).toContain('a restaurant is not filmed like a skatepark');
  });

  it('asks for the environment as a named place, because the camera travels through it', async () => {
    const system = await capturedSystemPrompt();
    expect(system).toContain('`environment` is the PLACE');
    expect(system).toContain('the camera travels THROUGH this place');
  });

  it('forbids stopping BETWEEN phases, not just cuts between shots', async () => {
    // A three-phase journey introduces a failure the one-move prompt could not
    // have: the model rendering three little moves with a beat of stillness
    // between them. Scrubbed, those dead frames read as the page freezing.
    const system = await capturedSystemPrompt();
    expect(system).toContain('NO stopping or pausing between');
    expect(system).toContain('ONE unbroken take through all its phases');
  });

  it('forbids text, logos and watermarks in the generated still', async () => {
    // Burnt-in type is unremovable from the finished site — the page supplies
    // its own headline over the top of this image.
    const system = await capturedSystemPrompt();
    expect(system).toMatch(/NEVER[\s\S]{0,40}text, logos, watermarks/);
  });

  it('keeps the two escape hatches: a named physical subject, or asking for video', async () => {
    // Without these it would be a blanket vertical ban, and "a landing page for
    // our SaaS — show our Bangalore roastery" would wrongly get nothing.
    const system = await capturedSystemPrompt();
    expect(system).toContain('NAMES a concrete');
    expect(system).toContain('EXPLICITLY ASKS for video');
  });

  it('returns the fallback for a functional app (explicit false)', async () => {
    fetchMock.mockResolvedValueOnce(orResponse('{"wantsScrollVideo":false}'));
    expect(await planMediaIntent('an internal metrics dashboard', cfg)).toEqual({
      ...NO_SCROLL_VIDEO,
    });
  });

  it('returns the fallback for a malformed / refusal response', async () => {
    fetchMock.mockResolvedValueOnce(orResponse('Sorry, I cannot do that.'));
    expect(await planMediaIntent('a pizza site', cfg)).toEqual({ ...NO_SCROLL_VIDEO });
  });

  it('returns the fallback when the LLM call throws (timeout / gateway down)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('gateway down'));
    await expect(planMediaIntent('a pizza site', cfg)).resolves.toEqual({ ...NO_SCROLL_VIDEO });
  });
});

describe('briefRequestsVideo — an explicit ask is not the classifier\'s to refuse', () => {
  it('recognises the exact brief the classifier wrongly refused', () => {
    expect(
      briefRequestsVideo(
        'The hero film begins outside the car at dusk and the camera then travels from outside to inside in one unbroken shot',
      ),
    ).toBe(true);
  });

  it('recognises plain video/footage asks', () => {
    expect(briefRequestsVideo('with a scroll video hero')).toBe(true);
    expect(briefRequestsVideo('use footage of the workshop')).toBe(true);
    expect(briefRequestsVideo('the camera glides across the room')).toBe(true);
  });

  /**
   * THE VOCABULARY GAP. Every phrase here names FOOTAGE, or names this feature by
   * the words a user actually reaches for, and every one of them returned false
   * before — so a user who asked for a film in plain English got a page with no
   * film and no explanation. `userRequestedFilm` reads this predicate, so a miss
   * here does not merely mis-describe the shot: it closes the whole paid path.
   */
  it('recognises the footage vocabulary users actually type', () => {
    expect(briefRequestsVideo('a cinematic scroll-scrubbed hero')).toBe(true);
    expect(briefRequestsVideo('a scroll film behind the page')).toBe(true);
    expect(briefRequestsVideo('put our showreel behind the hero')).toBe(true);
    expect(briefRequestsVideo('our show reel should play behind the hero')).toBe(true);
    expect(briefRequestsVideo('b-roll of the roastery')).toBe(true);
    expect(briefRequestsVideo('broll of the roastery')).toBe(true);
    expect(briefRequestsVideo('a time-lapse of the build')).toBe(true);
    expect(briefRequestsVideo('a timelapse of the build')).toBe(true);
    expect(briefRequestsVideo('a moving background')).toBe(true);
    expect(briefRequestsVideo('a motion background behind the copy')).toBe(true);
  });

  it('does NOT fire on vibe words that mean CSS motion', () => {
    expect(briefRequestsVideo('a cinematic, animated landing page with smooth motion')).toBe(false);
    expect(briefRequestsVideo('bold energetic brand with lots of movement')).toBe(false);
    // Deliberately still excluded: it modifies CSS animation at least as often as
    // footage ("elements drift outward in slow motion"), so it belongs with
    // "cinematic" and "animated" rather than with "showreel" and "b-roll".
    expect(briefRequestsVideo('reveal the cards in slow motion')).toBe(false);
    // Non-contiguous "moving … background" is prose, not a request.
    expect(briefRequestsVideo('a moving story on a plain background')).toBe(false);
    // And the words the previous group covers must not have been widened into
    // ordinary nouns.
    expect(briefRequestsVideo('a scrolling marquee of client logos')).toBe(false);
  });

  it('does NOT fire on a video-production company that never asks for one', () => {
    expect(briefRequestsVideo('a site for a videography studio in Berlin')).toBe(false);
  });

  it('still fires for that studio when it DOES describe a shot', () => {
    expect(briefRequestsVideo('a videography studio site where the camera moves through the set')).toBe(true);
  });
});

describe('filmAlreadyRequested — a switch is an ask, even in a silent brief', () => {
  /** The composer's "Scroll film" switch is on; the brief never mentions video. */
  async function planWith(filmAlreadyRequested: boolean): Promise<string> {
    const fetchMock = vi.fn().mockResolvedValue(orResponse(JSON.stringify({
      wantsScrollVideo: true, subject: 'car', imagePrompt: VALID_IMAGE_PROMPT,
      motionPrompt: 'slow push in', imageQuery: 'car',
    })));
    vi.stubGlobal('fetch', fetchMock);
    await planMediaIntent('a site for my Mercedes dealership', {
      apiKey: 'k', model: 'm', timeoutMs: 1000, appUrl: 'http://x',
      filmAlreadyRequested,
    });
    const [, init] = fetchMock.mock.calls[0]! as [unknown, RequestInit];
    return JSON.stringify(init);
  }

  it('tells the model not to re-litigate a film the user already switched on', async () => {
    // Eligibility now gates on an explicit request, so by the time this
    // classifier runs the decision is MADE. Without this the model would see a
    // brief with no film language, answer `wantsScrollVideo: false`, and
    // silently cancel a film the user deliberately turned on.
    expect(await planWith(true)).toContain('do not re-litigate it');
  });

  it('leaves an unrequested brief to the model — the flag is not a default', async () => {
    expect(await planWith(false)).not.toContain('do not re-litigate it');
  });
});

describe('the photographic brief must describe the FIRST frame of a travelling shot', () => {
  it('tells the model the still is where the camera STARTS, not the destination', async () => {
    const fetchMock = vi.fn().mockResolvedValue(orResponse(JSON.stringify({
      wantsScrollVideo: true, subject: 'car', imagePrompt: VALID_IMAGE_PROMPT,
      motionPrompt: 'camera moves inside', imageQuery: 'car',
    })));
    vi.stubGlobal('fetch', fetchMock);
    await planMediaIntent('camera starts outside the car and moves into the cabin', {
      apiKey: 'k', model: 'm', timeoutMs: 1000, appUrl: 'http://x',
    });
    const [, init] = fetchMock.mock.calls[0]! as [unknown, RequestInit];
    const sent = JSON.stringify(init);
    expect(sent).toContain('FIRST FRAME OF THE FILM');
    expect(sent).toContain('WHERE THE CAMERA STARTS');
  });
});
