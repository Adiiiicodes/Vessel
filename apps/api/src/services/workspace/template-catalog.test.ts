// The template catalogue and the brief heuristic. (T105.)
//
// Two things are pinned here and they fail in different ways.
//
// THE CATALOGUE is the only gate on `workspaces.template`, because the column
// is deliberately free text with no CHECK (workspaces-threads-runs.md §1.1). So
// a `run_config` that the migration's own shape function would reject, or a
// template id that names no directory under `sandbox/templates/`, gets past the
// database and surfaces as a workspace whose stage step copied nothing.
//
// THE HEURISTIC is a rule a person can disagree with, which is exactly why it
// is one function with a test rather than an `if` chain inside a route handler.
// The cases below are the ones that decided its shape.

import { describe, it, expect } from 'vitest';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  TEMPLATES,
  TEMPLATE_IDS,
  engineForTemplate,
  isTemplateId,
  pickTemplateForBrief,
  routeBrief,
  titleFromBrief,
} from './template-catalog.js';
import { TEMPLATES_ROOT } from '../../test-helpers/paths.js';

describe('the template catalogue', () => {
  it('names exactly the template directories that are baked into the image', () => {
    // `sandbox/base/Dockerfile` runs `npm install` in every directory under
    // `sandbox/templates` that has a `.vessel-template` marker AND a
    // package.json, and `stageStarterTemplate` copies from
    // `/opt/resources/templates/<name>`. A catalogue entry with no directory is
    // a create request that stages an empty workspace and then fails to boot;
    // a directory with no catalogue entry is a template nobody can pick.
    const onDisk = readdirSync(TEMPLATES_ROOT)
      .filter((name) => {
        const dir = join(TEMPLATES_ROOT, name);
        return (
          statSync(dir).isDirectory() &&
          existsSync(join(dir, '.vessel-template')) &&
          existsSync(join(dir, 'package.json'))
        );
      })
      .sort();
    expect(onDisk).toEqual([...TEMPLATE_IDS].sort());
  });

  it('keys every entry by its own id', () => {
    for (const id of TEMPLATE_IDS) expect(TEMPLATES[id].id).toBe(id);
  });

  // The migration installs `workspace_run_config_is_valid` as a CHECK, so a
  // malformed run_config is a 500 out of an INSERT the caller cannot read. This
  // is the same predicate, in TypeScript, applied to every entry before one can
  // ever reach the database.
  it('carries a run_config the database CHECK would accept', () => {
    for (const id of TEMPLATE_IDS) {
      const cfg = TEMPLATES[id].runConfig;
      expect(cfg).toHaveProperty('devCommand');
      expect(Array.isArray(cfg.ports)).toBe(true);
      for (const p of cfg.ports) {
        expect(typeof p.name).toBe('string');
        expect(typeof p.port).toBe('number');
        expect(['private', 'team', 'public']).toContain(p.visibility);
      }
    }
  });

  // A `public` port is reachable through the preview proxy with NO Bearer and
  // no preview token — it is an authorization input, not a label. Nothing in
  // T105 has a reason to open one, and a template that quietly did would
  // publish every workspace created from it.
  it('declares no publicly reachable port', () => {
    for (const id of TEMPLATE_IDS) {
      for (const p of TEMPLATES[id].runConfig.ports) {
        expect(p.visibility).toBe('private');
      }
    }
  });

  // `bootPreviewBestEffort` publishes the container's :3000 for the web lane
  // and :3001 only for the mobile lane of a DUAL project. A standalone
  // workspace has one lane, so a template that declared any other port would
  // describe a server nothing can reach.
  it('binds every template to the one published container port', () => {
    for (const id of TEMPLATE_IDS) {
      for (const p of TEMPLATES[id].runConfig.ports) expect(p.port).toBe(3000);
    }
  });

  // `workspaces_engine_check` is `('web','mobile','both')`, and no single
  // template stages the two trees a `'both'` workspace would need.
  it('offers no template that claims to target both platforms', () => {
    for (const id of TEMPLATE_IDS) {
      expect(TEMPLATES[id].targets).not.toContain('both');
      expect(TEMPLATES[id].targets).toContain(engineForTemplate(id));
    }
  });

  it('rejects a name that is not in the catalogue', () => {
    expect(isTemplateId('web-blank')).toBe(true);
    expect(isTemplateId('web-blanks')).toBe(false);
    expect(isTemplateId('../../etc/passwd')).toBe(false);
    expect(isTemplateId(undefined)).toBe(false);
    expect(isTemplateId(7)).toBe(false);
  });
});

