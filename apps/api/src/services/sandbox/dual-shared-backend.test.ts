// dual-shared-backend.test.ts — a `target: 'both'` run is ONE product.
//
// THE RUN THIS EXISTS FOR. Gen c9e7ee62 was asked, in these words, for "Shared
// data between web and app". It shipped a website about one book and a mobile app
// about a DIFFERENT book, with no backend anywhere. The dual MECHANISM worked
// perfectly — two lanes, two previews, two clean gates. The dual PROMISE did not.
//
// Four independent links had to break for that, and each one is pinned below:
//   1. `promptNeedsDatabase` is a keyword regex, and "shared data between web and
//      app" scores zero on it — so nothing staged a backend. A dual now stages one
//      BY DEFINITION (resolveCompanionBackend), because two clients that cannot
//      read the same rows are not one product.
//   2. The backend was staged into the MOBILE workspace, which the preview boot
//      path deliberately never looks at (one :5000 per container, web lane owns
//      it). It goes to the website workspace now (companionBackendEngine).
//   3. Only the dax lane was told a `server/` existed. Both lanes are told now,
//      with byte-identical contract text — two concurrent agents can only agree on
//      something decided before either started.
//   4. The scaffold chain read as "motion outranks database". It composes now
//      (webScaffoldFor): the data lives in `server/`, not in the template.
//
// The negative assertions matter as much as the positive ones: every single-lane
// path must generate exactly what it did before.

import { describe, it, expect } from 'vitest';
import {
  buildAstraPrompt,
  resolveCompanionBackend,
  companionBackendEngine,
  webScaffoldFor,
  promptNeedsDatabase,
} from './pipeline.service.js';
import type { Engine } from './pipeline-launcher.js';

const BOTH: readonly Engine[] = ['anton', 'dax'];
const WEB_ONLY: readonly Engine[] = ['anton'];
const MOBILE_ONLY: readonly Engine[] = ['dax'];

const BRIEF =
  'A reading tracker. Users keep a shelf of books they own and log the pages they read each day.';

describe('link 1 — a dual stages the shared backend by definition, not by keyword', () => {
  it('reproduces the regex miss that started this: the literal request scores zero', () => {
    expect(promptNeedsDatabase('Shared data between web and app')).toBe(false);
  });

  it('stages the backend for a greenfield dual even when nothing hints at a database', () => {
    expect(
      resolveCompanionBackend({
        partialSpec: null,
        engines: BOTH,
        isDual: true,
        override: undefined,
        needsDatabase: false,
      }),
    ).toBe(true);
  });

  it('still lets a caller opt OUT explicitly (the convert flow passes false)', () => {
    expect(
      resolveCompanionBackend({
        partialSpec: null,
        engines: BOTH,
        isDual: true,
        override: false,
        needsDatabase: true,
      }),
    ).toBe(false);
  });

  it('leaves single-lane MOBILE behaviour exactly as it was', () => {
    const base = { partialSpec: null, engines: MOBILE_ONLY, isDual: false, override: undefined };
    expect(resolveCompanionBackend({ ...base, needsDatabase: false })).toBe(false);
    expect(resolveCompanionBackend({ ...base, needsDatabase: true })).toBe(true);
  });

  it('never gives a greenfield WEB-ONLY run a companion backend (it gets web-db instead)', () => {
    expect(
      resolveCompanionBackend({
        partialSpec: null,
        engines: WEB_ONLY,
        isDual: false,
        override: undefined,
        needsDatabase: true,
      }),
    ).toBe(false);
  });
});

describe('link 2 — the one backend is staged where the preview actually boots it', () => {
  it('puts a dual backend in the WEBSITE lane', () => {
    expect(companionBackendEngine({ partial: false, engines: BOTH, isDual: true })).toBe('anton');
  });

  it('puts a single-lane mobile backend in the app workspace, as before', () => {
    expect(companionBackendEngine({ partial: false, engines: MOBILE_ONLY, isDual: false })).toBe(
      'dax',
    );
  });

  it('keeps a partial run on its own single engine', () => {
    expect(companionBackendEngine({ partial: true, engines: WEB_ONLY, isDual: false })).toBe(
      'anton',
    );
  });
});

