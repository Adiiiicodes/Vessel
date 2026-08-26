// The closed camera-move vocabulary (A2).
//
// This module is PURE, so every rule that matters is directly assertable. Three
// classes of test, in descending order of how expensive the failure is:
//
//  1. THE NO-CUTS CLAUSE. The clip is sliced into ~120 frames and scrubbed by
//     scroll position — a cut mid-clip reads as the page tearing, and burnt-in
//     text is unremovable from the finished site. Every fragment must carry it.
//  2. THE MAPPING. A wrong move is a wrong ~$0.25 film that cannot be revised
//     without a re-render.
//  3. DETERMINISM. Two identical briefs must get the same film. This is the
//     whole reason the choice was taken away from the classifier LLM.

import { describe, it, expect } from 'vitest';
import {
  pickCameraMove,
  withNoCuts,
  renderMotionPrompt,
  DEFAULT_CAMERA_MOVE,
  NO_CUTS_CLAUSE,
  type CameraMove,
} from '../camera-moves.js';

/** Every member of the union, so a new move cannot be added untested. */
const ALL_MOVES: CameraMove[] = [
  'turntable',
  'fly-through',
  'reveal-explode',
  'orbit',
  'abstract-morph',
  'dolly-in',
];

describe('renderMotionPrompt()', () => {
  it('appends the no-cuts clause to EVERY move in the vocabulary', () => {
    for (const move of ALL_MOVES) {
      const prompt = renderMotionPrompt(move, 'a chrome espresso machine');
      expect(prompt).toContain(NO_CUTS_CLAUSE);
      expect(prompt).toContain('no cuts');
      expect(prompt).toContain('one continuous shot');
      expect(prompt).toContain('no text or logos');
    }
  });

  it('substitutes the subject into the fragment', () => {
    expect(renderMotionPrompt('turntable', 'a titanium dive watch')).toContain(
      'a titanium dive watch',
    );
  });

  it('reads coherently when the planner produced no subject', () => {
    // "around ," is what a naive template gives you here.
    for (const subject of ['', '   ', undefined as unknown as string]) {
      const prompt = renderMotionPrompt('orbit', subject);
      expect(prompt).toContain('the subject');
      expect(prompt).not.toMatch(/\s,/);
      expect(prompt).toContain(NO_CUTS_CLAUSE);
    }
  });

  /**
   * DISPLACEMENT, NOT SPEED — the fix for "the video barely moves".
   *
   * The clip is 5s (`SCROLL_VIDEO_DURATION_SECONDS`) and is then stretched across
   * the ENTIRE document scroll. Five of the six fragments used to ask for "slow"
   * / "gentle" / "unhurried" / "in slow motion", which over five seconds means the
   * last frame is nearly identical to the first — the reader scrolls a whole page
   * to watch nothing happen. `turntable` was the only one that stated a distance
   * ("exactly one complete revolution") and it is now the template for all six: a
   * video model honours "one full revolution" or "ends twice as close" far more
   * reliably than it honours an adverb.
   */
  it('states the DISTANCE each move completes, never merely that it is slow', () => {
    const distanceWords =
      /(?:one full revolution|ends deep inside|clearly apart|90-degree arc|shares no shape|twice as close)/;
    for (const move of ALL_MOVES) {
      expect(renderMotionPrompt(move, 'a chrome espresso machine')).toMatch(distanceWords);
    }
  });

  it('does not reintroduce the speed adverbs that made a 5s clip look frozen', () => {
    // The exact phrasings that were measured to produce a near-static clip.
    // "gentle parallax" survives deliberately — it describes the AMOUNT of
    // parallax, not the rate at which the camera travels.
    const speedAdverbs = /\bslow cinematic\b|\bslow continuous\b|\bin slow motion\b|\bslow-morphing\b|\bunhurried\b|\bgentle steady push\b/i;
    for (const move of ALL_MOVES) {
      expect(renderMotionPrompt(move, 'a subject')).not.toMatch(speedAdverbs);
    }
  });

  /**
   * The three properties the SCRUB depends on, beyond "no cuts". Each prevents a
   * distinct, measured failure — see the table in camera-moves.ts. They live in
   * the shared clause rather than in six copies precisely so they cannot be
   * "simplified away" from one move at a time.
   */
  it('carries the constant-speed / locked-off / composed-final-frame guarantees', () => {
    for (const move of ALL_MOVES) {
      const prompt = renderMotionPrompt(move, 'a subject');
      // ScrollVideoFrames maps scroll -> frame LINEARLY, so a baked-in ease is a
      // screenful of dead scroll at each end of the page.
      expect(prompt).toContain('CONSTANT SPEED');
      expect(prompt).toContain('no speed ramp');
      // Scrubbing samples frame by frame, so handheld jitter becomes juddering.
      expect(prompt).toContain('locked-off');
      // With ScrollVideoBackground the last frame is what the reader rests on at
      // the bottom of the page, behind the footer.
      expect(prompt).toContain('the final frame must be a composed, in-focus shot');
    }
  });

  it('falls back to the default fragment for an unknown move', () => {
    // A non-TypeScript caller, or a persisted move from an older vocabulary.
    const prompt = renderMotionPrompt('helicopter-barrel-roll' as CameraMove, 'a gym');
    expect(prompt).toContain(NO_CUTS_CLAUSE);
    expect(prompt).toBe(renderMotionPrompt(DEFAULT_CAMERA_MOVE, 'a gym'));
  });
});