describe('routeBrief', () => {
  it('sends a plain brief to the blank web template', () => {
    expect(pickTemplateForBrief('a landing page for my coffee roastery')).toBe('web-blank');
  });

  it('sends motion and 3D language to web-experience', () => {
    expect(pickTemplateForBrief('an immersive 3D product tour')).toBe('web-experience');
    expect(pickTemplateForBrief('a site with parallax scrollytelling')).toBe('web-experience');
    expect(routeBrief('lots of animation, please').reason).toBe('motion-words');
  });

  it('keeps a data brief on web-blank when the deployment has no database', () => {
    expect(routeBrief('a CRUD app for tracking inventory', undefined, { databaseAvailable: false })).toEqual({
      template: 'web-blank',
      reason: 'data-words-no-db',
    });
  });

  it('sends data, CRUD and admin language to web-crud-db', () => {
    expect(pickTemplateForBrief('a CRUD app for tracking inventory')).toBe('web-crud-db');
    expect(pickTemplateForBrief('an admin panel for our orders')).toBe('web-crud-db');
    expect(pickTemplateForBrief('users should be able to sign up and log in')).toBe(
      'web-crud-db',
    );
  });

  it('sends mobile and store language to mobile-expo', () => {
    expect(pickTemplateForBrief('an iOS app for tracking runs')).toBe('mobile-expo');
    expect(pickTemplateForBrief('ship it to the App Store')).toBe('mobile-expo');
    expect(pickTemplateForBrief('a React Native habit tracker')).toBe('mobile-expo');
  });

  // PLATFORM WINS. `web-experience` is a Next.js tree: routing this to it
  // because it says "3D" would answer a request for a phone app with a website.
  // Motion and database are both properties OF a web build; platform is not.
  it('prefers the platform over the motion tier when a brief says both', () => {
    expect(pickTemplateForBrief('an iPhone app with a 3D shoe viewer')).toBe('mobile-expo');
  });

  // Between the two WEB tiers the spec's order stands, and it matches
  // `runStagePhase`'s own precedence for a non-admin build: `web-crud-db` has
  // gsap but no three.js, so a motion request would be silently downgraded.
  it('prefers the motion tier over the data tier for a web brief', () => {
    expect(pickTemplateForBrief('an animated dashboard for our sales database')).toBe(
      'web-experience',
    );
  });

  // The whole point of asking the question in the dialog.
  it('lets an explicit target overrule the words', () => {
    expect(routeBrief('a 3D product tour', 'mobile')).toEqual({
      template: 'mobile-expo',
      reason: 'target',
    });
    // …and in the other direction: "web" must not be dragged to Expo by the
    // word "iOS" appearing in a sentence about who the site is for. The brief
    // still routes on its remaining words, so this is not just "not mobile".
    expect(
      pickTemplateForBrief('a place where our iOS team can log in and manage orders', 'web'),
    ).toBe('web-crud-db');
    // Without the target, the same sentence is an app for that team's phones.
    expect(
      pickTemplateForBrief('a place where our iOS team can log in and manage orders'),
    ).toBe('mobile-expo');
  });

  // THE ONE THE FIRST LIVE BRIEF FOUND. This exact sentence routed to
  // `web-blank` on the `default` arm, and `web-blank` can never acquire a
  // database afterwards — the sandbox has no internet and node_modules is
  // frozen — so the miss is unrecoverable inside the workspace rather than a
  // near-miss. "save", "collection", "library", "tracker" are how a brief says
  // it wants to keep something.
  it('hears a brief asking to keep things, however it says it', () => {
    expect(
      pickTemplateForBrief('a recipe box where I can save recipes, tag them and search by ingredient'),
    ).toBe('web-crud-db');
    expect(pickTemplateForBrief('a collection of my favourite films')).toBe('web-crud-db');
    expect(pickTemplateForBrief('a reading library for the team')).toBe('web-crud-db');
    expect(pickTemplateForBrief('a habit tracker for the web')).toBe('web-crud-db');
  });

  // …and the words are still words. "collective" is not "collection", and a
  // brochure site does not become a database because it mentions a shop.
  it('does not hear persistence in a word that merely contains one', () => {
    expect(pickTemplateForBrief('a site for a photography collective')).toBe('web-blank');
    expect(pickTemplateForBrief('a one-page brochure for a bakery')).toBe('web-blank');
  });

  // `includes` matches "kiosk" for 'ios' and "studios" for 'ios' — a portfolio
  // brief would have shipped an Expo app. Word boundaries, not substrings.
  it('matches whole words, not substrings', () => {
    expect(pickTemplateForBrief('a site for a photography studios collective')).toBe(
      'web-blank',
    );
    expect(pickTemplateForBrief('a kiosk screen for our lobby')).toBe('web-blank');
  });

  it('is case- and punctuation-insensitive', () => {
    expect(pickTemplateForBrief('A CRUD App. Nothing fancy.')).toBe('web-crud-db');
    expect(pickTemplateForBrief('MOBILE, please')).toBe('mobile-expo');
  });

  it('always answers with a template that exists', () => {
    for (const brief of ['', '   ', 'x', 'a'.repeat(5000)]) {
      expect(isTemplateId(pickTemplateForBrief(brief))).toBe(true);
    }
  });
});

describe('titleFromBrief', () => {
  it('takes the first clause', () => {
    expect(titleFromBrief('A recipe box. It should have photos.')).toBe('A recipe box');
  });

  it('cuts a long clause at a word boundary', () => {
    const title = titleFromBrief('a '.repeat(80));
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title).not.toMatch(/\s$/);
  });

  it('never returns an empty title', () => {
    expect(titleFromBrief('   ')).toBe('New workspace');
    expect(titleFromBrief('...')).toBe('...');
  });
});
