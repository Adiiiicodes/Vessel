/**
 * The prompt -> 3D scene matcher, and the guard that keeps it honest.
 *
 * Two classes of test live here, and the first matters more than the second:
 *
 *  1. THE SYNC GUARD. `scene-catalog.ts` is a hand-written mirror of a directory in another repo
 *     folder (`sandbox-base/resources/templates/web-experience/components/three/scenes/`). Nothing
 *     in the type system connects them — the template is a separate app with its own tsconfig and
 *     is never compiled by this service. So the guard reads the directory off DISK and asserts an
 *     exact bijection. Add a scene file without a catalogue row and the matcher can never pick it;
 *     add a row without a file and the generated page imports a module that does not exist and the
 *     build dies. Both are silent to `tsc`, so they are pinned here instead.
 *
 *  2. THE MATCHES. Eight briefs of the kind users actually type, each asserting an EXACT scene.
 *     They are regression tests for scoring changes: adding one keyword to one row can quietly
 *     flip an unrelated brief, and "a bakery got a rocket" is the exact failure this whole module
 *     exists to prevent.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SCENE_CATALOG,
  SCENE_POLICY_SENTENCE,
  findSceneEntry,
  matchScene,
  renderSceneMatchPrompt,
  sceneCatalogNames,
} from './scene-catalog.js';
import { templateDir } from '../../test-helpers/paths.js';

const THREE_DIR = join(templateDir('web-experience'), 'components', 'three');

const SCENES_DIR = join(THREE_DIR, 'scenes');

/** The looks the TEMPLATE actually implements, read off `scene-look.ts`'s preset table. */
function looksOnDisk(): string[] {
  const source = readFileSync(join(THREE_DIR, 'scene-look.ts'), 'utf8');
  const table = source.slice(source.indexOf('LOOK_PRESETS: Record<SceneLook, SceneLookPreset> = {'));
  return [...table.matchAll(/^ {2}(\w+): \{$/gm)].map((match) => match[1] as string);
}

/** Every `*.tsx` in the template's scene directory, as bare scene names. */
function sceneFilesOnDisk(): string[] {
  return readdirSync(SCENES_DIR)
    .filter((name) => name.endsWith('.tsx'))
    .map((name) => name.slice(0, -'.tsx'.length))
    .sort();
}

describe('sync guard — the catalogue and the template scene directory cannot drift', () => {
  it('every catalogue scene has a scene file on disk', () => {
    const onDisk = new Set(sceneFilesOnDisk());
    const missing = sceneCatalogNames().filter((scene) => !onDisk.has(scene));
    expect(missing, `catalogue rows with no scenes/<name>.tsx: ${missing.join(', ')}`).toEqual([]);
  });

  it('every scene file on disk has a catalogue row', () => {
    const catalogued = new Set(sceneCatalogNames());
    const unlisted = sceneFilesOnDisk().filter((scene) => !catalogued.has(scene));
    expect(
      unlisted,
      `scene files with no catalogue row (matchScene can never pick them): ${unlisted.join(', ')}`,
    ).toEqual([]);
  });

  it('the two sets are the same size — no duplicate rows hiding a missing one', () => {
    expect(sceneCatalogNames().slice().sort()).toEqual(sceneFilesOnDisk());
  });

  it('every scene file default-exports its scene, so the lazy registry can mount it', () => {
    for (const scene of sceneFilesOnDisk()) {
      const source = readFileSync(join(SCENES_DIR, `${scene}.tsx`), 'utf8');
      expect(source, `${scene}.tsx is missing "export default ${scene}"`).toContain(
        `export default ${scene}`,
      );
    }
  });

  it('every scene file accepts `params`, so a matched param object is never dropped', () => {
    for (const scene of sceneFilesOnDisk()) {
      const source = readFileSync(join(SCENES_DIR, `${scene}.tsx`), 'utf8');
      expect(source, `${scene}.tsx does not declare a \`params\` prop`).toMatch(
        /params\?:\s*SceneParams/,
      );
    }
  });

  it('every scene file resolves params and honours `background`', () => {
    for (const scene of sceneFilesOnDisk()) {
      const source = readFileSync(join(SCENES_DIR, `${scene}.tsx`), 'utf8');
      expect(source, `${scene}.tsx never calls resolveSceneParams`).toContain('resolveSceneParams(');
      expect(source, `${scene}.tsx never mounts <SceneBackground>`).toContain('<SceneBackground');
    }
  });

  /**
   * `look` is applied at the CANVAS, not inside a scene, so it does not appear anywhere in
   * `scenes/*.tsx` — the sync guard for it is against the preset table the canvas reads. A grade
   * the matcher emits but the template does not implement degrades to "no grade" at runtime and
   * nobody finds out, which is exactly the silent drift this file exists to catch.
   */
  it('every catalogued look exists in the template’s preset table', () => {
    const implemented = new Set(looksOnDisk());
    expect(implemented.size, 'no looks parsed out of scene-look.ts').toBeGreaterThan(0);
    for (const entry of SCENE_CATALOG) {
      const look = entry.paramHints.look;
      if (look === undefined) continue;
      expect(implemented.has(look), `${entry.scene} hints look '${look}', which scene-look.ts does not define`).toBe(true);
    }
  });

  it('the entry points publish the grade, or `look` never reaches a single scene', () => {
    // `params` is handed to the SCENE and the scene renders the canvas, so a `look` that no entry
    // point puts on the context is a param the template silently drops. One assertion per file:
    // the four composition paths a generated page can take.
    for (const file of ['Hero3DLoader.tsx', 'Product3D.tsx', 'Scene3DStory.tsx', 'Scene3DBackdrop.tsx']) {
      const source = readFileSync(join(THREE_DIR, file), 'utf8');
      expect(source, `${file} never mounts <SceneLookProvider>`).toContain('<SceneLookProvider');
      expect(source, `${file} does not publish params?.look`).toContain('value={params?.look}');
    }
    // And the canvas has to read it back, or all four providers are decoration.
    const canvas = readFileSync(join(THREE_DIR, 'R3FCanvas.tsx'), 'utf8');
    expect(canvas, 'R3FCanvas never reads the look context').toContain('useSceneLook()');
  });

  /**
   * A variant the matcher emits but the scene does not implement is silently ignored at runtime —
   * the page renders the default form and nobody finds out. Pin the strings to the source.
   */
  it('every catalogued variant string exists in the scene it belongs to', () => {
    for (const entry of SCENE_CATALOG) {
      if (!entry.variants) continue;
      const source = readFileSync(join(SCENES_DIR, `${entry.scene}.tsx`), 'utf8');
      for (const variant of entry.variants) {
        expect(source, `${entry.scene}.tsx does not implement variant '${variant}'`).toContain(
          `'${variant}'`,
        );
      }
    }
  });
});

describe('catalogue shape', () => {
  it('has no duplicate scene names', () => {
    const names = sceneCatalogNames();
    expect(new Set(names).size).toBe(names.length);
  });

  it('every row carries keywords and a description', () => {
    for (const entry of SCENE_CATALOG) {
      expect(entry.keywords.length, `${entry.scene} has no keywords`).toBeGreaterThan(0);
      expect(entry.description.length, `${entry.scene} has no description`).toBeGreaterThan(10);
    }
  });

  it('a paramHints variant is always one the scene actually understands', () => {
    for (const entry of SCENE_CATALOG) {
      const hinted = entry.paramHints.variant;
      if (hinted === undefined) continue;
      expect(entry.variants ?? [], `${entry.scene} hints variant '${hinted}'`).toContain(hinted);
    }
  });

  it('the fallback scene stays completely unhinted, grade included', () => {
    // ShaderGradient wins when nothing else scores. It must emit no params at all, or the
    // "nothing matched" path starts art-directing pages it knows nothing about.
    expect(findSceneEntry('ShaderGradient')?.paramHints).toEqual({});
  });

  it('keywords are lower case — matching normalises the prompt, not the catalogue', () => {
    for (const entry of SCENE_CATALOG) {
      for (const term of [...entry.keywords, ...entry.domains]) {
        expect(term, `${entry.scene}: "${term}"`).toBe(term.toLowerCase());
      }
    }
  });

  /**
   * `matchWord` matches singular <-> plural in BOTH directions, so a row carrying `gym` AND
   * `gyms` scores the same word twice and quietly outranks a more specific scene on a tie.
   * Irregular plurals ("bakeries" is not "bakery" + s) are the legitimate exception.
   */
  it('no row lists both the singular and the regular plural of the same word', () => {
    for (const entry of SCENE_CATALOG) {
      for (const list of [entry.keywords, entry.domains]) {
        const terms = new Set(list);
        const doubled = [...terms].filter((term) => terms.has(`${term}s`));
        expect(doubled, `${entry.scene} double-counts: ${doubled.join(', ')}`).toEqual([]);
      }
    }
  });

  /** A term in both lists on one row scores 7 instead of 5, for exactly the same evidence. */
  it('no row lists the same term as both a keyword and a domain', () => {
    for (const entry of SCENE_CATALOG) {
      const domains = new Set(entry.domains);
      const both = entry.keywords.filter((keyword) => domains.has(keyword));
      expect(both, `${entry.scene} lists twice: ${both.join(', ')}`).toEqual([]);
    }
  });
});

describe('matchScene — representative briefs', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['a gym landing page', 'FitnessRig'],
    ['artisan bakery', 'CulinaryTable'],
    ['fintech analytics platform', 'FinanceFlow'],
    ['travel agency for iceland tours', 'TravelHorizon'],
    ['music production studio', 'AudioWaves'],
    ['luxury watch brand', 'LuxuryPrism'],
    ['kids coding school', 'EduOrbit'],
    ['plant nursery e-commerce', 'EcoBloom'],
  ];

  for (const [prompt, scene] of cases) {
    it(`"${prompt}" -> ${scene}`, () => {
      const match = matchScene(prompt);
      expect(match.scene, match.rationale).toBe(scene);
    });
  }

  it('keeps picking the classic subject scenes it always did', () => {
    expect(matchScene('small-satellite launch provider').scene).toBe('RocketVehicle');
    expect(matchScene('freight and supply chain visibility').scene).toBe('GlobeNetwork');
    expect(matchScene('a studio that builds mechanical keyboards').scene).toBe('KeyboardArray');
    expect(matchScene('a real estate agency in leeds').scene).toBe('CityGrid');
  });

  it('separates the domain scenes from the classics they sit next to', () => {
    // Architecture is a practice; real estate is stock. Different scenes, deliberately.
    expect(matchScene('an architecture practice in copenhagen').scene).toBe('ArchStructure');
    expect(matchScene('property listings and rentals').scene).toBe('CityGrid');
    // A dental clinic is healthcare, not a generic "platform".
    expect(matchScene('a dental clinic booking site').scene).toBe('MedicalHelix');
    // Esports is games, not streaming-as-SaaS.
    expect(matchScene('an esports team and tournament hub').scene).toBe('GameGrid');
  });

  it('is not fooled by punctuation or casing', () => {
    expect(matchScene('A GYM! Landing-page.').scene).toBe('FitnessRig');
    expect(matchScene('Real-Estate, Leeds').scene).toBe('CityGrid');
  });

  /**
   * The briefs an adversarial read of the scoring actually broke. Each one is a DIFFERENT
   * misroute, and each is one keyword-list edit away from coming back:
   *
   *  - a plural-only keyword that could never match a singular brief ("payments")
   *  - near-stopwords at full keyword weight beating the subject on catalogue order ("platform")
   *  - a word that belongs to two trades entirely ("portfolio")
   */
  it('routes the reviewed misroutes to the scene the brief is actually about', () => {
    // "book publisher" is the book trade, not the coffee shop that shares the word "coffee".
    const publisher = matchScene('coffee table book publisher');
    expect(publisher.scene, publisher.rationale).not.toBe('CulinaryTable');
    expect(publisher.scene, publisher.rationale).toBe('EduOrbit');

    // The subject wins over the delivery model. Both of these used to go to DeviceShowcase.
    expect(matchScene('a SaaS platform for gyms').scene).toBe('FitnessRig');
    expect(matchScene('an AI-powered bakery').scene).toBe('CulinaryTable');

    // Plural-only keyword, singular brief — matched nothing at all before.
    expect(matchScene('payment processing').scene).toBe('FinanceFlow');

    // A photographer's portfolio is not a candlestick chart.
    const portfolio = matchScene('a modern minimal portfolio for a photographer');
    expect(portfolio.scene, portfolio.rationale).not.toBe('FinanceFlow');
    expect(portfolio.scene).toBe('GlassBlob');

    // Two subjects in one brief: the stronger one wins, and it is not a coin flip.
    const botanical = matchScene('rich botanical garden tours');
    expect(botanical.scene).toBe('EcoBloom');
    expect(botanical.runnerUp).toBe('TravelHorizon');

    // Genuinely ambiguous — but whichever wins, the other must be the offered alternative.
    const coaching = matchScene('financial fitness coaching');
    expect([coaching.scene, coaching.runnerUp].sort()).toEqual(['FinanceFlow', 'FitnessRig']);
  });

  it('is deterministic on the ambiguous briefs too, not just the clear ones', () => {
    for (const prompt of [
      'coffee table book publisher',
      'rich botanical garden tours',
      'financial fitness coaching',
    ]) {
      expect(matchScene(prompt)).toEqual(matchScene(prompt));
    }
  });

  it('always names a scene that exists in the catalogue', () => {
    const catalogued = new Set(sceneCatalogNames());
    for (const prompt of ['', 'a gym', 'x', 'luxury watch brand', 'plant nursery e-commerce']) {
      const match = matchScene(prompt);
      expect(catalogued.has(match.scene), `${prompt} -> ${match.scene}`).toBe(true);
      expect(catalogued.has(match.runnerUp), `${prompt} -> runnerUp ${match.runnerUp}`).toBe(true);
      expect(match.scene).not.toBe(match.runnerUp);
    }
  });
});

