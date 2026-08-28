// The two properties a prompt policy has to have, and neither of them is about
// wording: the blocks arrive in a KNOWN ORDER, and no two of them ARGUE.
//
// Both exist because of a measured failure. T106: `THREE_D_RULE` said "NEVER
// WRITE A NEW 3D SCENE, AND NEVER EDIT `components/three/`" and the scene-match
// block, injected thirty lines later by the same function, said authoring one
// was "ENCOURAGED, not a fallback plan". The model resolved the tie by doing
// neither — it composed a scene that appears in neither instruction. A prompt
// that contradicts itself does not produce the average of its two instructions;
// it produces an unconstrained choice, and the run that found this only looked
// fine because the unconstrained choice happened to land well.
//
// A wording test cannot catch that, because each half was individually correct.
// What catches it is a RELATION over the assembled blocks, so that is what this
// file asserts. `CONTRADICTIONS` is a list of classes, each a pair of predicates
// — one that recognises a block STATING a rule, one that recognises a block
// AFFIRMING its opposite — and it is meant to be appended to.

import { describe, expect, it } from 'vitest';
import { matchScene, renderSceneMatchPrompt } from '../sandbox/scene-catalog.js';
import {
  PROMPT_BLOCK_ORDER,
  assemblePolicyBlocks,
  buildAstraPrompt,
  type PolicyBlock,
  type PolicyBlockId,
} from './policy.js';

const BRIEF = 'a landing page for a small ceramics studio in Lisbon';

/**
 * Briefs chosen to walk every branch of the scene matcher, because the branch is
 * what used to differ: a confident subject match, a domain-only match, and a
 * brief the catalogue cannot depict at all (the ShaderGradient safety net). The
 * old block only contradicted `THREE_D_RULE` on two of the three.
 */
const SCENE_BRIEFS = [
  'a gym landing page with strength training classes',
  'a luxury watch brand',
  BRIEF,
  'a one page site for my friend',
  '',
] as const;

/** Every id the assembler can emit, in the order the policy documents. */
const ORDER: readonly PolicyBlockId[] = PROMPT_BLOCK_ORDER;

// ---------------------------------------------------------------------------
// (a) the order

