// Multi-beat camera choreography.
//
// This module is PURE and every rule in it is directly assertable. The tests are
// ordered by how expensive the failure is:
//
//  1. THE CONTINUITY GUARANTEES. The clip is sliced into frames and scrubbed by
//     scroll position. A cut reads as the page tearing; a pause between phases
//     reads as a screenful of dead scroll. Both clauses must survive every path.
//  2. THE REPAIRS. A classifier proposal that is wrong in a way we did not catch
//     costs a real ~$0.40 render that cannot be revised without re-rendering.
//  3. THE ARC. Every journey must open somewhere and land somewhere — the final
//     frame is what a reader rests on at the bottom of the page.
//  4. DETERMINISM. Two identical briefs must get the same film.

import { describe, it, expect } from 'vitest';
import {
  ALL_SHOT_BEATS,
  CONTINUOUS_JOURNEY_CLAUSE,
  DEFAULT_CHOREOGRAPHY,
  MAX_BEATS,
  MIN_BEATS,
  beatRole,
  isShotBeat,
  normalizeBeats,
  renderChoreography,
  resolveChoreography,
  type ShotBeat,
} from '../camera-choreography.js';
import { NO_CUTS_CLAUSE, type CameraMove } from '../camera-moves.js';

const ALL_MOVES: CameraMove[] = [
  'turntable',
  'fly-through',
  'reveal-explode',
  'orbit',
  'abstract-morph',
  'dolly-in',
];

const SUBJECT = 'a Mercedes S-Class';
const ENVIRONMENT = 'a wet cobbled street at dusk';

function render(beats: readonly ShotBeat[], move?: CameraMove): string {
  return renderChoreography({
    beats,
    subject: SUBJECT,
    environment: ENVIRONMENT,
    durationSeconds: 8,
    ...(move !== undefined ? { move } : {}),
  });
}

// ---------------------------------------------------------------------------
// 1. Continuity guarantees
// ---------------------------------------------------------------------------

