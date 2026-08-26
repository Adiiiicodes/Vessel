// Motion routing — the composer's standard/animated/3D selector must reach BOTH
// the staged template and the build prompt, and must be inert when absent.
//
// These are the regression guards for the two ways this feature can break
// silently in production:
//   1. The prompt and the staged template DISAGREE (the model is told to edit a
//      motion library that was never staged, or vice versa) — an unrecoverable
//      mismatch the model cannot diagnose from inside the container.
//   2. A standard/mobile/DB generation picks up motion behavior it never asked
//      for — a regression on the paths that carry ~all of today's traffic.

import { describe, it, expect } from 'vitest';
import {
  buildAstraPrompt,
  parseMotionMarker,
  FUNCTIONALITY_AUDIT_PROMPT,
  type MotionLevel,
} from './pipeline.service.js';

/**
 * The exact template-selection rule from stageStarterTemplate.
 *
 * `adminPanel` defaults to `false` so every pre-existing call site below is
 * unaffected — the fix (night3/admin-db-precedence, 2026-08-05) only changes
 * behavior when an admin panel is actually requested; see
 * `dual-target-admin-panel.test.ts`'s "admin panel template precedence" block
 * for the adminPanel=true matrix (including the 3d→animated downgrade).
 */
function templateFor(
  engine: 'anton' | 'dax',
  motionLevel: MotionLevel,
  needsDatabase: boolean,
  adminPanel = false,
): string {
  return engine === 'dax'
    ? 'mobile-expo'
    : adminPanel
      ? 'web-crud-db'
      : motionLevel === 'animated' || motionLevel === '3d'
        ? 'web-experience'
        : needsDatabase
          ? 'web-crud-db'
          : 'web-blank';
}

/** The exact scaffold-selection rule from the buildAstraPrompt call site. */
function scaffoldFor(
  platform: 'web' | 'mobile',
  motionLevel: MotionLevel,
  needsDatabase: boolean,
): 'web' | 'web-db' | 'mobile' | 'web-experience' {
  const isMotion = motionLevel === 'animated' || motionLevel === '3d';
  return platform === 'mobile'
    ? 'mobile'
    : isMotion
      ? 'web-experience'
      : needsDatabase
        ? 'web-db'
        : 'web';
}

describe('motion template selection', () => {
  it('routes animated and 3d web builds to web-experience', () => {
    expect(templateFor('anton', 'animated', false)).toBe('web-experience');
    expect(templateFor('anton', '3d', false)).toBe('web-experience');
  });

  it('keeps standard web builds on the existing templates', () => {
    expect(templateFor('anton', 'standard', false)).toBe('web-blank');
    expect(templateFor('anton', 'standard', true)).toBe('web-crud-db');
  });

  it('prefers the motion template over the DB template — WITHOUT an admin panel', () => {
    // A motion build is a landing/marketing site: a stray "sign up" in the
    // prompt must not swap the staged template out from under the preamble.
    // This is unchanged by the admin-panel fix below: only `adminPanel: true`
    // (not a bare `needsDatabase` from prompt keywords) forces the DB template
    // over motion — see webScaffoldFor's doc comment for why companionBackend/
    // dual builds still need motion to win here.
    expect(templateFor('anton', '3d', true)).toBe('web-experience');
  });

  it('an ADMIN PANEL outranks motion — the panel needs the real lib/db/schema.ts', () => {
    // This is the night3/admin-db-precedence fix: before it, this returned
    // 'web-experience' (no db layer at all), so provisionAppDatabase found
    // nothing to provision and the panel's DB capability never turned on.
    expect(templateFor('anton', '3d', true, true)).toBe('web-crud-db');
    expect(templateFor('anton', 'animated', true, true)).toBe('web-crud-db');
    expect(templateFor('anton', 'standard', true, true)).toBe('web-crud-db');
    // Even with no OTHER database signal at all — admin_panel alone forces it
    // (dataIntentNeedsAdminPanel / spec.adminPanel already force needsDatabase
    // upstream, but the template rule itself must not depend on that plumbing).
    expect(templateFor('anton', '3d', false, true)).toBe('web-crud-db');
  });

  it('never applies motion to a mobile build', () => {
    expect(templateFor('dax', '3d', false)).toBe('mobile-expo');
    expect(templateFor('dax', 'animated', true)).toBe('mobile-expo');
  });

  it('keeps the staged template and the prompt scaffold in lock-step', () => {
    // The #1 unrecoverable failure: the preamble describes a workspace that was
    // never staged. Enforce the two rules agree across the whole matrix.
    const levels: MotionLevel[] = ['standard', 'animated', '3d'];
    for (const level of levels) {
      for (const db of [false, true]) {
        const template = templateFor('anton', level, db);
        const scaffold = scaffoldFor('web', level, db);
        expect(scaffold === 'web-experience').toBe(template === 'web-experience');
      }
    }
  });
});