describe('the assembled block order is the documented one', () => {
  it('emits the maximal 3D assembly in exactly PROMPT_BLOCK_ORDER', () => {
    const blocks = assemblePolicyBlocks(BRIEF, {
      scaffold: 'web-experience',
      projectContext: '## WORKSPACE INDEX\napp/page.tsx\n',
      dataIntent: 'database_admin',
      adminPanel: true,
      companionBackend: 'extend-web',
      apiClientPath: 'lib/api.ts',
      sharedProductFacts: 'A ceramics studio that runs weekend classes.',
      existingCodeContext: 'Stack: languages=typescript',
      mediaAssetsBlock: '\n\n--- STAGED SCROLL FILM ---\n',
      motionLevel: '3d',
      interactive3d: true,
      credentialsBlock: 'SIGN-IN CREDENTIALS: read them from process.env.',
      sceneMatchBlock: renderSceneMatchPrompt(matchScene(BRIEF)),
      moduleSpec: 'one module',
      figmaDesign: '--- FIGMA DESIGN SYSTEM ---',
      imageSpec: 'a hero with a bowl on a plinth',
      verbatimAssetPaths: ['/app/public/attachments/a.png'],
      imageAssetsBlock: '\n\n--- REAL IMAGES ---\n',
    });

    expect(blocks.map((b) => b.id)).toEqual([
      'scaffold-preamble',
      'brief',
      'structure-from-brief',
      'project-context',
      'ask-the-user',
      'data-intent',
      'admin-panel',
      'companion-backend',
      'shared-product-facts',
      'ts-only-server',
      'media-assets',
      'motion',
      'three-d',
      'credentials',
      'scene-match',
      'existing-code-context',
      'module-spec',
      'figma-design',
      'reference-design',
      'verbatim-assets',
      'image-assets',
    ]);
  });

  /**
   * Several entries are mutually exclusive by construction, so no single run can
   * carry all 25. What must hold for EVERY run is that what it does carry is a
   * subsequence — one block overtaking another is the ordering defect this list
   * exists to prevent, and it would be invisible to a per-block assertion.
   */
  it('emits a subsequence of PROMPT_BLOCK_ORDER on every branch', () => {
    const runs: Parameters<typeof assemblePolicyBlocks>[1][] = [
      {},
      { scaffold: 'web' },
      { scaffold: 'mobile', companionBackend: 'greenfield-mobile' },
      { scaffold: 'web-db', dataIntent: 'ui_only' },
      { scaffold: 'web-experience', motionLevel: 'animated' },
      { scaffold: 'web-experience', motionLevel: '3d', interactive3d: false },
      { scaffold: 'web-experience', motionLevel: '3d', mediaAssetsBlock: '\n\nFILM\n' },
      { refineWarmStart: true, motionLevel: '3d' },
      { projectContext: 'INDEX', refineWarmStart: true },
      { figmaContextPath: '/app/.figma/figma-context.json' },
      { attachmentPaths: ['/app/.attachments/1.png'] },
      { companionBackend: 'dual-mobile', sharedProductFacts: 'facts' },
    ];

    for (const extra of runs) {
      const ids = assemblePolicyBlocks(BRIEF, extra).map((b) => b.id);
      let cursor = -1;
      for (const id of ids) {
        const at = ORDER.indexOf(id, cursor + 1);
        expect(at, `${id} is out of order in ${JSON.stringify(extra)}`).toBeGreaterThan(cursor);
        cursor = at;
      }
    }
  });

  it('the mutually exclusive pairs never both appear', () => {
    const pairs: [PolicyBlockId, PolicyBlockId][] = [
      ['project-context', 'warm-refine'],
      ['no-interactive-3d', 'three-d'],
      ['figma-design', 'figma-context-path'],
      ['reference-design', 'attachment-paths'],
    ];
    const ids = assemblePolicyBlocks(BRIEF, {
      projectContext: 'INDEX',
      refineWarmStart: true,
      motionLevel: '3d',
      interactive3d: false,
      figmaDesign: 'D',
      figmaContextPath: '/p.json',
      imageSpec: 'S',
      attachmentPaths: ['/a.png'],
    }).map((b) => b.id);
    for (const [a, b] of pairs) {
      expect(ids.includes(a) && ids.includes(b)).toBe(false);
    }
  });

  it('buildAstraPrompt is the blocks joined, and nothing else', () => {
    for (const extra of [
      { scaffold: 'web-experience' as const, motionLevel: '3d' as const },
      { scaffold: 'mobile' as const, companionBackend: 'greenfield-mobile' as const },
      {},
    ]) {
      expect(buildAstraPrompt(BRIEF, extra)).toBe(
        assemblePolicyBlocks(BRIEF, extra)
          .map((b) => b.text)
          .join(''),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// (b) no two blocks contradict

/**
 * A mention is not an instruction. "do not hand-write geometry" contains
 * "hand-write geometry", and a naive substring scan would read every ban as the
 * thing it bans — which would make the whole check unusable, because a rule
 * block is mostly a list of things not to do.
 *
 * So a FORBIDDEN pattern only counts when it is AFFIRMED: the 80 characters in
 * front of it must not carry a negation. That window is deliberately short —
 * long enough to reach back over "and do not " or "never ", short enough that a
 * negation two sentences earlier does not launder an instruction.
 */
const NEGATION = /\b(?:never|not|no|don't|avoid|instead of|without|rather than|forbidden)\b[^.]{0,80}$/i;

export function affirms(text: string, pattern: RegExp): boolean {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  for (const match of text.matchAll(re)) {
    const before = text.slice(Math.max(0, (match.index ?? 0) - 80), match.index ?? 0);
    if (!NEGATION.test(before)) return true;
  }
  return false;
}

/**
 * Two patterns near each other, in either order — for a rule split over a
 * sentence. EVERY pair of occurrences is considered, not the first of each: the
 * pre-T106 block said "bespoke" three times before it said "ENCOURAGED", and a
 * first-occurrence check reads that as far apart and lets it through.
 */
function near(text: string, a: RegExp, b: RegExp, window: number): boolean {
  const at = (re: RegExp): number[] => {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    return [...text.matchAll(g)].map((m) => m.index ?? 0);
  };
  const as = at(a);
  const bs = at(b);
  return as.some((i) => bs.some((j) => Math.abs(i - j) <= window));
}

/**
 * One contradiction class: a pair of predicates over a block's text.
 *
 * `states` recognises the block that lays down the rule — a plain mention is
 * enough, because a ban states itself. `contradicts` recognises a block that
 * tells the model to do the banned thing, and it must survive being pointed at
 * the banning block itself: that is what `affirms` is for.
 *
 * Add to this list; do not narrow it. Each entry is a class of defect that has
 * either shipped or is one edit away from shipping.
 */
interface ContradictionClass {
  readonly name: string;
  readonly states: (text: string) => boolean;
  readonly contradicts: (text: string) => boolean;
}

const CONTRADICTIONS: readonly ContradictionClass[] = [
  {
    // THE ONE THAT SHIPPED. `THREE_D_RULE` bans authoring a scene; the scene
    // block used to open with "Author a bespoke scene under
    // `components/three/scenes/` ... That is the expected outcome here".
    name: '3D catalogue is frozen vs. authoring a scene',
    states: (t) => /NEVER WRITE A NEW 3D SCENE/i.test(t) || /catalogue is FROZEN/i.test(t),
    contradicts: (t) =>
      affirms(t, /\bauthor(?:ing)? (?:a|your own) (?:bespoke |new |custom )?scene\b/i) ||
      affirms(t, /\bwrite (?:a|your own) (?:bespoke |new |custom )?(?:3D )?scene\b/i) ||
      affirms(t, /\bcreate (?:a|your own) (?:bespoke|new|custom) scene\b/i),
  },
  {
    // The same defect stated as a temperature rather than an instruction. The
    // old block's exact words were "This is ENCOURAGED, not a fallback plan".
    name: 'frozen catalogue vs. a bespoke scene being encouraged',
    states: (t) => /catalogue is FROZEN/i.test(t) || /library is FROZEN/i.test(t),
    contradicts: (t) => near(t, /\bbespoke\b/i, /\bENCOURAGED\b/, 400),
  },
  {
    // Banning the FILE and leaving its REGISTRY editable bans nothing — the
    // measured run edited `scene-params.ts` and `Hero3DLoader.tsx` to register
    // the scene it had just written. `resolveSceneParams()` and
    // `<SceneBackground>` are the recipe for doing exactly that, and the old
    // block handed both over.
    name: 'components/three is frozen vs. the recipe for registering a scene',
    states: (t) =>
      /NEVER EDIT `components\/three\/`/i.test(t) || /do NOT edit `scene-params\.ts`/i.test(t),
    contradicts: (t) =>
      affirms(t, /resolveSceneParams\(\)/) ||
      affirms(t, /<SceneBackground>/) ||
      affirms(t, /\bregister(?:ing)? (?:it|the scene|a scene) in `?scene-params/i),
  },
  {
    // The composer's "Interactive 3D" switch. These two blocks are mutually
    // exclusive by construction today; if a future edit ever injects both, the
    // prompt orders the model to delete every 3D element and to make 3D carry
    // the opening viewport.
    name: 'no 3D on this page vs. this site is the 3D tier',
    states: (t) => /NO 3D ON THIS PAGE/.test(t),
    contradicts: (t) => /THIS SITE IS THE 3D TIER/.test(t),
  },
  {
    // The film and the 3D must COMPOSITE, never sit side by side. Both blocks
    // that can mention it were rewritten to say the same thing; this pins that
    // they still do.
    name: 'the 3D composites into the film vs. placing them side by side',
    states: (t) => /the 3D goes INSIDE the film/i.test(t),
    contradicts: (t) => affirms(t, /\bplace (?:them|the (?:3D|scene)) (?:side by side|next to)/i),
  },
  {
    // Structure comes from the brief. A block that reinstates a required
    // section formula takes that back.
    name: 'structure comes from the brief vs. a mandatory section list',
    states: (t) => /THE BRIEF WINS/.test(t),
    contradicts: (t) =>
      affirms(t, /\b(?:mandatory|required) section (?:list|order)\b/i) ||
      affirms(t, /\bevery page MUST have (?:the following|these) sections\b/i),
  },
];

/** Run every class over one assembly and return the violations, named. */
export function findContradictions(blocks: readonly PolicyBlock[]): string[] {
  const found: string[] = [];
  for (const klass of CONTRADICTIONS) {
    const stating = blocks.filter((b) => klass.states(b.text));
    if (stating.length === 0) continue;
    for (const block of blocks) {
      if (klass.contradicts(block.text)) {
        found.push(`${klass.name}: "${stating[0]?.id ?? '?'}" states it, "${block.id}" contradicts it`);
      }
    }
  }
  return found;
}

describe('no two injected blocks contradict each other', () => {
  it('holds for every 3D assembly, on every scene-match branch', () => {
    for (const brief of SCENE_BRIEFS) {
      const sceneMatchBlock = renderSceneMatchPrompt(matchScene(brief));
      for (const interactive3d of [true, false]) {
        for (const mediaAssetsBlock of [undefined, '\n\n--- STAGED SCROLL FILM ---\n']) {
          const blocks = assemblePolicyBlocks(brief || 'a website', {
            scaffold: 'web-experience',
            motionLevel: '3d',
            interactive3d,
            mediaAssetsBlock,
            sceneMatchBlock: interactive3d ? sceneMatchBlock : undefined,
          });
          expect(findContradictions(blocks), `brief=${JSON.stringify(brief)}`).toEqual([]);
        }
      }
    }
  });

  it('holds for the non-3D scaffolds too', () => {
    for (const scaffold of ['web', 'web-db', 'mobile', 'web-experience'] as const) {
      for (const motionLevel of [undefined, 'standard', 'animated'] as const) {
        const blocks = assemblePolicyBlocks(BRIEF, {
          scaffold,
          motionLevel,
          adminPanel: true,
          dataIntent: 'database_admin',
          companionBackend: scaffold === 'mobile' ? 'greenfield-mobile' : 'extend-web',
        });
        expect(findContradictions(blocks), `${scaffold}/${String(motionLevel)}`).toEqual([]);
      }
    }
  });

  /**
   * THE NEGATIVE CONTROL, and the reason this file is worth its runtime.
   *
   * A checker that has never fired proves nothing. This is the scene block as it
   * actually shipped before T106 — quoted from .agent/logs.md, which quotes the
   * prompt the build model was really sent — fed to the same predicates. If a
   * future edit softens the frozen-catalogue policy back to "a reference, not a
   * mandate", these are the strings it will produce, and the checker must say so.
   */
  it('FIRES on the pre-T106 scene block (the contradiction that shipped)', () => {
    const revertedSceneBlock =
      '## 3D scene — a reference, not a mandate\n\n' +
      "No catalog scene depicts this brief's subject — matched this brief's domain (score 2).\n\n" +
      'Author a bespoke scene under `components/three/scenes/` for what this site is actually ' +
      'about. That is the expected outcome here, not a consolation prize: an abstract scene worn ' +
      'for lack of a better idea is exactly what makes generated 3D sites look interchangeable. ' +
      'Read `GlassBlob.tsx` and `ShaderGradient.tsx` first — a `params?: SceneParams` prop ' +
      'resolved through `resolveSceneParams()`, background painted with `<SceneBackground>`, ' +
      'everything wrapped in `<R3FCanvas>` — then `export default`ed.\n\n' +
      '2. **Author a bespoke scene** under `components/three/scenes/` instead, when the brief ' +
      'names a concrete subject FitnessRig does not actually cover. This is ENCOURAGED, not a ' +
      'fallback plan.\n';

    const blocks = assemblePolicyBlocks(BRIEF, {
      scaffold: 'web-experience',
      motionLevel: '3d',
      interactive3d: true,
      sceneMatchBlock: revertedSceneBlock,
    });

    const found = findContradictions(blocks);
    expect(found.length).toBeGreaterThan(0);
    expect(found.join('\n')).toContain('3D catalogue is frozen vs. authoring a scene');
    expect(found.join('\n')).toContain('frozen catalogue vs. a bespoke scene being encouraged');
    expect(found.join('\n')).toContain(
      'components/three is frozen vs. the recipe for registering a scene',
    );
    // Named, so a failure message says which block is arguing with which.
    expect(found.join('\n')).toContain('"scene-match" contradicts it');
  });

  it('does not fire on a ban merely MENTIONING the thing it bans', () => {
    // `THREE_D_RULE` contains the literal words "hand-write geometry" and
    // "create a file under `components/three/scenes/`". A checker that reads a
    // prohibition as an instruction is worse than no checker.
    expect(affirms('do not hand-write geometry, materials or shaders', /hand-write geometry/)).toBe(
      false,
    );
    expect(affirms('and never author a bespoke scene', /author a bespoke scene/)).toBe(false);
    expect(affirms('Author a bespoke scene under components/three', /author a bespoke scene/i)).toBe(
      true,
    );
    // The post-T106 block says "Never write your own `<Canvas>`" — which must not
    // read as "write your own scene".
    expect(
      affirms(
        'Never write your own `<Canvas>` and never import `three` directly in PAGE code',
        /\bwrite (?:a|your own) (?:bespoke |new |custom )?(?:3D )?scene\b/i,
      ),
    ).toBe(false);
  });
});