describe('matchScene — fallback, params and determinism', () => {
  it('falls back to the abstract gradient when the brief names nothing showable', () => {
    const match = matchScene('a one page site for my friend');
    expect(match.scene).toBe('ShaderGradient');
    expect(match.runnerUp).toBe('GlassBlob');
    expect(match.rationale).toMatch(/no scene keywords matched/);
  });

  it('an empty prompt is a fallback, not a crash', () => {
    expect(matchScene('').scene).toBe('ShaderGradient');
  });

  it('applies the scene’s own param hints', () => {
    const match = matchScene('a gym landing page');
    expect(match.params.density).toBe('dense');
    expect(match.params.speed).toBe('energetic');
  });

  it('emits the scene’s grade, and only for the scenes that carry one', () => {
    expect(matchScene('luxury watch brand').params.look).toBe('cinematic');
    expect(matchScene('a real estate agency in leeds').params.look).toBe('noir');
    expect(matchScene('plant nursery e-commerce').params.look).toBe('dreamy');
    // No grade is the default and has to stay the default: an ungraded scene renders exactly
    // what it always did, which is the whole no-op guarantee `look` was added under.
    expect(matchScene('a gym landing page').params.look).toBeUndefined();
    expect(matchScene('a one page site for my friend').params.look).toBeUndefined();
  });

  it('a grade never displaces the params the brief itself asked for', () => {
    // Tone words own `speed` and `density`; the scene's hints own `look`. They must not fight.
    const calm = matchScene('a minimal, understated luxury watch brand');
    expect(calm.params.look).toBe('cinematic');
    expect(calm.params.speed).toBe('calm');
    expect(calm.params.density).toBe('sparse');
  });

  it('copies brandColors into params: first is primary, second is accent', () => {
    const match = matchScene('artisan bakery', { brandColors: ['#8b5e34', '#f4e3c1'] });
    expect(match.scene).toBe('CulinaryTable');
    expect(match.params.primary).toBe('#8b5e34');
    expect(match.params.accent).toBe('#f4e3c1');
  });

  it('a single brand colour sets primary and leaves accent unset', () => {
    const match = matchScene('a gym landing page', { brandColors: ['#ff4d00'] });
    expect(match.params.primary).toBe('#ff4d00');
    expect(match.params.accent).toBeUndefined();
  });

  it('an empty brandColors array changes nothing', () => {
    expect(matchScene('a gym landing page', { brandColors: [] }).params.primary).toBeUndefined();
  });

  it('tone words in the brief override the scene’s hints', () => {
    // FitnessRig hints dense/energetic; the brief asks for the opposite.
    const calm = matchScene('a minimal, understated gym landing page');
    expect(calm.scene).toBe('FitnessRig');
    expect(calm.params.speed).toBe('calm');
    expect(calm.params.density).toBe('sparse');
  });

  it('“bold” and “vibrant” set the RATE, never the instance count as well', () => {
    // They were in both tone lists, so the two commonest adjectives in marketing copy pushed a
    // brief to the maximum instance count AND the maximum speed at once — the most expensive
    // scene in the set, chosen by an adjective.
    for (const prompt of ['a bold brand site', 'a vibrant agency site', 'a bold, vibrant hero']) {
      const match = matchScene(prompt);
      expect(match.params.speed, prompt).toBe('energetic');
      expect(match.params.density, prompt).toBeUndefined();
    }
    // A word that genuinely means "a lot on screen" still does.
    expect(matchScene('a packed, layered hero').params.density).toBe('dense');
  });

  it('matches singular and plural in both directions', () => {
    expect(matchScene('payment processing').scene).toBe('FinanceFlow');
    expect(matchScene('payments platform').scene).toBe('FinanceFlow');
    expect(matchScene('a bookshop').scene).toBe('EduOrbit');
    expect(matchScene('rare books').scene).toBe('EduOrbit');
    expect(matchScene('a gym').scene).toBe('FitnessRig');
    expect(matchScene('two gyms').scene).toBe('FitnessRig');
  });

  it('is deterministic — the same input twice is the same output', () => {
    for (const prompt of ['a gym landing page', 'fintech analytics platform', 'nothing here']) {
      const a = matchScene(prompt, { brandColors: ['#123456'] });
      const b = matchScene(prompt, { brandColors: ['#123456'] });
      expect(a).toEqual(b);
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    }
  });

  it('returns a plain, JSON-serialisable params object', () => {
    const match = matchScene('luxury watch brand', { brandColors: ['#c8a86b'] });
    expect(JSON.parse(JSON.stringify(match.params))).toEqual(match.params);
  });
});