describe('buildAstraPrompt motion directives', () => {
  const base = 'a landing page for a running shoe brand';

  it('leaves a standard build byte-identical', () => {
    // Guards the ~all-of-today's-traffic path against prompt drift.
    const without = buildAstraPrompt(base, { scaffold: 'web' });
    expect(buildAstraPrompt(base, { scaffold: 'web', motionLevel: 'standard' })).toBe(without);
    expect(buildAstraPrompt(base, { scaffold: 'web', motionLevel: undefined })).toBe(without);
    expect(without).not.toMatch(/MOTION:/);
  });

  it('adds the motion rules for an animated build but never orders a 3D hero', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: 'animated' });
    expect(p).toMatch(/MOTION:/);
    expect(p).toMatch(/components\/motion/);
    // THREE_D_RULE must NOT reach the 2D tier — no scroll-driven 3D, no offline-3D
    // warnings. It may still point at the 3D already on the staged page: that
    // guidance is what stops the model half-removing it and leaving a dangling import.
    // The pointer is by DIRECTORY, not by component name, precisely so naming the
    // 3d tier's story component here cannot read as an order to build one.
    expect(p).not.toMatch(/Scene3DStory/);
    expect(p).not.toMatch(/Environment preset/);
    // REWORDED 2026-08-16: the old text led with "keep AT MOST ONE of them",
    // which on a film-only build was the loudest 3D instruction in the prompt
    // and read as permission to keep exactly one. It now leads with the
    // deletion; the at-most-one ceiling for the 2D tier survives after it.
    expect(p).toMatch(/Delete every one you do not deliberately want, COMPLETELY/);
    expect(p).toMatch(/keep AT MOST ONE, and only if the brief genuinely calls/);
  });

  it('offers the 3d tier BOTH a hero and a scroll-driven story', () => {
    // The whole point of the 3d tier: a decorative hero alone is what the tier used to
    // produce, and it was indistinguishable from `animated`.
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/MOTION:/);
    expect(p).toMatch(/Hero3D/);
    expect(p).toMatch(/Scene3DStory/);
    expect(p).toMatch(/SCRUBS it with the scroll/);
    // Budget guard: exactly one of each, never more. Worded as "standing scene"
    // since <Scene3DBackdrop> joined <Hero3D>/<Product3D> in that slot — the
    // ceiling is unchanged, the set it ranges over grew by one.
    expect(p).toMatch(/ONE standing scene/);
    expect(p).toMatch(/Hero3D OR Product3D OR Scene3DBackdrop/);
    // The scene must depict the product — the lever that stops every industry
    // getting the same abstract orb.
    expect(p).toMatch(/DEPICTS THE PRODUCT/);
    expect(p).toMatch(/RocketVehicle/);
    // The offline trap that renders a blank page with a green build.
    expect(p).toMatch(/Environment preset/);
  });

  /**
   * THE DOMAIN SCENES, and the contradiction their absence created. The block
   * used to list 6 SUBJECT + 10 ABSTRACT scenes and then say "Only if NONE of
   * those fit the product, fall back to an ABSTRACT scene" — so a gym, a clinic,
   * a bakery or a florist was explicitly instructed to pick an abstract blob,
   * which is the exact defect the section exists to prevent. Worse, the scene
   * block from `scene-catalog.ts` had ALREADY matched FitnessRig / MedicalHelix /
   * CulinaryTable / EcoBloom for those briefs, so the two blocks in the same
   * prompt disagreed with each other.
   */
  it('names all twelve DOMAIN scenes, so an industry site is not sent to an abstract blob', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    for (const scene of [
      'FitnessRig',
      'CulinaryTable',
      'FinanceFlow',
      'TravelHorizon',
      'AudioWaves',
      'FashionFabric',
      'ArchStructure',
      'EduOrbit',
      'MedicalHelix',
      'GameGrid',
      'EcoBloom',
      'LuxuryPrism',
    ]) {
      expect(p).toContain(scene);
    }
    // The fallback sentence must range over BOTH lists, not just the subject one.
    expect(p).toMatch(/ONLY if neither list fits/);
    expect(p).toMatch(/an abstract\s+scene is the fallback for a product you cannot show, never the default/);
  });

  /**
   * A GREEN BUILD THAT RENDERS NOTHING — the same failure class as the offline
   * drei table, and now the likelier of the two: DeepSeek's training data is full
   * of r180-era TSL, `three@0.170`'s exports map really does resolve `./webgpu`
   * and `./tsl`, and `@types/three` types both. So `tsc --noEmit` and
   * `next build` stay GREEN and the hero is a blank canvas with a clean console.
   */
  it('bans the WebGPU/TSL entry points that resolve but cannot render here', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/three\/webgpu/);
    expect(p).toMatch(/three\/tsl/);
    expect(p).toMatch(/WebGPURenderer/);
    expect(p).toMatch(/the build stays GREEN/);
    // …and it says what to write INSTEAD, or the model has nowhere to go.
    expect(p).toMatch(/THREE\.ShaderMaterial/);
  });

  /**
   * `renderSceneMatchPrompt()` covers params and framing well, but it is skipped
   * when the "Interactive 3D" switch is off and on a refine whose prompt matched
   * no scene. THREE_D_RULE fires in BOTH of those cases, so without these the
   * page ships an unbranded, default-framed scene.
   */
  it('always carries the params brand contract and the bleed framing lever', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/BRAND THE SCENE/);
    expect(p).toMatch(/params=\{\{ primary, accent, background, density, speed, variant, look \}\}/);
    expect(p).toMatch(/frame="bleed"/);
    expect(p).toMatch(/rounded-\* border/);
  });

  /**
   * PRECEDENCE. A '3d' build can also get a staged scroll film, and this block and
   * `renderScrollVideoPrompt` are both injected into that build's prompt — so they
   * have to order the SAME composition or the model is handed a contradiction.
   *
   * That composition used to be "the film wins, drop the scene". It is now the
   * COMPOSITE: nested, the film is the environment and the scene is geometry
   * moving through it, and the scene layer suppresses its own poster and scrim
   * (components/media/substrate-context.ts). Side by side is still refused, and so
   * are Hero3D/Product3D, which stand in the flow behind their own copy.
   */
  it('orders the film+3D composite, nested, and still refuses them side by side', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/the 3D goes INSIDE the film/);
    expect(p).toMatch(/<ScrollVideoBackground src="\.\.\." overlay="soft"><Scene3DBackdrop/);
    expect(p).toMatch(/keep the SCENE SPARSE/);
    expect(p).toMatch(/Do NOT place them side by side/);
    expect(p).toMatch(/no <Hero3D> or <Product3D> at all on such a page/);
    // The old flat refusal must not survive alongside the new instruction.
    expect(p).not.toMatch(/the FILM owns the hero/);
    // …and this rule must DEFER to the staged-film block rather than restate the
    // contract. Two descriptions of one novel composition is what sent
    // generation 996d1090 into the component sources for 600s.
    expect(p).toMatch(/WHOLE contract/);
    expect(p).toMatch(/no reason to open the component source/);
  });

  /**
   * WRITE EARLY — the prompt-side fix for a build turn that read for ten minutes
   * and wrote nothing. Every tier gets the deadline; only the WEB tiers get the
   * curated-library clause, because naming `components/motion` in the mobile
   * prompt is itself a defect (see the mobile guard below).
   */
  it('tells every web tier to write early and to leave the curated libraries alone', () => {
    for (const scaffold of ['web', 'web-experience', 'web-db'] as const) {
      const p = buildAstraPrompt(base, { scaffold, motionLevel: 'animated' });
      expect(p).toMatch(/WRITE SOMETHING EARLY/);
      expect(p).toMatch(/CANCELLED if it goes ten minutes without writing a file/);
      expect(p).toMatch(/DO NOT READ THE CURATED COMPONENT LIBRARIES/);
    }
  });

  /**
   * WHERE the 3D goes, not just which component draws it.
   *
   * A 3D build shipped with a plain <img> hero, a second plain-image section,
   * and the scene buried mid-page reading as an ornament. The rule named the
   * four entry points but never said the opening viewport belongs to the 3D, so
   * the model put the easy thing first.
   */
  it('puts the 3D in the opening viewport and keeps photos out of it', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/THE 3D IS THE FIRST THING THE VISITOR SEES/);
    expect(p).toMatch(/NEVER by a plain <img>/);
    expect(p).toMatch(/never as the only visual idea in two consecutive sections/);
  });

  /**
   * THE FROZEN CATALOGUE. A build asked to depict a car workshop found no
   * workshop scene, wrote components/three/scenes/VantageWorkshop.tsx over six
   * edits, and edited scene-params.ts and Hero3DLoader.tsx to register it —
   * hand-written WebGL in place of the film that was meant to carry the page.
   *
   * Nothing forbade it: "pick a scene that DEPICTS the product" plus a
   * catalogue with no workshop is an unsatisfiable brief, and the r3f skill
   * documented the escape hatch. Both halves are pinned here — the ban, and the
   * instruction that replaces it, because a prohibition with no alternative
   * just sends the model somewhere else.
   */
  it('forbids authoring a scene and says what to do instead', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/NEVER WRITE A NEW 3D SCENE/);
    for (const f of ['components/three/scenes/', 'scene-params.ts', 'Hero3DLoader.tsx']) {
      expect(p).toContain(f);
    }
    // The alternative is the load-bearing half.
    expect(p).toMatch(/pick the closest\s+one and BRAND it through `params`/);
  });

  /**
   * PRECEDENCE. THREE_D_RULE fires on motionLevel==='3d' alone, so on a build
   * that ALSO has a staged film it used to order a 3D opening while the
   * staged-film block ordered a film opening — a contradiction the model
   * resolved by building 3D and ignoring the film.
   */
  it('yields the opening viewport to a staged film when there is one', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/UNLESS A FILM WAS STAGED/);
    expect(p).toMatch(/that block WINS/);
    // …and still claims the opening when there is no film.
    expect(p).toMatch(/With no film, the opening viewport is carried by the 3D/);
  });

  it('does NOT order a 3D hero on an animated build', () => {
    // The animated tier stages the same template but has no three.js budget —
    // naming a 3D hero there would send it importing components/three on a 2D page.
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: 'animated' });
    expect(p).not.toMatch(/THE 3D IS THE FIRST THING THE VISITOR SEES/);
  });

  it('gives MOBILE the deadline but never names the DOM libraries', () => {
    const p = buildAstraPrompt(base, { scaffold: 'mobile' });
    expect(p).toMatch(/WRITE SOMETHING EARLY/);
    expect(p).not.toMatch(/DO NOT READ THE CURATED COMPONENT LIBRARIES/);
  });

  it('tells a motion build it has no database', () => {
    // web-experience has no Drizzle/Neon layer and forbids new deps, so an
    // unwarned model fakes a signup in React state that dies on refresh.
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: 'animated' });
    expect(p).toMatch(/NO database/);
  });

  it('tells a motion build the motion libraries are installed', () => {
    // The blank template forbids ALL new deps; the motion template must not
    // inherit that or the model refuses to use its own component library.
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: 'animated' });
    expect(p).toMatch(/components\/motion\/ and components\/three\//);
    expect(p).toMatch(/ARE installed/);
  });

  it('still carries the scaffold and user prompt', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toContain(base);
    expect(p).toMatch(/Now build this:/);
  });

  it('applies the directives on refine, where there is no scaffold', () => {
    // Refine has no scaffold preamble; without this the model silently loses the
    // composition rules on every follow-up turn and starts hand-rolling motion.
    const p = buildAstraPrompt('make the hero bolder', { motionLevel: '3d' });
    expect(p).toMatch(/MOTION:/);
    expect(p).toMatch(/Hero3D/);
  });

  it('states no required step count for the scroll story', () => {
    // Founder feedback: "we do not always want that four step on scroll three
    // element section". The tier keeps the story as a TOOL; the number of steps
    // (and whether there is a story at all) now comes from the brief.
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/NO required step count/);
    expect(p).toMatch(/as many steps as the story genuinely has/);
    expect(p).toMatch(/LEAVE IT OUT/);
    expect(p).not.toMatch(/Give it 3-4 steps/);
    // ...and the ceiling that keeps a page from growing three canvases survives.
    expect(p).toMatch(/Do NOT exceed ONE standing scene/);
  });
});