describe('pickCameraMove() — the business-type mapping', () => {
  const CASES: Array<{ prompt: string; subject: string; expected: CameraMove }> = [
    {
      prompt: 'a landing page for our new running shoe launch',
      subject: 'a running sneaker on a plinth',
      expected: 'turntable',
    },
    {
      prompt: 'a site for a specialty coffee roastery in Lisbon',
      subject: 'a chrome espresso machine on a cafe counter',
      expected: 'turntable',
    },
    {
      prompt: 'a website for a luxury real estate developer',
      subject: 'a modernist villa at dusk',
      expected: 'fly-through',
    },
    {
      prompt: 'a page for our boutique hotel and spa',
      subject: 'the lobby',
      expected: 'fly-through',
    },
    {
      prompt: 'a landing page for our modular drone kit — show the components and how they assemble',
      subject: 'a drone and its parts',
      expected: 'reveal-explode',
    },
    {
      prompt: 'a landing page for a boutique gym in Brooklyn',
      subject: 'an athlete mid-workout',
      expected: 'orbit',
    },
    {
      prompt: 'a site for a mountain trekking and expedition company',
      subject: 'a ridgeline at sunrise',
      expected: 'orbit',
    },
    {
      prompt: 'a portfolio site for a creative design agency',
      subject: 'an abstract sculptural form',
      expected: 'abstract-morph',
    },
    {
      prompt: 'a personal brand site for a freelance art director',
      subject: 'a studio desk',
      expected: 'abstract-morph',
    },
  ];

  for (const { prompt, subject, expected } of CASES) {
    it(`maps "${prompt.slice(0, 48)}…" to ${expected}`, () => {
      expect(pickCameraMove(prompt, subject).move).toBe(expected);
    });
  }

  it('falls back to the default when nothing in the brief matches', () => {
    const out = pickCameraMove('a website for my thing', 'the thing');
    expect(out.move).toBe(DEFAULT_CAMERA_MOVE);
    expect(out.move).toBe('dolly-in');
    expect(out.rationale).toMatch(/nothing in the brief/);
  });

  it('scores hits rather than taking the first match', () => {
    // 'interior' alone is a fly-through; the components language outweighs it.
    expect(
      pickCameraMove(
        'show the interior components, the assembly and the exploded parts',
        'an engine',
      ).move,
    ).toBe('reveal-explode');
  });

  it('breaks a tie by table order, not by input order', () => {
    // 'restaurant' (turntable) vs 'interior' (fly-through) — one hit each, and
    // turntable is the earlier rule. Flipping the words must not flip the move.
    expect(pickCameraMove('a restaurant interior', '').move).toBe('turntable');
    expect(pickCameraMove('an interior for a restaurant', '').move).toBe('turntable');
  });

  it('reads the subject as well as the prompt', () => {
    // The classifier often puts the only concrete noun in `subject`.
    expect(pickCameraMove('a landing page', 'a modernist villa interior').move).toBe('fly-through');
  });

  it('is case-insensitive', () => {
    expect(pickCameraMove('A LUXURY REAL ESTATE DEVELOPER', '').move).toBe('fly-through');
  });
});