describe('continuity guarantees', () => {
  it('carries both the no-cuts clause and the journey clause on every default journey', () => {
    for (const move of ALL_MOVES) {
      const prompt = render(DEFAULT_CHOREOGRAPHY[move]);
      expect(prompt, move).toContain(NO_CUTS_CLAUSE);
      expect(prompt, move).toContain(CONTINUOUS_JOURNEY_CLAUSE);
    }
  });

  it('carries both clauses for every single beat rendered on its own', () => {
    for (const beat of ALL_SHOT_BEATS) {
      const prompt = render([beat]);
      expect(prompt, beat).toContain(NO_CUTS_CLAUSE);
      expect(prompt, beat).toContain(CONTINUOUS_JOURNEY_CLAUSE);
    }
  });

  it('spells out "without stopping" inline for every middle beat', () => {
    // The trailing clause says it too, but the inline repeat is the one that
    // survives a model that skims. A three-beat journey has exactly one middle.
    const prompt = render(['establish', 'push-in', 'settle']);
    expect(prompt).toContain('without stopping it then');
  });

  it('never promises an ease, a hold or a stop', () => {
    for (const move of ALL_MOVES) {
      const prompt = render(DEFAULT_CHOREOGRAPHY[move]).toLowerCase();
      // "never stops" / "no ease-in" are the negations and are expected; the
      // bare instruction forms are what would produce dead scroll.
      expect(prompt, move).not.toMatch(/\bpauses briefly\b/);
      expect(prompt, move).not.toMatch(/\bholds for\b/);
      expect(prompt, move).not.toMatch(/\bcomes to a stop\b/);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. The repairs
// ---------------------------------------------------------------------------

describe('normalizeBeats', () => {
  it('returns null for anything that is not an array', () => {
    for (const bad of [null, undefined, 'establish', 42, {}, true]) {
      expect(normalizeBeats(bad)).toBeNull();
    }
  });

  it('returns null when no member of the array is a known beat', () => {
    expect(normalizeBeats(['zoom-blur', 'whip-pan', 7, null])).toBeNull();
    expect(normalizeBeats([])).toBeNull();
  });

  it('drops unknown beats rather than guessing at them', () => {
    const beats = normalizeBeats(['establish', 'zoom-blur', 'push-in', 'settle']);
    expect(beats).toEqual(['establish', 'push-in', 'settle']);
  });

  it('collapses adjacent duplicates', () => {
    expect(normalizeBeats(['push-in', 'push-in', 'push-in', 'settle'])).toEqual([
      'push-in',
      'settle',
    ]);
  });

  it('keeps a non-adjacent repeat, which is a legitimate there-and-back', () => {
    expect(normalizeBeats(['push-in', 'arc-around', 'push-in', 'settle'])).toEqual([
      'push-in',
      'arc-around',
      'push-in',
      'settle',
    ]);
  });

  it('gives a journey that opens on a landing beat somewhere to come from', () => {
    const beats = normalizeBeats(['pull-back', 'settle']);
    expect(beats?.[0]).toBe('establish');
    expect(beats && beatRole(beats[0] as ShotBeat)).toBe('open');
  });

  it('appends a landing beat when the journey ends mid-motion', () => {
    const beats = normalizeBeats(['establish', 'arc-around']);
    expect(beats).toEqual(['establish', 'arc-around', 'settle']);
  });

  it('replaces rather than appends when a full-length journey does not land', () => {
    const beats = normalizeBeats(['establish', 'push-in', 'arc-around', 'crane-up']);
    expect(beats).toHaveLength(MAX_BEATS);
    expect(beats && beatRole(beats[beats.length - 1] as ShotBeat)).toBe('land');
  });

  it('clamps an over-long journey to MAX_BEATS and still lands', () => {
    const beats = normalizeBeats([
      'establish',
      'push-in',
      'arc-around',
      'sweep-past',
      'crane-up',
      'crane-down',
      'pull-back',
    ]);
    expect(beats).not.toBeNull();
    expect(beats!.length).toBeLessThanOrEqual(MAX_BEATS);
    expect(beatRole(beats![beats!.length - 1] as ShotBeat)).toBe('land');
  });

  it('expands a single beat into a real journey', () => {
    expect(normalizeBeats(['settle'])).toEqual(['establish', 'settle']);
    const fromEstablish = normalizeBeats(['establish']);
    expect(fromEstablish).not.toBeNull();
    expect(fromEstablish!.length).toBeGreaterThanOrEqual(MIN_BEATS);
    expect(beatRole(fromEstablish![fromEstablish!.length - 1] as ShotBeat)).toBe('land');
  });

  it('always returns a journey within the documented bounds that lands', () => {
    const proposals: unknown[] = [
      ['establish'],
      ['settle'],
      ['pull-back'],
      ['push-in', 'push-in'],
      ['crane-up', 'crane-down', 'crane-up', 'crane-down', 'crane-up'],
      ['zoom-blur', 'settle'],
      ['establish', 'pass-through', 'arc-around', 'sweep-past'],
    ];
    for (const proposal of proposals) {
      const beats = normalizeBeats(proposal);
      expect(beats, JSON.stringify(proposal)).not.toBeNull();
      expect(beats!.length).toBeGreaterThanOrEqual(MIN_BEATS);
      expect(beats!.length).toBeLessThanOrEqual(MAX_BEATS);
      expect(beatRole(beats![beats!.length - 1] as ShotBeat)).toBe('land');
      expect(beats!.every(isShotBeat)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. The arc
// ---------------------------------------------------------------------------

describe('DEFAULT_CHOREOGRAPHY', () => {
  it('covers every move in the camera vocabulary', () => {
    for (const move of ALL_MOVES) {
      expect(DEFAULT_CHOREOGRAPHY[move], move).toBeDefined();
    }
  });

  it('gives every move a real journey — never a single beat', () => {
    for (const move of ALL_MOVES) {
      const beats = DEFAULT_CHOREOGRAPHY[move];
      expect(beats.length, move).toBeGreaterThanOrEqual(MIN_BEATS);
      expect(beats.length, move).toBeLessThanOrEqual(MAX_BEATS);
    }
  });

  it('lands every move on a composed final frame', () => {
    for (const move of ALL_MOVES) {
      const beats = DEFAULT_CHOREOGRAPHY[move];
      expect(beatRole(beats[beats.length - 1] as ShotBeat), move).toBe('land');
    }
  });

  it('never opens a move on a landing beat', () => {
    for (const move of ALL_MOVES) {
      expect(beatRole(DEFAULT_CHOREOGRAPHY[move][0] as ShotBeat), move).not.toBe('land');
    }
  });

  it('crosses real distance — every move carries at least one travel beat', () => {
    for (const move of ALL_MOVES) {
      const hasTravel = DEFAULT_CHOREOGRAPHY[move].some((b) => beatRole(b) === 'travel');
      expect(hasTravel, move).toBe(true);
    }
  });

  it('survives normalization unchanged — the defaults are already legal', () => {
    for (const move of ALL_MOVES) {
      const beats = [...DEFAULT_CHOREOGRAPHY[move]];
      expect(normalizeBeats(beats), move).toEqual(beats);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Rendering
// ---------------------------------------------------------------------------

describe('renderChoreography', () => {
  it('leaves no unsubstituted placeholder on any beat', () => {
    for (const beat of ALL_SHOT_BEATS) {
      expect(render([beat]), beat).not.toContain('{');
    }
  });

  it('leaves no unsubstituted placeholder when subject and environment are empty', () => {
    for (const move of ALL_MOVES) {
      const prompt = renderChoreography({
        beats: DEFAULT_CHOREOGRAPHY[move],
        subject: '',
        environment: '',
        move,
      });
      expect(prompt, move).not.toContain('{');
      expect(prompt, move).toContain('the subject');
    }
  });

  it('substitutes the subject and the environment into the journey', () => {
    const prompt = render(['establish', 'push-in', 'settle']);
    expect(prompt).toContain(SUBJECT);
    expect(prompt).toContain(ENVIRONMENT);
  });

  it('orders the phases with connectives so they read as a sequence, not alternatives', () => {
    const prompt = render(['establish', 'push-in', 'arc-around', 'settle']);
    const opens = prompt.indexOf('the camera opens wide');
    const then = prompt.indexOf('without stopping it then');
    const finally_ = prompt.indexOf('and finally it');
    expect(opens).toBeGreaterThanOrEqual(0);
    expect(then).toBeGreaterThan(opens);
    expect(finally_).toBeGreaterThan(then);
  });

  it('states the clip length when given one', () => {
    expect(render(['establish', 'settle'])).toContain('8-second take');
  });

  it('omits the clip length rather than emitting NaN when it is absent', () => {
    const prompt = renderChoreography({
      beats: ['establish', 'settle'],
      subject: SUBJECT,
    });
    expect(prompt).not.toContain('NaN');
    expect(prompt).toContain('one continuous take');
  });

  it('adds the subject-side action only for the moves that have one', () => {
    expect(render(DEFAULT_CHOREOGRAPHY['reveal-explode'], 'reveal-explode')).toContain(
      'separate and drift steadily apart',
    );
    expect(render(DEFAULT_CHOREOGRAPHY['abstract-morph'], 'abstract-morph')).toContain(
      'morph continuously',
    );
    expect(render(DEFAULT_CHOREOGRAPHY['dolly-in'], 'dolly-in')).not.toContain(
      'separate and drift steadily apart',
    );
  });

  it('returns an empty string when there is nothing to film', () => {
    expect(renderChoreography({ beats: [], subject: SUBJECT })).toBe('');
    expect(
      renderChoreography({ beats: ['nope' as unknown as ShotBeat], subject: SUBJECT }),
    ).toBe('');
  });

  it('is deterministic — the same journey renders byte-identically', () => {
    for (const move of ALL_MOVES) {
      expect(render(DEFAULT_CHOREOGRAPHY[move], move)).toBe(
        render(DEFAULT_CHOREOGRAPHY[move], move),
      );
    }
  });

  it('renders a different film for a different journey', () => {
    // The whole point of the module: two briefs must be able to differ.
    expect(render(['establish', 'arc-around', 'crane-up'])).not.toBe(
      render(['establish', 'push-in', 'settle']),
    );
  });
});

// ---------------------------------------------------------------------------
// 5. resolveChoreography — the dynamism/safety trade
// ---------------------------------------------------------------------------

describe('resolveChoreography', () => {
  it('honours a usable planner proposal', () => {
    const { beats, fromPlanner } = resolveChoreography('dolly-in', [
      'establish',
      'sweep-past',
      'pull-back',
    ]);
    expect(fromPlanner).toBe(true);
    expect(beats).toEqual(['establish', 'sweep-past', 'pull-back']);
  });

  it('repairs a nearly-usable proposal rather than discarding it', () => {
    const { beats, fromPlanner } = resolveChoreography('orbit', ['arc-around', 'crane-up']);
    expect(fromPlanner).toBe(true);
    expect(beatRole(beats[beats.length - 1] as ShotBeat)).toBe('land');
  });

  it('falls back to the move default when the proposal is unusable', () => {
    for (const bad of [undefined, null, [], ['nonsense'], 'establish', 3]) {
      const { beats, fromPlanner } = resolveChoreography('fly-through', bad);
      expect(fromPlanner, JSON.stringify(bad)).toBe(false);
      expect(beats).toEqual([...DEFAULT_CHOREOGRAPHY['fly-through']]);
    }
  });

  it('falls back to a journey for an unknown move', () => {
    const { beats } = resolveChoreography('not-a-move' as CameraMove, null);
    expect(beats).toEqual([...DEFAULT_CHOREOGRAPHY['dolly-in']]);
  });

  it('never hands back a reference into the frozen defaults', () => {
    const { beats } = resolveChoreography('turntable', null);
    beats.push('settle');
    expect(DEFAULT_CHOREOGRAPHY['turntable']).toHaveLength(3);
  });

  it('is deterministic', () => {
    expect(resolveChoreography('orbit', null).beats).toEqual(
      resolveChoreography('orbit', null).beats,
    );
  });
});