/**
 * SKILL NAME-CHECKS. opencode shows the model only each skill's `name` +
 * `description` and loads the body ON DEMAND, so a skill the prompt never names
 * is a skill the model never reads — and every one of these carries a frozen
 * component contract or a build-failure guard the prompt itself has no room for.
 * The names must match the FOLDER names under sandbox-base/resources/skills/
 * exactly, or the load call fails.
 */
describe('buildAstraPrompt names the skills it depends on', () => {
  const base = 'a landing page for a running shoe brand';

  it('routes the animated + 3d tiers to motion-and-3d, and 3d to react-three-fiber', () => {
    const animated = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: 'animated' });
    expect(animated).toMatch(/`motion-and-3d` skill/);
    // The 2D tier must not be sent to the 3D skill — it has no 3D to write.
    expect(animated).not.toMatch(/react-three-fiber/);

    const threeD = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(threeD).toMatch(/`motion-and-3d` skill/);
    expect(threeD).toMatch(/`react-three-fiber` skill/);
  });

  it('routes the standard web tiers to motion-ui', () => {
    for (const scaffold of ['web', 'web-db'] as const) {
      expect(buildAstraPrompt(base, { scaffold })).toMatch(/`motion-ui` skill/);
    }
  });

  it('routes every web build to the design and product skills', () => {
    for (const scaffold of ['web', 'web-db', 'web-experience'] as const) {
      const p = buildAstraPrompt(base, { scaffold });
      expect(p).toMatch(/`art-direction` skill/);
      expect(p).toMatch(/`design-and-style`/);
      expect(p).toMatch(/`brand-identity` skill/);
      expect(p).toMatch(/`ui-states-and-feedback`/);
      expect(p).toMatch(/`forms-and-validation`/);
      expect(p).toMatch(/`charts-and-dataviz`/);
    }
  });

  it('gives a mobile build the product skills but none of the web-only ones', () => {
    const p = buildAstraPrompt(base, { scaffold: 'mobile' });
    expect(p).toMatch(/`ui-states-and-feedback`/);
    expect(p).toMatch(/`forms-and-validation`/);
    // app/layout.tsx, components/ui/* and next/og do not exist in an Expo app.
    expect(p).not.toMatch(/art-direction/);
    expect(p).not.toMatch(/brand-identity/);
    expect(p).not.toMatch(/components\/ui\//);
  });
});

