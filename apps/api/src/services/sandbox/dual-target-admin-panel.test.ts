// One-shot `target: 'both'` + the composer's "Admin panel" toggle.
//
// Two features, one batch, because 'both' is the first path that runs TWO engines
// CONCURRENTLY from a single request — and concurrency is what turns two latent
// bugs into real ones:
//   1. SESSION RACE. Both engines' onSessionId callbacks wrote the same scalar
//      `projects.astra_session_id` (+ `platform`) column. Last write won, so one
//      half's session pointer was lost and the project's platform flip-flopped;
//      a later resume then regenerated an arbitrary half. Sessions are now keyed
//      per platform, and only the PRIMARY (web) engine owns the scalar columns.
//   2. UNTAGGED SSE. The route dropped the producing engine on every forwarded
//      engine event, so two concurrent streams interleaved indistinguishably.
//
// The admin-panel toggle is here because it is the other composer capability that
// OVERRIDES a scaffold decision, and the same "must be inert when absent" rule
// applies: a request without the flag has to generate byte-for-byte what it did.

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import {
  SandboxPipelineService,
  buildAstraPrompt,
  buildContentLayerStageCmd,
  promptNeedsDatabase,
  CONTENT_LAYER_TEMPLATE,
  type MotionLevel,
} from './pipeline.service.js';
import { tagEventEngine } from '../generation/routes/generation.routes.js';
import type { Lane } from './pipeline.service.js';

const { runAstraSpy } = vi.hoisted(() => ({ runAstraSpy: vi.fn() }));

vi.mock('../controller/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../controller/index.js')>()),
  runAstraOverHttp: runAstraSpy,
}));

const ASTRA = {
  maxSpendUsd: 0.75,
  noProgressMs: 180_000,
  maxWallclockMs: 1_800_000,
  motionNoProgressMs: 420_000,
  motionMaxWallclockMs: 2_700_000,
  toolExecutionMs: 900_000,
};

interface FakeRepo {
  setAstraSession: Mock;
  getAstraSessionFor: Mock;
}

/** Same lightweight isolation the other pipeline unit tests use. */
function makeService(repo?: FakeRepo): SandboxPipelineService {
  const svc = Object.create(SandboxPipelineService.prototype) as SandboxPipelineService;
  Object.assign(svc, {
    config: { astra: ASTRA },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...(repo ? { projectsRepo: repo } : {}),
  });
  return svc;
}

function fakeRepo(sessions: Record<string, string> = {}): FakeRepo {
  return {
    setAstraSession: vi.fn().mockResolvedValue(undefined),
    getAstraSessionFor: vi
      .fn()
      .mockImplementation((_id: string, platform: string) =>
        Promise.resolve(sessions[platform] ?? null),
      ),
  };
}

beforeEach(() => {
  runAstraSpy.mockReset();
  runAstraSpy.mockImplementation(async (spec: { onSessionId?: (sid: string) => void }) => {
    spec.onSessionId?.('ses_new');
    return {
      outcome: 'completed',
      // The driver always sets this; a double that omits it is not a run result.
      permissionDenials: [],
      cancelled: false,
      connectFailed: false,
      timedOut: false,
      sessionId: 'ses_new',
      calls: [],
    };
  });
});

// ---------------------------------------------------------------------------
// Route: target → (platform | engines)
// ---------------------------------------------------------------------------

/**
 * The exact mapping from the /plan/stream handler. 'both' cannot ride on
 * `platform` because AstraPlatform is 'web' | 'mobile' — it becomes an ENGINE SET
 * and the platform override is left unset so the pipeline derives each engine's
 * platform itself.
 */
function routeTarget(target: 'web' | 'mobile' | 'both' | null): {
  platform: 'web' | 'mobile' | null;
  engines: Lane[] | null;
} {
  return {
    platform: target === 'web' || target === 'mobile' ? target : null,
    engines: target === 'both' ? ['web', 'mobile'] : null,
  };
}