describe('pickCameraMove() — the properties that make it worth having', () => {
  it('is deterministic — the same brief always yields the same film', () => {
    const brief = ['a landing page for our new running shoe launch', 'a sneaker'] as const;
    const first = pickCameraMove(...brief);
    for (let i = 0; i < 25; i += 1) {
      expect(pickCameraMove(...brief)).toEqual(first);
    }
  });

  it('always returns a motion prompt carrying the no-cuts instruction', () => {
    const prompts = [
      'a landing page for our new running shoe launch',
      'a luxury real estate developer',
      'a design agency portfolio',
      'a boutique gym',
      'a modular drone kit',
      'a website for my thing',
      '',
    ];
    for (const prompt of prompts) {
      expect(pickCameraMove(prompt, '').motionPrompt).toContain(NO_CUTS_CLAUSE);
    }
  });

  it('never throws on malformed input (non-TypeScript callers)', () => {
    expect(() => pickCameraMove(undefined as unknown as string, null as unknown as string)).not.toThrow();
    const out = pickCameraMove(7 as unknown as string, {} as unknown as string);
    expect(out.move).toBe(DEFAULT_CAMERA_MOVE);
    expect(out.motionPrompt).toContain(NO_CUTS_CLAUSE);
  });

  it('always returns a move that is in the published vocabulary', () => {
    for (const prompt of ['a gym', 'a villa', 'an agency', 'a sneaker', 'a drone kit', 'x']) {
      expect(ALL_MOVES).toContain(pickCameraMove(prompt, '').move);
    }
  });
});

describe('explicit camera direction outranks the subject-type table', () => {
  it('honours an outside-to-inside brief on a car (which would otherwise orbit)', () => {
    const explicit = pickCameraMove(
      'the camera starts on the exterior of the car and goes inside the cabin without any cuts',
      'Mercedes S-Class',
    );
    expect(explicit.move).toBe('fly-through');
    expect(explicit.rationale).toContain('explicit camera direction');
    // …and the same subject with no stated shot still uses the table.
    expect(pickCameraMove('a landing page for a luxury car brand', 'Mercedes S-Class').move).toBe(
      'orbit',
    );
  });

  it('keeps the no-cuts guarantee on an explicitly chosen move', () => {
    const choice = pickCameraMove('the camera flies through the showroom', 'showroom');
    expect(choice.motionPrompt).toContain('no cuts');
  });

  it('does not treat ordinary marketing copy as a camera direction', () => {
    // "inside" as prose, not as a shot — must fall through to the table.
    const choice = pickCameraMove(
      'discover what is inside every bottle: real fruit, no additives',
      'juice bottle',
    );
    expect(choice.rationale).not.toContain('explicit camera direction');
  });
});

describe('withNoCuts — an explicit shot keeps the single-take guarantee', () => {
  it('appends the clause to a brief-authored description', () => {
    const out = withNoCuts('the camera starts outside the car and glides into the cabin');
    expect(out).toContain('into the cabin');
    expect(out).toContain('no cuts');
  });

  it('does not duplicate a clause the description already carries', () => {
    const out = withNoCuts('push into the cabin, one continuous shot, no cuts');
    expect(out.match(/no cuts/gi)).toHaveLength(1);
  });

  it('returns empty for empty input so the caller falls back to the vocabulary', () => {
    expect(withNoCuts('   ')).toBe('');
  });

  it('marks explicit vs inferred so the caller knows which to trust', () => {
    expect(pickCameraMove('the camera goes inside the cabin', 'car').explicit).toBe(true);
    expect(pickCameraMove('a landing page for a car brand', 'car').explicit).toBe(false);
  });
});