/**
 * BUILD-FAILURE guards that are content, not code. The model has shadcn in its
 * weights and imports `@/components/ui/dialog` from memory; the template vendors
 * only button.tsx + card.tsx (plus table.tsx in the dashboard tier and
 * input/label/textarea in the CRUD tier) and no Radix at all. And every generated
 * site currently ships `BRAND = 'App'` in its <title>.
 */
describe('web scaffolds carry the missing-primitives and identity guards', () => {
  const base = 'a landing page for a running shoe brand';

  it('warns that most shadcn primitives are NOT vendored', () => {
    for (const scaffold of ['web', 'web-db', 'web-experience'] as const) {
      const p = buildAstraPrompt(base, { scaffold });
      expect(p).toMatch(/LIST THAT DIRECTORY before you import/);
      expect(p).toMatch(/no Radix at all/);
      expect(p).toContain("`bg-destructive` will not compile");
    }
  });

  it('forces the real product name and the offline-safe opengraph image', () => {
    for (const scaffold of ['web', 'web-db', 'web-experience'] as const) {
      const p = buildAstraPrompt(base, { scaffold });
      expect(p).toMatch(/app\/metadata\.ts \(SITE_NAME\)/);
      expect(p).toMatch(/lib\/seo\.ts\s+\(BRAND\)/);
      // next/og bundles a Latin font; one emoji makes it fetch another and the
      // offline build dies.
      expect(p).toMatch(/next\/og try to fetch a font/);
    }
  });

  it('never invents a commercial claim', () => {
    // Demonstration data is design material; a claim about the real world is a
    // trust problem for whoever ships the site.
    for (const scaffold of ['web', 'web-db', 'mobile', 'web-experience'] as const) {
      expect(buildAstraPrompt(base, { scaffold })).toMatch(
        /NEVER invent commercial or factual claims/,
      );
    }
  });
});