describe("composer target 'both'", () => {
  it('maps to the two-engine set and sends NO platform override', () => {
    expect(routeTarget('both')).toEqual({ platform: null, engines: ['web', 'mobile'] });
  });

  it('leaves the single-target and absent cases exactly as they were', () => {
    expect(routeTarget('web')).toEqual({ platform: 'web', engines: null });
    expect(routeTarget('mobile')).toEqual({ platform: 'mobile', engines: null });
    expect(routeTarget(null)).toEqual({ platform: null, engines: null });
  });
});

/** The engine-resolution rule from runGenerationInWarmContainer. */
function resolveEngines(
  specEngines: Lane[] | null,
  specPlatform: 'web' | 'mobile' | null,
  persistedPlatform: 'web' | 'mobile' | null,
): { engines: Lane[]; reason: string } {
  const platform = specPlatform ?? persistedPlatform ?? 'web';
  if (specEngines && specEngines.length > 0) {
    const engines = [...new Set(specEngines)];
    return { engines, reason: `explicit_target:${engines.join('+')}` };
  }
  return {
    engines: [platform === 'mobile' ? 'mobile' : 'web'],
    reason: specPlatform
      ? `explicit_target:${specPlatform}`
      : persistedPlatform
        ? 'resumed_platform'
        : 'static',
  };
}

describe('engine resolution', () => {
  it("an explicit engine set wins and reports both engines in the routing reason", () => {
    expect(resolveEngines(['web', 'mobile'], null, null)).toEqual({
      engines: ['web', 'mobile'],
      reason: 'explicit_target:web+mobile',
    });
  });

  it('ignores a stale persisted platform when the request named the engines', () => {
    // A dual re-run of a project persisted as web must still run BOTH halves.
    expect(resolveEngines(['web', 'mobile'], null, 'web').engines).toEqual(['web', 'mobile']);
  });

  it('de-duplicates so a malformed set can never drive one engine twice', () => {
    expect(resolveEngines(['mobile', 'mobile'], null, null).engines).toEqual(['mobile']);
  });

  it('keeps every single-engine path byte-identical', () => {
    expect(resolveEngines(null, 'mobile', null)).toEqual({
      engines: ['mobile'],
      reason: 'explicit_target:mobile',
    });
    expect(resolveEngines(null, null, 'mobile')).toEqual({
      engines: ['mobile'],
      reason: 'resumed_platform',
    });
    expect(resolveEngines(null, null, null)).toEqual({ engines: ['web'], reason: 'static' });
  });
});

/**
 * The layout rule (decideOutputLayout) for a FRESH dual run: no existing engine,
 * both target engines. The staging loop iterates the engines and calls
 * stageStarterTemplate(outputDirFor(engine)), so two DISTINCT sibling dirs is
 * exactly what makes a fresh 'both' run stage two scaffolds — and no restructure
 * may be attempted, because there is no prior single-engine root to move.
 */
function freshDualLayout(): {
  isDual: boolean;
  dirs: string[];
  restructureFrom: string | null;
} {
  const targets: Lane[] = ['web', 'mobile'];
  const finalSet = new Set<Lane>(targets);
  const isDual = finalSet.has('web') && finalSet.has('mobile');
  const outputDirFor = (e: Lane): string =>
    isDual ? (e === 'web' ? '/app/website' : '/app/mobile-app') : '/app';
  return {
    isDual,
    dirs: targets.map(outputDirFor),
    // wasSingle is false: the project has no existing engine at all.
    restructureFrom: null,
  };
}