describe('renderSceneMatchPrompt', () => {
  it('names the scene and emits copy-paste JSX with the real prop names', () => {
    const block = renderSceneMatchPrompt(
      matchScene('a gym landing page', { brandColors: ['#ff4d00'] }),
    );
    expect(block).toContain('FitnessRig');
    expect(block).toContain('<Hero3D scene="FitnessRig"');
    expect(block).toContain("params={{ primary: '#ff4d00'");
    expect(block).toContain("density: 'dense'");
    expect(block).toContain("speed: 'energetic'");
    // The other two entry points must be offered with the same prop names.
    expect(block).toContain('<Product3D scene="FitnessRig"');
    expect(block).toContain('<Scene3DStory scene=');
  });

  it('lists the scene’s variant strings when it has alternates', () => {
    const block = renderSceneMatchPrompt(matchScene('a gym landing page'));
    const entry = findSceneEntry('FitnessRig');
    expect(entry?.variants).toBeDefined();
    for (const variant of entry?.variants ?? []) {
      expect(block).toContain(`'${variant}'`);
    }
  });

  it('names the runner-up as the only other legitimate choice', () => {
    const match = matchScene('a gym landing page');
    expect(renderSceneMatchPrompt(match)).toContain(match.runnerUp);
  });

  it('emits no params block when there is nothing to pass', () => {
    const block = renderSceneMatchPrompt(matchScene('a one page site for my friend'));
    expect(block).toContain('<Hero3D scene="ShaderGradient" className=');
    expect(block).not.toContain('params={{');
  });

  /**
   * The core behaviour change this module was rewritten for: the catalogue used to be presented
   * as law ("already chosen, use exactly this", "only acceptable alternative"), which is exactly
   * what made every unmatched brief — and plenty of matched ones — wear a stock scene. None of
   * that language may reappear, on any brief, confident match or not.
   */
  it('never claims a scene is "already chosen" or the "only acceptable alternative"', () => {
    for (const prompt of [
      'a gym landing page',
      'artisan bakery',
      'luxury watch brand',
      'a one page site for my friend',
      'a modern minimal portfolio for a photographer',
      '',
    ]) {
      const block = renderSceneMatchPrompt(matchScene(prompt));
      expect(block, prompt).not.toMatch(/already chosen/i);
      expect(block, prompt).not.toMatch(/only acceptable alternative/i);
      expect(block, prompt).not.toMatch(/use exactly this/i);
    }
  });

  /**
   * THE POLICY. This block used to name the closest catalogue scene and then, in the same
   * paragraph, tell the model that authoring a bespoke scene was "ENCOURAGED, not a fallback
   * plan" — while `THREE_D_RULE` and §3 of the `react-three-fiber` skill banned exactly that.
   * A model handed two contradictory rules and no tie-breaker picks one at random, and the run
   * that was measured picked "write your own" (six edits, plus two hand-edited registry files).
   *
   * These two tests are the pin: the frozen-catalogue policy appears VERBATIM on every branch,
   * and the encouragement to author a scene appears on none of them.
   */
  it('states the frozen-catalogue policy verbatim, on every branch', () => {
    for (const prompt of [
      'a gym landing page',
      'artisan bakery',
      'luxury watch brand',
      'a one page site for my friend',
      'a modern minimal portfolio for a photographer',
      '',
    ]) {
      const block = renderSceneMatchPrompt(matchScene(prompt));
      expect(block, prompt).toContain(SCENE_POLICY_SENTENCE);
      expect(block, prompt).toContain('the catalogue is frozen');
    }
  });

  it('never encourages authoring a bespoke scene, on any brief', () => {
    for (const prompt of [
      'a gym landing page',
      'artisan bakery',
      'a car workshop that restores classic engines',
      'a one page site for my friend',
      'a modern minimal portfolio for a photographer',
      '',
    ]) {
      const block = renderSceneMatchPrompt(matchScene(prompt));
      expect(block, prompt).not.toMatch(/bespoke/i);
      expect(block, prompt).not.toMatch(/author (a|your own) .*scene/i);
      expect(block, prompt).not.toMatch(/write your own scene/i);
      expect(block, prompt).not.toMatch(/ENCOURAGED/);
      // The convention for WRITING a scene has no reason to be in the prompt at all now, and
      // its presence is what made "you may write one" readable as "here is how".
      expect(block, prompt).not.toContain('resolveSceneParams');
      expect(block, prompt).not.toContain('SceneBackground');
    }
  });

  it('gives a confident match as the decision, not as one of two options', () => {
    const block = renderSceneMatchPrompt(matchScene('a gym landing page'));
    expect(block).toContain('Your scene: **FitnessRig**');
    expect(block).toMatch(/use these params verbatim/);
    expect(block).not.toMatch(/two legitimate paths/i);
  });

  /**
   * The other half of "kill the blanket ShaderGradient fallback": a brief with NO keyword
   * evidence is still told plainly that the catalogue depicts nothing for its subject — the
   * honesty is kept — but the instruction that follows is now "this is a MOOD choice, brand it",
   * not "write one".
   */
  it('is honest about a zero-score brief without inviting a new scene', () => {
    const block = renderSceneMatchPrompt(matchScene('a one page site for my friend'));
    expect(block).toMatch(/No catalogue scene DEPICTS this brief's subject/);
    expect(block).not.toContain('Your scene:');
    expect(block).toMatch(/MOOD choice, not a depiction/);
    expect(block).toContain('<Hero3D scene="ShaderGradient"');
  });

  /**
   * A brief that only ties a scene's DOMAIN list (no keyword ever fired) is exactly as weak as a
   * zero score — `matchScene('a modern minimal portfolio for a photographer')` resolves to
   * GlassBlob on the bare domain word "portfolio" alone, which is not evidence the brief is about
   * glass sculpture. It must get the same honest "nothing depicts this" treatment, not the
   * confident-match framing a stronger brief earns.
   */
  it('treats a domain-only match as weak evidence, same as a zero score', () => {
    const match = matchScene('a modern minimal portfolio for a photographer');
    expect(match.scene, match.rationale).toBe('GlassBlob');
    expect(match.rationale).toMatch(/matched this brief's domain/);
    const block = renderSceneMatchPrompt(match);
    expect(block).toMatch(/No catalogue scene DEPICTS this brief's subject/);
    expect(block).not.toContain('Your scene:');
  });

  /** Variant is called out as the first, cheapest lever — ahead of framing and grade. */
  it('presents variant as a primary lever, before framing and grade, not a trailing footnote', () => {
    const block = renderSceneMatchPrompt(matchScene('a gym landing page'));
    const variantIdx = block.indexOf('cheapest lever');
    const framingIdx = block.indexOf('**Framing.**');
    expect(variantIdx, block).toBeGreaterThan(-1);
    expect(framingIdx, block).toBeGreaterThan(-1);
    expect(variantIdx).toBeLessThan(framingIdx);
  });

  it('carries the grade into the copy-paste params, and names the four values', () => {
    const block = renderSceneMatchPrompt(matchScene('luxury watch brand'));
    expect(block).toContain("look: 'cinematic'");
    for (const look of ['natural', 'cinematic', 'noir', 'dreamy']) {
      expect(block, `the prompt never names '${look}'`).toContain(`\`'${look}'\``);
    }
  });

  it('offers full-bleed framing as a capability, not as a required page shape', () => {
    const block = renderSceneMatchPrompt(matchScene('luxury watch brand'));
    expect(block).toContain('frame="bleed"');
    expect(block).toContain('<Scene3DBackdrop scene="LuxuryPrism"');
    // Offered, with the opposite offered too — the structure still comes from the brief.
    expect(block).toContain('frame="card"');
  });

  it('says so plainly when the brief earned no grade', () => {
    const block = renderSceneMatchPrompt(matchScene('a gym landing page'));
    expect(block).not.toContain('look:');
    expect(block).toMatch(/no obvious grade/);
  });

  it('never leaks a remote URL into the build prompt', () => {
    for (const prompt of ['a gym landing page', 'artisan bakery', '']) {
      expect(renderSceneMatchPrompt(matchScene(prompt))).not.toMatch(/https?:\/\//);
    }
  });
});

describe('purity — the matcher is a pure string function, like motion-gates', () => {
  it('imports no fs, no network and no clock', () => {
    const source = readFileSync(join(process.cwd(), 'src/services/sandbox/scene-catalog.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+'node:fs'/);
    expect(source).not.toMatch(/require\(\s*'fs'/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/Date\.now\s*\(/);
    expect(source).not.toMatch(/Math\.random\s*\(/);
  });
});