/**
 * STRUCTURE COMES FROM THE USER (founder feedback, 2026-07-29): "there should be
 * no strict sections, we will get all the info from the user only, by asking him
 * questions." Every directive under it is a default; the brief — and the
 * clarifying answers appended to it — outrank all of them.
 */
describe('buildAstraPrompt structure-from-the-brief precedence', () => {
  const base = 'a landing page for a running shoe brand';

  it('reaches every web build, motion or not', () => {
    for (const scaffold of ['web', 'web-db', 'web-experience'] as const) {
      expect(buildAstraPrompt(base, { scaffold })).toMatch(
        /Page structure comes from the USER, not from a formula/,
      );
    }
  });

  it('reaches a refine turn, which has no scaffold', () => {
    // "add a pricing section" is exactly where a template formula reasserts itself.
    expect(buildAstraPrompt('add a pricing section', { motionLevel: 'animated' })).toMatch(
      /Page structure comes from the USER/,
    );
  });

  it('stays out of a mobile build — an Expo app is screen-driven, not section-driven', () => {
    expect(buildAstraPrompt(base, { scaffold: 'mobile' })).not.toMatch(/Page structure comes from/);
    expect(buildAstraPrompt(base, {})).not.toMatch(/Page structure comes from/);
  });

  it("sits under the user's words and ABOVE every default it governs", () => {
    // Later text out-shouts earlier text, so the answers only win if the
    // precedence is stated immediately below them and above the directives.
    const withAnswers = `${base}\n\nUSER PREFERENCES (from clarifying questions):\n- What should the page feel like? -> A simple one-screen page`;
    const p = buildAstraPrompt(withAnswers, { scaffold: 'web-experience', motionLevel: '3d' });
    const answers = p.indexOf('USER PREFERENCES (from clarifying questions)');
    const structure = p.indexOf('Page structure comes from the USER');
    const motion = p.indexOf('- MOTION:');
    expect(answers).toBeGreaterThan(-1);
    expect(structure).toBeGreaterThan(answers);
    expect(motion).toBeGreaterThan(structure);
  });

  it('kills the formulas but keeps the budgets — rigidity out, craft in', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/no mandatory section list/);
    expect(p).toMatch(/no mandatory number of steps/);
    expect(p).toMatch(/no mandatory alternation of section styles/);
    expect(p).toMatch(/THE BRIEF WINS/);
    expect(p).toMatch(/Do NOT pad/);
    // The taste rules are explicitly exempted, not quietly dropped.
    expect(p).toMatch(/Budgets and taste rules are NOT structure/);
    expect(p).toMatch(/one signature hero moment/);
    expect(p).toMatch(/prefers-reduced-motion respected/);
    expect(p).toMatch(/no dead UI/);
  });
});