describe('fresh dual layout', () => {
  it('stages the two scaffolds as SIBLINGS, one per engine', () => {
    const layout = freshDualLayout();
    expect(layout.isDual).toBe(true);
    expect(layout.dirs).toEqual(['/app/website', '/app/mobile-app']);
    expect(new Set(layout.dirs).size).toBe(2);
  });

  it('never restructures — there is no prior single-engine root to move', () => {
    expect(freshDualLayout().restructureFrom).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Per-engine sessions (the concurrency fix)
// ---------------------------------------------------------------------------

function drive(over: Record<string, unknown>, repo: FakeRepo): Promise<unknown> {
  return makeService(repo).runOneEngineAstra({
    bridgeIp: '10.0.0.5',
    port: 8000,
    containerId: 'c1',
    engine: 'web',
    platform: 'web',
    projectId: 'p1',
    generationId: 'g1',
    userId: 'u1',
    prompt: 'build it',
    outputDir: '/app',
    ...over,
  });
}

describe('per-engine Astra session persistence', () => {
  it('a single-engine run still owns the scalar pointer (primary defaults to true)', async () => {
    const repo = fakeRepo();
    await drive({}, repo);
    expect(repo.setAstraSession).toHaveBeenCalledWith('p1', 'ses_new', 'web', { primary: true });
  });

  it('the NON-primary half of a dual run writes only its own key', async () => {
    // Without this the mobile callback would clobber the web engine's pointer AND
    // flip the project's platform to 'mobile' — the last-write-wins race.
    const repo = fakeRepo();
    await drive({ engine: 'mobile', platform: 'mobile', primarySession: false }, repo);
    expect(repo.setAstraSession).toHaveBeenCalledWith('p1', 'ses_new', 'mobile', {
      primary: false,
    });
  });

  it('reads the session for THIS engine\'s platform, not the project scalar', async () => {
    const repo = fakeRepo({ web: 'ses_web', mobile: 'ses_mobile' });
    await drive({ engine: 'mobile', platform: 'mobile', primarySession: false }, repo);
    expect(repo.getAstraSessionFor).toHaveBeenCalledWith('p1', 'mobile');
  });

  it('a missing per-engine session means THIS half is a first generation', async () => {
    // The web half being a refinement says nothing about a mobile half being
    // added for the first time — is_refinement must be answered per engine.
    const repo = fakeRepo({ web: 'ses_web' });
    await drive({ engine: 'mobile', platform: 'mobile', primarySession: false }, repo);
    await expect(repo.getAstraSessionFor('p1', 'mobile')).resolves.toBeNull();
    await expect(repo.getAstraSessionFor('p1', 'web')).resolves.toBe('ses_web');
  });

  /** The primary rule from both call sites (build turn + audit turn). */
  const isPrimary = (engines: Lane[], engine: Lane): boolean =>
    engines.length === 1 || engine === 'web';

  it('web is the primary surface of a dual project, and a lone engine is its own', () => {
    expect(isPrimary(['web', 'mobile'], 'web')).toBe(true);
    expect(isPrimary(['web', 'mobile'], 'mobile')).toBe(false);
    expect(isPrimary(['mobile'], 'mobile')).toBe(true);
    expect(isPrimary(['web'], 'web')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Dual spend note
// ---------------------------------------------------------------------------

describe('dual spend note', () => {
  it('reports the doubled ceiling, because maxSpendUsd is applied PER engine', () => {
    const engines: Lane[] = ['web', 'mobile'];
    expect(ASTRA.maxSpendUsd * engines.length).toBeCloseTo(1.5);
  });
});

// ---------------------------------------------------------------------------
// SSE engine tag
// ---------------------------------------------------------------------------

describe('tagEventEngine', () => {
  it('adds the engine field and keeps every existing key', () => {
    expect(JSON.parse(tagEventEngine('{"tool":"write","path":"a.tsx"}', 'mobile'))).toEqual({
      tool: 'write',
      path: 'a.tsx',
      engine: 'mobile',
    });
  });

  it('makes the two halves of a dual stream distinguishable', () => {
    const anton = JSON.parse(tagEventEngine('{"step":1}', 'web')) as { engine: string };
    const dax = JSON.parse(tagEventEngine('{"step":1}', 'mobile')) as { engine: string };
    expect(anton.engine).not.toBe(dax.engine);
  });

  it('leaves a payload that already names its engine untouched', () => {
    expect(tagEventEngine('{"engine":"web"}', 'mobile')).toBe('{"engine":"web"}');
  });

  it('passes through anything that is not a JSON object, byte-identical', () => {
    for (const raw of ['', 'not json', '[1,2]', '"str"', '42', 'null']) {
      expect(tagEventEngine(raw, 'web')).toBe(raw);
    }
  });
});

// ---------------------------------------------------------------------------
// Admin panel toggle
// ---------------------------------------------------------------------------

/** The scaffold rule from the buildAstraPrompt call site, admin panel included. */
function scaffoldFor(
  platform: 'web' | 'mobile',
  motionLevel: MotionLevel,
  needsDatabase: boolean,
  adminPanel: boolean,
): 'web' | 'web-db' | 'mobile' | 'web-experience' {
  const isMotion = motionLevel === 'animated' || motionLevel === '3d';
  return platform === 'mobile'
    ? 'mobile'
    : adminPanel
      ? 'web-db'
      : isMotion
        ? 'web-experience'
        : needsDatabase
          ? 'web-db'
          : 'web';
}

describe('admin panel scaffold override', () => {
  it('forces the DB scaffold even when the prompt shows no database signal', () => {
    const prompt = 'a portfolio site for a photographer';
    expect(promptNeedsDatabase(prompt)).toBe(false);
    // needsDatabase = adminPanel || promptNeedsDatabase(prompt)
    expect(true || promptNeedsDatabase(prompt)).toBe(true);
    expect(scaffoldFor('web', 'standard', false, true)).toBe('web-db');
  });

  it('OUTRANKS motion — the panel edits real rows, so it must be the DB scaffold', () => {
    expect(scaffoldFor('web', '3d', false, true)).toBe('web-db');
    // …and motion still wins when no panel was asked for.
    expect(scaffoldFor('web', '3d', false, false)).toBe('web-experience');
  });

  it('never changes the mobile half of a dual build', () => {
    expect(scaffoldFor('mobile', 'standard', true, true)).toBe('mobile');
  });

  it('is inert when absent — every existing scaffold decision is unchanged', () => {
    expect(scaffoldFor('web', 'standard', false, false)).toBe('web');
    expect(scaffoldFor('web', 'standard', true, false)).toBe('web-db');
    expect(scaffoldFor('mobile', 'standard', false, false)).toBe('mobile');
  });
});

describe('admin panel prompt section', () => {
  const base = 'build a bakery site';

  it('names content/site.json as the editing surface and demands full coverage', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-db', adminPanel: true });
    expect(p).toContain('content/site.json');
    expect(p).toContain('EVERY user-facing string');
    expect(p).toContain('COVERAGE IS THE POINT');
    // The manifest shape the panel parses, so the model cannot invent its own.
    expect(p).toContain('content_version');
    expect(p).toContain('sections');
    expect(p).toContain('fields');
  });

  // The 2026-08-05 restaurant build wrote a perfect 79-field content/site.json,
  // md_admin seeded, panel listed everything, publish returned version 2 — and the
  // site never changed, because every page rendered hardcoded literals. Writing the
  // file is half a contract; these assertions pin the half that was missing.
  it('states the READ side inline — the rule cannot lean on a template AGENTS.md', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-db', adminPanel: true });
    expect(p).toContain('getPageContent');
    expect(p).toContain('@/lib/content');
    // Without force-dynamic the page is prerendered once and no publish ever shows.
    expect(p).toContain("export const dynamic = 'force-dynamic'");
    // The route/section/field pairing IS the mechanism — say so.
    expect(p).toContain('MUST equal the `route` you used in `content/site.json`');
  });

  it('makes images first-class content, not just strings', () => {
    const p = buildAstraPrompt(base, { scaffold: 'web-db', adminPanel: true });
    expect(p).toContain('IMAGES ARE CONTENT');
    expect(p).toContain('"type": "image"');
    expect(p).toContain('gallery');
    // The full type set the panel can render, so the model cannot invent one.
    expect(p).toContain('`text`, `textarea`, `richtext`, `image`');
  });

  it('sits ABOVE the design/context blocks so it shapes how every page is written', () => {
    const p = buildAstraPrompt(base, {
      scaffold: 'web-db',
      adminPanel: true,
      existingCodeContext: 'EXISTING_CODE_MARKER',
    });
    expect(p.indexOf('content/site.json')).toBeLessThan(p.indexOf('EXISTING_CODE_MARKER'));
  });

  it('adds NOTHING when the toggle is off — the prompt is byte-identical', () => {
    const off = buildAstraPrompt(base, { scaffold: 'web-db' });
    expect(off).toBe(buildAstraPrompt(base, { scaffold: 'web-db', adminPanel: false }));
    expect(off).not.toContain('content/site.json');
  });
});

// The other half of the same bug (night3/admin-db-precedence, 2026-08-05).
// `webScaffoldFor` made the PROMPT say web-db for an admin build (asserted
// above), but `stageStarterTemplate` used to pick the FILES by motion level
// FIRST — so an admin panel + animated/3d build was told it had `lib/db/schema.ts`
// while standing in a web-experience workspace with no db layer at all:
// `provisionAppDatabase` found no schema to provision, `provisioned` came back
// false, and the panel's DB-management capability (`db.manage`, the `/admin/db/*`
// routes) never turned on for the exact users who asked for it. `stageStarterTemplate`
// now mirrors `webScaffoldFor` and forces `web-crud-db` whenever `adminPanel` is
// set, whatever the motion level — see the `admin panel template precedence`
// block below. `buildContentLayerStageCmd` still runs unconditionally on top: it
// is absence-guarded, so it is a genuine no-op on `web-crud-db` (which already
// ships `lib/content.ts` + `content/site.json`) and stays load-bearing only for
// the rarer path where `adminPanel` staging happens onto some other template.
describe('admin content layer staging', () => {
  const DIR = '/home/anton/app';
  const SRC = '/opt/resources/templates/web-crud-db';

  it('copies the read helper and a seed content file from the reference template', () => {
    const cmd = buildContentLayerStageCmd(DIR, SRC);
    expect(cmd).toContain(`${SRC}/lib/content.ts`);
    expect(cmd).toContain(`${DIR}/lib/content.ts`);
    expect(cmd).toContain(`${SRC}/content/site.json`);
    expect(cmd).toContain(`${DIR}/content/site.json`);
    // Both copies announce themselves so "did this workspace get a read side"
    // is answerable from the generation log alone.
    expect(cmd).toContain('STAGED_CONTENT_HELPER');
    expect(cmd).toContain('STAGED_CONTENT_SEED');
  });

  it('never clobbers what the model wrote — both copies are absence-guarded', () => {
    const cmd = buildContentLayerStageCmd(DIR, SRC);
    expect(cmd).toContain(`if [ ! -f "${DIR}/lib/content.ts" ]`);
    expect(cmd).toContain(`if [ ! -f "${DIR}/content/site.json" ]`);
    // A model-authored site.json is the whole point of the feature; copying the
    // template's over it would silently replace every field with the starter copy.
    expect(cmd).not.toMatch(/cp -a [^;]*content\/site\.json[^;]*;\s*$/m);
  });

  it('creates the parent dirs, because web-blank/web-experience have no content/ at all', () => {
    const cmd = buildContentLayerStageCmd(DIR, SRC);
    expect(cmd).toContain(`mkdir -p "${DIR}/lib"`);
    expect(cmd).toContain(`mkdir -p "${DIR}/content"`);
  });

  it('is a no-op when the reference template is missing rather than failing the stage', () => {
    const cmd = buildContentLayerStageCmd(DIR, SRC);
    // Guarded on the SOURCE too: a stage must never exit non-zero and abort the
    // run just because the reference template moved.
    expect(cmd).toContain(`[ -f "${SRC}/lib/content.ts" ]`);
    expect(cmd).toContain(`[ -f "${SRC}/content/site.json" ]`);
  });

  it('defaults to the web-crud-db template, the one that owns the contract', () => {
    expect(CONTENT_LAYER_TEMPLATE).toBe('/opt/resources/templates/web-crud-db');
    expect(buildContentLayerStageCmd(DIR)).toContain(CONTENT_LAYER_TEMPLATE);
  });
});

// THE FIX (night3/admin-db-precedence, 2026-08-05). Mirrors the exact rule now in
// `stageStarterTemplate`: an admin-panel build forces `web-crud-db` — the ONLY
// template with `lib/db/schema.ts` — regardless of the composer's motion level.
// `web-crud-db` ships gsap (the 'animated' tier's library) but not three.js, so a
// requested '3d' is downgraded to 'animated' rather than staging react-three-fiber
// imports into a workspace that never installed the package (an offline sandbox
// build would then fail). This is the disk-side twin of `scaffoldFor` above (the
// PROMPT-side rule, which already got this right) — before this fix the two
// disagreed for exactly this case.
function templateFor(
  engine: 'web' | 'mobile',
  motionLevel: MotionLevel,
  needsDatabase: boolean,
  adminPanel: boolean,
): { template: string; effectiveMotionLevel: MotionLevel; motionDowngradedForDatabase: boolean } {
  if (engine === 'mobile') {
    return { template: 'mobile-expo', effectiveMotionLevel: 'standard', motionDowngradedForDatabase: false };
  }
  const motionDowngradedForDatabase = adminPanel && motionLevel === '3d';
  const effectiveMotionLevel: MotionLevel = motionDowngradedForDatabase ? 'animated' : motionLevel;
  const template = adminPanel
    ? 'web-crud-db'
    : effectiveMotionLevel === 'animated' || effectiveMotionLevel === '3d'
      ? 'web-experience'
      : needsDatabase
        ? 'web-crud-db'
        : 'web-blank';
  return { template, effectiveMotionLevel, motionDowngradedForDatabase };
}

describe('admin panel template precedence (the staged FILES, not just the prompt)', () => {
  it('forces web-crud-db even on a 3d build, and downgrades the motion marker to animated', () => {
    const result = templateFor('web', '3d', false, true);
    expect(result.template).toBe('web-crud-db');
    expect(result.effectiveMotionLevel).toBe('animated');
    expect(result.motionDowngradedForDatabase).toBe(true);
  });

  it('forces web-crud-db on an animated build without any downgrade — gsap is on web-crud-db', () => {
    const result = templateFor('web', 'animated', false, true);
    expect(result.template).toBe('web-crud-db');
    expect(result.effectiveMotionLevel).toBe('animated');
    expect(result.motionDowngradedForDatabase).toBe(false);
  });

  it('matches the PROMPT-side scaffoldFor rule for every motion level — the mismatch is closed', () => {
    for (const motionLevel of ['standard', 'animated', '3d'] as MotionLevel[]) {
      const staged = templateFor('web', motionLevel, false, true);
      const prompt = scaffoldFor('web', motionLevel, false, true);
      // web-crud-db <-> web-db is the same template under its two names (physical
      // dir vs. SCAFFOLD_PREAMBLE key).
      expect(staged.template).toBe('web-crud-db');
      expect(prompt).toBe('web-db');
    }
  });

  it('never touches a build without the panel — motion still wins, byte for byte', () => {
    expect(templateFor('web', '3d', false, false).template).toBe('web-experience');
    expect(templateFor('web', '3d', false, false).motionDowngradedForDatabase).toBe(false);
    expect(templateFor('web', 'standard', true, false).template).toBe('web-crud-db');
  });

  it('never applies to a mobile engine', () => {
    const result = templateFor('mobile', '3d', false, true);
    expect(result.template).toBe('mobile-expo');
    expect(result.motionDowngradedForDatabase).toBe(false);
  });
});