describe('link 3 — BOTH lanes are told about server/, in identical words', () => {
  const webPrompt = buildAstraPrompt('build it', {
    scaffold: 'web',
    companionBackend: 'dual-web',
    sharedProductFacts: BRIEF,
  });
  const mobilePrompt = buildAstraPrompt('build it', {
    scaffold: 'mobile',
    companionBackend: 'dual-mobile',
    sharedProductFacts: BRIEF,
  });

  it('gives the WEB lane the companion-backend block it never used to get', () => {
    expect(webPrompt).toMatch(/ONE product, TWO clients, ONE backend/);
    expect(webPrompt).toMatch(/you OWN the shared backend/);
    expect(webPrompt).toMatch(/server\/src\/db\/schema\.ts/);
    expect(webPrompt).toMatch(/NEXT_PUBLIC_API_URL/);
  });

  it('tells the MOBILE lane it is a CLIENT and must not build a second backend', () => {
    expect(mobilePrompt).toMatch(/ONE product, TWO clients, ONE backend/);
    expect(mobilePrompt).toMatch(/NOT IN THIS WORKSPACE/);
    expect(mobilePrompt).toMatch(/Do NOT create a `server\/` folder here/);
    expect(mobilePrompt).toMatch(/EXPO_PUBLIC_API_URL/);
  });

  it('hands both lanes the SAME route convention, character for character', () => {
    const contract = (p: string): string => {
      const start = p.indexOf('--- ONE product, TWO clients, ONE backend');
      const end = p.indexOf('\n--- Your half:', start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      return p.slice(start, end);
    };
    expect(contract(webPrompt)).toBe(contract(mobilePrompt));
    expect(contract(webPrompt)).toMatch(/GET {4}\/<entities>/);
  });

  it('fires the TypeScript-only server rule for the web lane too', () => {
    // shouldCheckTsOnly keys off companionBackend, so the dual-web mode has to
    // reach it — a JavaScript `server/` is unbuildable by the same gate.
    expect(webPrompt).toMatch(/TypeScript/);
  });

  it('leaves a single-lane mobile build on the original greenfield preamble', () => {
    const solo = buildAstraPrompt('build it', {
      scaffold: 'mobile',
      companionBackend: 'greenfield-mobile',
    });
    expect(solo).toMatch(/companion backend server in the `server\/` folder/);
    expect(solo).not.toMatch(/ONE product, TWO clients/);
    expect(solo).not.toMatch(/SHARED PRODUCT FACTS/);
  });
});

describe('link 3b — one brief, both lanes, same words', () => {
  it('injects the expanded brief identically into both prompts', () => {
    const web = buildAstraPrompt('build it', {
      scaffold: 'web',
      companionBackend: 'dual-web',
      sharedProductFacts: BRIEF,
    });
    const mobile = buildAstraPrompt('build it', {
      scaffold: 'mobile',
      companionBackend: 'dual-mobile',
      sharedProductFacts: BRIEF,
    });
    const facts = (p: string): string => p.slice(p.indexOf('--- SHARED PRODUCT FACTS'));
    expect(facts(web)).toContain(BRIEF);
    expect(facts(web)).toBe(facts(mobile));
  });

  it('is inert when there is no brief (every single-lane run)', () => {
    expect(buildAstraPrompt('build it', { scaffold: 'web' })).not.toMatch(/SHARED PRODUCT FACTS/);
    expect(
      buildAstraPrompt('build it', { scaffold: 'web', sharedProductFacts: '   ' }),
    ).not.toMatch(/SHARED PRODUCT FACTS/);
  });
});

describe('link 4 — motion and data compose instead of competing', () => {
  it('keeps the motion template AND the shared backend on an animated dual', () => {
    expect(
      webScaffoldFor({
        adminPanel: false,
        isMotionBuild: true,
        companionBackend: true,
        needsDatabase: true,
      }),
    ).toBe('web-experience');
  });

  it('never pairs the in-process web-db layer with a shared server/', () => {
    expect(
      webScaffoldFor({
        adminPanel: false,
        isMotionBuild: false,
        companionBackend: true,
        needsDatabase: true,
      }),
    ).toBe('web');
  });

  it('leaves every non-dual choice exactly as it was', () => {
    const base = { companionBackend: false };
    expect(
      webScaffoldFor({ ...base, adminPanel: true, isMotionBuild: true, needsDatabase: false }),
    ).toBe('web-db');
    expect(
      webScaffoldFor({ ...base, adminPanel: false, isMotionBuild: true, needsDatabase: true }),
    ).toBe('web-experience');
    expect(
      webScaffoldFor({ ...base, adminPanel: false, isMotionBuild: false, needsDatabase: true }),
    ).toBe('web-db');
    expect(
      webScaffoldFor({ ...base, adminPanel: false, isMotionBuild: false, needsDatabase: false }),
    ).toBe('web');
  });
});