// Style routing beyond "landing": the composer's standard/animated/3D selector
// now applies to every web build type (portfolio, CRUD app, dual web+mobile),
// not just a dedicated landing-page flow — the ONLY thing that still varies
// motion routing is the ENGINE (mobile/dax always forced to 'standard'), never
// the build's purpose. These pin the exact matrix the task calls out.
describe('style routing beyond landing (web, dual, mobile-ignore, standard)', () => {
  const prompt = 'a full CRUD inventory app with a mobile companion';

  it('web + animated: web-experience template, MOTION directives, no DB scaffold contest', () => {
    // needsDatabase=true (a "CRUD app" is the opposite of a landing page) — motion
    // still wins, because template selection is NOT purpose-gated, only engine-gated.
    expect(templateFor('anton', 'animated', true)).toBe('web-experience');
    const p = buildAstraPrompt(prompt, { scaffold: 'web-experience', motionLevel: 'animated' });
    expect(p).toMatch(/MOTION:/);
  });

  it('web + 3d: web-experience template, the full 3D directive set', () => {
    expect(templateFor('anton', '3d', true)).toBe('web-experience');
    const p = buildAstraPrompt(prompt, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(p).toMatch(/Hero3D/);
    expect(p).toMatch(/Scene3DStory/);
  });

  it('both (dual web+mobile) + animated: the web half gets motion, the mobile half never does', () => {
    const engines: Array<'anton' | 'dax'> = ['anton', 'dax'];
    const requestedMotionLevel: MotionLevel = 'animated';
    for (const engine of engines) {
      // The exact rule from runGenerationInWarmContainer's stageStarterTemplate loop:
      // `engine === 'dax' ? 'standard' : requestedMotionLevel`.
      const effective: MotionLevel = engine === 'dax' ? 'standard' : requestedMotionLevel;
      const template = templateFor(engine, effective, true);
      const platform = engine === 'dax' ? 'mobile' : 'web';
      const scaffold = scaffoldFor(platform, effective, true);
      if (engine === 'anton') {
        expect(template).toBe('web-experience');
        expect(scaffold).toBe('web-experience');
      } else {
        expect(template).toBe('mobile-expo');
        expect(scaffold).toBe('mobile');
      }
    }
  });

  it('mobile ignores style entirely — a mobile-only build never sees MOTION, at any requested level', () => {
    for (const requested of ['animated', '3d'] as MotionLevel[]) {
      expect(templateFor('dax', requested, false)).toBe('mobile-expo');
      const p = buildAstraPrompt(prompt, { scaffold: 'mobile', motionLevel: 'standard' });
      expect(p).not.toMatch(/MOTION:/);
      // sanity: the requested level is never even what dax gets staged with —
      // the caller forces 'standard' before this point (see the 'both' test above).
      expect(requested).not.toBe('standard');
    }
  });

  it('standard stays byte-identical for every build type this matrix covers', () => {
    const webStandard = buildAstraPrompt(prompt, { scaffold: 'web-db' });
    expect(buildAstraPrompt(prompt, { scaffold: 'web-db', motionLevel: 'standard' })).toBe(
      webStandard,
    );
    const mobileStandard = buildAstraPrompt(prompt, { scaffold: 'mobile' });
    expect(buildAstraPrompt(prompt, { scaffold: 'mobile', motionLevel: 'standard' })).toBe(
      mobileStandard,
    );
  });

  it('the media/scene fields added for the AI-media feature are inert when unset', () => {
    // buildAstraPrompt grew `sceneMatchBlock` + `mediaAssetsBlock`. Absent or
    // empty they must change nothing — the whole feature is opt-in per run, and
    // this file owns the "standard is byte-identical" claim. Full gating rules
    // live in scroll-video-wiring.test.ts.
    for (const scaffold of ['web', 'web-db', 'mobile', 'web-experience'] as const) {
      const base = buildAstraPrompt(prompt, { scaffold });
      expect(
        buildAstraPrompt(prompt, {
          scaffold,
          sceneMatchBlock: undefined,
          mediaAssetsBlock: undefined,
        }),
      ).toBe(base);
      expect(
        buildAstraPrompt(prompt, { scaffold, sceneMatchBlock: '', mediaAssetsBlock: '' }),
      ).toBe(base);
    }
  });
});

describe('parseMotionMarker', () => {
  // The marker is the ONLY reliable signal: 'animated' and '3d' stage the SAME
  // template, so package.json genuinely cannot distinguish them, and a cloned
  // user repo can declare gsap/framer-motion while having none of our components.
  it('round-trips each level', () => {
    expect(parseMotionMarker('standard')).toBe('standard');
    expect(parseMotionMarker('animated')).toBe('animated');
    expect(parseMotionMarker('3d')).toBe('3d');
  });

  it('tolerates the trailing newline an exec adds', () => {
    expect(parseMotionMarker('3d\n')).toBe('3d');
    expect(parseMotionMarker('  animated \r\n')).toBe('animated');
  });

  it('distinguishes animated from 3d — the whole reason the marker exists', () => {
    expect(parseMotionMarker('animated')).not.toBe('3d');
  });

  it('degrades to standard on anything unrecognized', () => {
    // Fail SAFE: never assert a motion library that may not be on disk.
    expect(parseMotionMarker('')).toBe('standard');
    expect(parseMotionMarker('cat: no such file')).toBe('standard');
    expect(parseMotionMarker('{}')).toBe('standard');
  });
});

describe('baseline motion on every web tier', () => {
  // The motion layer now ships in the base templates too, so a plain `standard`
  // website must be told to use it — otherwise the model never touches a library
  // it cannot see, and ordinary generations stay visually flat.
  const base = 'a landing page for a bakery';

  it('tells a standard web build to use the motion components', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web' });
    expect(p).toMatch(/MOTION \(use it/);
    expect(p).toMatch(/RevealGroup/);
    expect(p).toMatch(/AnimatedCounter/);
  });

  it('tells a DB build the same', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-db' });
    expect(p).toMatch(/MOTION \(use it/);
  });

  it('preaches restraint rather than animating everything', () => {
    // The anti-slop guard: motion on a business site should be selective.
    const p = buildAstraPrompt(base, { scaffold: 'web' });
    expect(p).toMatch(/RESTRAINT/);
    expect(p).toMatch(/Most of the page should hold still/);
  });

  it('leaves MOBILE untouched — React Native cannot use these DOM components', () => {
    const p = buildAstraPrompt(base, { scaffold: 'mobile' });
    expect(p).not.toMatch(/components\/motion/);
  });
});

/**
 * THE AUDIT TURN'S SCOPE FENCE.
 *
 * This turn and FUNCTIONALITY_RULE both said a submit must "perform a real
 * action … or data persistence". On a tier with no database the model read that
 * as permission to BUILD one: run 82b88e90's main build shipped lib/auth.ts,
 * lib/session.ts, middleware.ts and a data/*.json store, and an audit turn
 * repeating the same wording is a second invitation to do it again — on top of a
 * page that already worked.
 *
 * The fence is phrased as "this is already correct" as well as "do not add X",
 * because the failure mode is the model judging a working front-end form to be
 * INCOMPLETE. Both halves are pinned.
 */
describe('FUNCTIONALITY_AUDIT_PROMPT — fixes what is dead, adds nothing', () => {
  it('still audits every interactive element', () => {
    // The fence must not have narrowed the turn out of existence.
    expect(FUNCTIONALITY_AUDIT_PROMPT).toMatch(/Audit EVERY interactive element/);
    expect(FUNCTIONALITY_AUDIT_PROMPT).toMatch(/dead \/ no-op/);
  });

  it('names the bar so a working front-end form is not "upgraded"', () => {
    expect(FUNCTIONALITY_AUDIT_PROMPT).toMatch(/ALREADY CORRECT/);
    expect(FUNCTIONALITY_AUDIT_PROMPT).toMatch(/fixing what is DEAD, not adding what is missing/);
  });

  it('forbids each artefact the 88-minute run actually produced', () => {
    for (const banned of ['auth', 'sessions', 'middleware', 'API routes', 'JSON persistence']) {
      expect(FUNCTIONALITY_AUDIT_PROMPT).toContain(banned);
    }
    expect(FUNCTIONALITY_AUDIT_PROMPT).toMatch(/no new pages or sections/);
  });
});

/**
 * THE INTERACTIVE-3D SWITCH, and the unwanted element it failed to prevent.
 *
 * Measured twice on 2026-08-15: with "Interactive 3D" OFF and the scroll film
 * ON, the page still shipped a 3D element sitting in the middle of the screen.
 * Asking for its removal in a refinement worked — proof that nothing wanted it
 * there.
 *
 * THREE_D_RULE was injected on `motionLevel === '3d'` alone, so it ordered a
 * standing scene from a rule that could not see the switch. `sceneBlockEligible`
 * already honoured it, which made this worse rather than better: the ANSWER to
 * the rule (which scene, which params) was suppressed while the rule itself
 * still said "build one", so the model picked a scene unguided.
 */
describe('interactive_3d OFF — a 3D tier with no standing scene', () => {
  /** Local copy — the shared one is scoped to the describe block above. */
  const base = 'a landing page for a running shoe brand';

  it('does NOT order a standing scene when the switch is off', () => {
    const p = buildAstraPrompt(base, {
      scaffold: 'web-experience',
      motionLevel: '3d',
      interactive3d: false,
    });
    expect(p).not.toMatch(/THIS SITE IS THE 3D TIER/);
    expect(p).not.toMatch(/THE 3D IS THE FIRST THING THE VISITOR SEES/);
    expect(p).not.toMatch(/ONE standing scene/);
  });

  it('STILL orders one when the switch is on, or absent', () => {
    // Absent must behave exactly as it always did — every pre-existing caller
    // omits the field, and a bare 3D run is supposed to build scenes.
    for (const interactive3d of [true, undefined]) {
      const p = buildAstraPrompt(base, {
        scaffold: 'web-experience',
        motionLevel: '3d',
        ...(interactive3d === undefined ? {} : { interactive3d }),
      });
      expect(p).toMatch(/THIS SITE IS THE 3D TIER/);
    }
  });

  it('keeps the motion baseline either way — the tier is still animated', () => {
    // Turning scenes off must not strip the motion library guidance with them.
    const p = buildAstraPrompt(base, {
      scaffold: 'web-experience',
      motionLevel: '3d',
      interactive3d: false,
    });
    expect(p).toMatch(/this is an ANIMATED build/);
  });
});

/**
 * "NO 3D" HAS TO BE SAID, NOT MERELY NOT-ORDERED.
 *
 * Suppressing THREE_D_RULE was not enough, three runs running. The starter
 * app/page.tsx is a 513-line demo page that already contains a <Hero3D
 * scene="ShaderGradient">, a <Product3D> stage and a <Scene3DStory>. The model
 * EDITS that page rather than replacing it, so with no rule to the contrary the
 * 3D survives — and MOTION_RULE, which fires on this tier too, actively said
 * "keep AT MOST ONE of them", which reads as permission to keep exactly one.
 *
 * Absence of an instruction is not an instruction: whatever is already on the
 * page wins by default.
 */
describe('interactive_3d OFF — the page must be told to delete the 3D', () => {
  const base = 'a landing page for a running shoe brand';
  const filmOnly = (): string =>
    buildAstraPrompt(base, {
      scaffold: 'web-experience',
      motionLevel: '3d',
      interactive3d: false,
    });

  it('states the prohibition positively and names every element to delete', () => {
    const p = filmOnly();
    expect(p).toMatch(/NO 3D ON THIS PAGE/);
    for (const tag of ['<Hero3D>', '<Product3D>', '<Scene3DStory>', '<Scene3DBackdrop>']) {
      expect(p).toContain(tag);
    }
    // The two escape routes the model actually took, closed by name.
    expect(p).toMatch(/Do not keep one\s+"because it fits"/);
    expect(p).toMatch(/do not swap one for another/);
  });

  it('tells it what carries the page instead', () => {
    // A ban with no replacement is how the 3D came back the last three times.
    expect(filmOnly()).toMatch(/The scroll film is what carries this page/);
  });

  it('no longer reads as permission to keep one 3D element', () => {
    // MOTION_RULE fires on this tier too. Its old wording — "keep AT MOST ONE of
    // them" — was the loudest thing in the prompt on a film-only build, because
    // THREE_D_RULE was (correctly) absent.
    expect(filmOnly()).toMatch(/ships a DEMO PAGE for a fictional product/);
    expect(filmOnly()).toMatch(/Delete every one you do not deliberately want/);
  });

  it('is ABSENT when 3D is wanted — the rules must not both fire', () => {
    const with3d = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(with3d).not.toMatch(/NO 3D ON THIS PAGE/);
    expect(with3d).toMatch(/THIS SITE IS THE 3D TIER/);
  });

  it('is absent on an animated build, which has no 3D budget to revoke', () => {
    const animated = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: 'animated' });
    expect(animated).not.toMatch(/NO 3D ON THIS PAGE/);
  });
});

/**
 * TYPOGRAPHY, on every web tier.
 *
 * The web templates shipped with no font setup at all, so every generated site
 * fell back to the OS default sans stack and read as unstyled however good the
 * layout was. The cause was a dead end rather than an oversight:
 * `next/font/google` fetches at BUILD time and the sandbox is offline, so the
 * obvious approach hangs forever with a green build and a clean console.
 */
describe('TYPOGRAPHY_RULE — every web tier, not just motion', () => {
  const base = 'a landing page for a running shoe brand';

  it('reaches all three web scaffolds', () => {
    for (const scaffold of ['web', 'web-experience', 'web-db'] as const) {
      const p = buildAstraPrompt(base, { scaffold });
      expect(p).toMatch(/TYPOGRAPHY IS A DESIGN DECISION/);
    }
  });

  it('closes the offline trap by name', () => {
    // The specific import that hangs forever, and the reason it does.
    const p = buildAstraPrompt(base, { scaffold: 'web' });
    expect(p).toMatch(/NEVER import from `next\/font\/google`/);
    expect(p).toMatch(/hangs forever/);
  });

  it('asks for a real scale and weight contrast, not just "good fonts"', () => {
    // A rule that only said "use good typography" would change nothing — the
    // model already believes it is. These are the concrete levers.
    const p = buildAstraPrompt(base, { scaffold: 'web' });
    expect(p).toMatch(/text-6xl/);
    expect(p).toMatch(/tracking-tight/);
    expect(p).toMatch(/max-w-prose/);
    expect(p).toMatch(/Contrast the weights hard/);
  });

  it('is absent on mobile, which has no Tailwind or next/font', () => {
    expect(buildAstraPrompt(base, { scaffold: 'mobile' })).not.toMatch(/next\/font\/google/);
  });
});

/**
 * PROMPT ORDER — a staged film outranks the rules that decorate it.
 *
 * The film block used to be pushed LAST: after the scaffold preamble, the motion
 * rules, THREE_D_RULE, figma, images and the existing-code context — while the
 * motion rules were deliberately placed early "so the composition rules land as
 * high-priority instructions".
 *
 * On a build that HAS a film that is exactly backwards. The film block is the
 * one that says what the page IS — empty app/page.tsx, wrap everything in
 * <ScrollVideoBackground> — and it was the lowest-priority text in a
 * ~24,000-character prompt. Builds shipped the template's default 3D demo page
 * with the frames sitting unused in public/media: produced, staged, described,
 * and out-shouted.
 */
describe('prompt order — the film is the page, not a footnote', () => {
  const withFilm = (): string =>
    buildAstraPrompt('a champions league teaser', {
      scaffold: 'web-experience',
      motionLevel: '3d',
      interactive3d: false,
      mediaAssetsBlock: '\n\n--- SCROLL-DRIVEN VIDEO BACKGROUND (already prepared) ---\nblock\n',
    });

  it('puts the staged film AHEAD of the motion rules', () => {
    const p = withFilm();
    const film = p.indexOf('SCROLL-DRIVEN VIDEO BACKGROUND');
    const motion = p.indexOf('this is an ANIMATED build');
    expect(film).toBeGreaterThan(-1);
    expect(motion).toBeGreaterThan(-1);
    expect(film).toBeLessThan(motion);
  });

  it('is no longer the last thing in the prompt', () => {
    // The specific failure: last place in a 24k-character prompt, behind every
    // rule that had been added since.
    const p = withFilm();
    const film = p.indexOf('SCROLL-DRIVEN VIDEO BACKGROUND');
    expect(film / p.length).toBeLessThan(0.75);
  });

  it('changes nothing when there is no film', () => {
    // The regression surface: every non-film build must be byte-identical.
    const before = buildAstraPrompt('a landing page', {
      scaffold: 'web-experience',
      motionLevel: '3d',
    });
    expect(before).not.toMatch(/SCROLL-DRIVEN VIDEO BACKGROUND/);
    expect(before).toMatch(/this is an ANIMATED build/);
  });
});
