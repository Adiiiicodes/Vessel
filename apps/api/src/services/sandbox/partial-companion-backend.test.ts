// Partial Gen 2.0 — the pipeline-side seams that decide (a) which engine builds a
// gap and (b) whether the companion `server/` workspace is staged for a partial
// run. Both were silent failure modes: a mis-routed scope produces a plausible
// dual-layout build, and a missing companion backend produces an app with nothing
// behind it. Pure functions, so this suite always runs.

import { describe, it, expect } from 'vitest';
import {
  buildAstraPrompt,
  buildRestructureOwnerProbeScript,
  buildRestructureScript,
  chooseRestructureUser,
  classifyRestructureOutcome,
  containerUserForUid,
  engineForPartialScope,
  isExtendModeRoot,
  partialNeedsCompanionBackend,
  PARTIAL_API_CLIENT_SOURCE,
  WORKSPACE_USER,
} from './pipeline.service.js';
import type { ConfirmedSpec, PartialScope } from '../generation/types/partial-gen.types.js';

function specFor(scope: PartialScope): ConfirmedSpec {
  return {
    gap_target: { kind: scope, summary: '', module_spec: null },
    partial_scope: scope,
    resolved_slots: {},
    summary: { will_build: [], will_modify: [], assumptions: [], estimated_credits: 0 },
    module_spec: null,
  };
}

describe('engineForPartialScope', () => {
  it('routes the mobile scopes to mobile and the web scopes to web', () => {
    const routed: Record<PartialScope, string> = {
      web_frontend: engineForPartialScope('web_frontend'),
      web_backend: engineForPartialScope('web_backend'),
      mobile_app: engineForPartialScope('mobile_app'),
      mobile_backend: engineForPartialScope('mobile_backend'),
      admin_panel: engineForPartialScope('admin_panel'),
      module: engineForPartialScope('module'),
    };
    expect(routed).toEqual({
      web_frontend: 'web',
      web_backend: 'web',
      mobile_app: 'mobile',
      // Pairing C builds a SERVER, but the source repo is the Expo app: routing it
      // to dax keeps the final engine single ⇒ outputDirFor '/app' ⇒ `server/` is
      // staged beside the cloned app rather than the app being moved to
      // /app/website by the single→dual restructure.
      mobile_backend: 'mobile',
      admin_panel: 'web',
      module: 'web',
    });
  });
});

describe('partialNeedsCompanionBackend', () => {
  it('stages the server/ workspace for BOTH backend pairings (D1), and only those', () => {
    const decided = Object.fromEntries(
      (
        [
          'web_frontend',
          'web_backend',
          'mobile_app',
          'mobile_backend',
          'admin_panel',
          'module',
        ] as PartialScope[]
      ).map((s) => [s, partialNeedsCompanionBackend(specFor(s))]),
    );
    expect(decided).toEqual({
      // Pairing A — anton lane, but still the Fastify+Drizzle+Neon server/ (D1).
      web_backend: true,
      // Pairing C — dax lane.
      mobile_backend: true,
      // Pairings B and D build a CLIENT over the backend the repo already has.
      web_frontend: false,
      mobile_app: false,
      // These extend the existing app in place.
      admin_panel: false,
      module: false,
    });
  });

  it('reads partial_scope, not gap_target.kind (the pipeline threads the frozen scope)', () => {
    const spec = specFor('mobile_backend');
    expect(
      partialNeedsCompanionBackend({
        ...spec,
        gap_target: { kind: 'module', summary: '', module_spec: null },
      }),
    ).toBe(true);
  });
});

describe('PARTIAL_API_CLIENT_SOURCE — the committed D4 artifact', () => {
  it('exposes the helpers the prompt tells the agent to import', () => {
    for (const sym of ['API_BASE_URL', 'apiFetch', 'setAuthToken', 'getAuthToken']) {
      expect(PARTIAL_API_CLIENT_SOURCE).toMatch(new RegExp(`export (const|function|async function) ${sym}\\b`));
    }
  });

  it('bakes the URL as a DEFAULT under both public env prefixes', () => {
    // The baked default is the whole point: `.env` is gitignored in the user's repo,
    // so a fresh clone must still reach the live backend.
    expect(PARTIAL_API_CLIENT_SOURCE).toMatch(/process\.env\.NEXT_PUBLIC_API_URL/);
    expect(PARTIAL_API_CLIENT_SOURCE).toMatch(/process\.env\.EXPO_PUBLIC_API_URL/);
    expect(PARTIAL_API_CLIENT_SOURCE).toContain("'__API_BASE_URL__'");
  });

  it('carries the self-recognition marker so a re-run does not write a second copy', () => {
    expect(PARTIAL_API_CLIENT_SOURCE).toContain('__MD_GENERATED_API_CLIENT__');
  });

  it('is heredoc-safe (no delimiter collision, no unsubstituted placeholders left)', () => {
    expect(PARTIAL_API_CLIENT_SOURCE).not.toContain('MD_API_CLIENT_EOF');
    const staged = PARTIAL_API_CLIENT_SOURCE.replace('__API_BASE_URL__', 'https://api-x.example');
    expect(staged).not.toContain('__API_BASE_URL__');
  });
});

describe('buildAstraPrompt — companion backend directives', () => {
  const base = 'build the API for my notes app';

  it('a partial run gets the backend directives WITHOUT a scaffold preamble', () => {
    // The block used to be skipped wholesale for partial runs, so a staged server/
    // was invisible to the agent.
    const p = buildAstraPrompt(base, { companionBackend: 'extend-mobile', existingCodeContext: 'ctx' });
    expect(p).toMatch(/server\/src\/db\/schema\.ts/);
    // No scaffold preamble — the workspace is an arbitrary cloned repo.
    expect(p).not.toMatch(/ALREADY a working Expo/);
    expect(p).not.toMatch(/ALREADY a working Next\.js/i);
  });

  it('no companion backend ⇒ no backend directives at all', () => {
    const p = buildAstraPrompt(base, { existingCodeContext: 'ctx' });
    expect(p).not.toMatch(/server\/src\/db\/schema\.ts/);
  });

  // The greenfield preamble promises `apiFetch` from `@/lib/api` "(already wired)"
  // and EXPO_PUBLIC_API_URL. Both exist ONLY in our Expo template — on a cloned
  // repo that text is a lie, which is what these variants fix.
  it('greenfield-mobile keeps the template promises', () => {
    const p = buildAstraPrompt(base, { scaffold: 'mobile', companionBackend: 'greenfield-mobile' });
    expect(p).toMatch(/@\/lib\/api` \(already wired\)/);
    expect(p).toMatch(/EXPO_PUBLIC_API_URL/);
  });

  for (const mode of ['extend-mobile', 'extend-web'] as const) {
    describe(mode, () => {
      const p = buildAstraPrompt(base, { companionBackend: mode, apiClientPath: 'lib/backend-api.ts' });

      it('never claims the template helpers are already wired', () => {
        expect(p).not.toMatch(/already wired/i);
        // `@/lib/api` may only appear as a warning NOT to reach for it.
        expect(p).not.toMatch(/from `@\/lib\/api`/);
        expect(p).not.toMatch(/injected as EXPO_PUBLIC_API_URL/);
      });

      it("says the repo is the user's own, cloned as-is", () => {
        expect(p).toMatch(/user's OWN/);
        expect(p).toMatch(/NOT our template/);
        expect(p).toMatch(/do NOT scaffold a new/i);
      });

      it('names the injected committed client instead of inventing a path', () => {
        expect(p).toMatch(/lib\/backend-api\.ts/);
        expect(p).toMatch(/baked in as its default/);
      });

      it('demands the existing code be REWIRED (D4), not just a server added', () => {
        expect(p).toMatch(/REWIRE THE EXISTING/);
        expect(p).toMatch(/required, not optional/);
        expect(p).toMatch(/mock/i);
      });

      it('keeps the D1 stack: no framework-native routes, no second backend', () => {
        expect(p).toMatch(/Fastify \+ TypeScript \+ Drizzle ORM \+ Postgres/);
        expect(p).toMatch(/no framework-native API routes/);
      });

      it('tells the agent to create a client when staging failed', () => {
        const noClient = buildAstraPrompt(base, { companionBackend: mode, apiClientPath: null });
        expect(noClient).toMatch(/no API client in this repo yet/);
        expect(noClient).not.toMatch(/lib\/backend-api\.ts/);
      });
    });
  }

  it('the mobile and web extend variants describe their own workspace', () => {
    const mobile = buildAstraPrompt(base, { companionBackend: 'extend-mobile' });
    const web = buildAstraPrompt(base, { companionBackend: 'extend-web' });
    expect(mobile).toMatch(/Expo \/ React Native repository/);
    expect(mobile).toMatch(/AsyncStorage/);
    expect(web).toMatch(/web repository/);
    expect(web).toMatch(/pages/);
    expect(web).not.toMatch(/AsyncStorage/);
  });
});

// ---------------------------------------------------------------------------
// P3 — the single→DUAL restructure. Production logged `incremental_restructure_done`
// while every `mv` inside it failed with "Permission denied", then built on the
// half-moved tree. These pin the two properties that prevents: the script runs as
// the /app OWNER, and "no news" is no longer read as success.
// ---------------------------------------------------------------------------

describe('buildRestructureScript', () => {
  it('creates the subdir and moves the root in ONE script, skipping both dual subdirs', () => {
    const s = buildRestructureScript('website');
    expect(s).toContain('mkdir -p /app/website');
    expect(s).toContain('! -name website');
    expect(s).toContain('! -name mobile-app');
    expect(s).toContain('-exec mv -t /app/website {} +');
  });

  it('emits BOTH verification markers — the exit code and the post-move /app root', () => {
    const s = buildRestructureScript('mobile-app');
    expect(s).toContain('echo "__RESTRUCTURE_EXIT=$?"');
    expect(s).toMatch(/__RESTRUCTURE_LEFT=\$\(find \/app -maxdepth 1 -mindepth 1/);
  });

  it('does NOT create the subdir with a separate privileged step (same identity, one script)', () => {
    // The old bug: root made the dir, a non-root mv then could not write into it.
    // Everything must happen inside this one script so it runs under one identity.
    const s = buildRestructureScript('website');
    expect(s.indexOf('mkdir -p /app/website')).toBeLessThan(s.indexOf('-exec mv'));
    expect(s).not.toContain('sh -c');
  });
});

describe('classifyRestructureOutcome', () => {
  it('exit 0 with an EMPTY /app root is the only pass', () => {
    const r = classifyRestructureOutcome('__RESTRUCTURE_EXIT=0\n__RESTRUCTURE_LEFT=\n');
    expect(r).toEqual({ ok: true, exitCode: 0, leftover: [] });
  });

  it('the production failure — mv stderr, exit 1, everything still at the root — is a FAIL', () => {
    const out =
      "mv: cannot move '/app/lib' to '/app/website/lib': Permission denied\n" +
      '__RESTRUCTURE_EXIT=1\n' +
      '__RESTRUCTURE_LEFT=/app/lib /app/app /app/package.json /app/components \n';
    const r = classifyRestructureOutcome(out);
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.leftover).toEqual(['/app/lib', '/app/app', '/app/package.json', '/app/components']);
  });

  it('a PARTIAL move that still exits 0 is a FAIL (leftovers are authoritative)', () => {
    const r = classifyRestructureOutcome('__RESTRUCTURE_EXIT=0\n__RESTRUCTURE_LEFT=/app/lib \n');
    expect(r.ok).toBe(false);
    expect(r.leftover).toEqual(['/app/lib']);
  });

  it('missing markers (the exec itself died) is a FAIL, never a silent pass', () => {
    expect(classifyRestructureOutcome('exec_failed: Error: container gone').ok).toBe(false);
    expect(classifyRestructureOutcome('').ok).toBe(false);
    expect(classifyRestructureOutcome('__RESTRUCTURE_EXIT=0\n').ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P3b — the SECOND ownership case. The P3 fix pinned the mover to uid 1100, which
// is right for a greenfield/hydrated workspace but wrong for an EXTEND run: that
// workspace comes from `git clone`, which used to run as root, so /app's entries
// were root-owned and the uid-1100 mover hit "Operation not permitted" on every
// rename (project acb5c4b4 — a MERN monorepo whose leftovers were .git,
// compose.yaml, frontend, backend). Nothing in the sandbox can chown (CapDrop:ALL,
// no CAP_CHOWN), so the mover's identity must MATCH the entries' owner.
// ---------------------------------------------------------------------------

describe('buildRestructureOwnerProbeScript', () => {
  it('stats the same entries the restructure will move (both dual subdirs skipped)', () => {
    const s = buildRestructureOwnerProbeScript();
    expect(s).toContain('find /app -maxdepth 1 -mindepth 1');
    expect(s).toContain('! -name website');
    expect(s).toContain('! -name mobile-app');
    expect(s).toContain("stat -c '__RESTRUCTURE_UID=%u'");
    expect(s).toContain('__RESTRUCTURE_OWNER_PROBE_DONE');
  });
});

describe('containerUserForUid', () => {
  it('maps the two identities that actually own a workspace', () => {
    expect(containerUserForUid(0)).toBe('root');
    expect(containerUserForUid(1100)).toBe(WORKSPACE_USER);
    expect(containerUserForUid(1100)).toBe(WORKSPACE_USER);
  });

  it('passes an unknown uid through numerically (docker accepts it)', () => {
    expect(containerUserForUid(4242)).toBe('4242');
  });
});

describe('chooseRestructureUser', () => {
  // The production failure: a root-owned clone. The mover MUST be root here —
  // picking astra is exactly what produced the EPERM leftovers.
  it('picks root for a root-owned clone (the P3b regression)', () => {
    const probe =
      '__RESTRUCTURE_UID=0\n__RESTRUCTURE_UID=0\n__RESTRUCTURE_UID=0\n__RESTRUCTURE_UID=0\n' +
      '__RESTRUCTURE_OWNER_PROBE_DONE\n';
    const r = chooseRestructureUser(probe, WORKSPACE_USER);
    expect(r.user).toBe('root');
    expect(r.uids).toEqual([0]);
    expect(r.mixed).toBe(false);
  });

  // ...and the P3 case still resolves to astra, so that fix is not undone.
  it('picks astra for a greenfield / hydrated uid-1100 workspace', () => {
    const probe = '__RESTRUCTURE_UID=1100\n__RESTRUCTURE_UID=1100\n__RESTRUCTURE_OWNER_PROBE_DONE\n';
    const r = chooseRestructureUser(probe, 'root');
    expect(r.user).toBe(WORKSPACE_USER);
    expect(r.mixed).toBe(false);
  });

  it('flags a mixed-ownership tree that no single identity can move', () => {
    const probe =
      '__RESTRUCTURE_UID=0\n__RESTRUCTURE_UID=1100\n__RESTRUCTURE_UID=0\n__RESTRUCTURE_OWNER_PROBE_DONE\n';
    const r = chooseRestructureUser(probe, WORKSPACE_USER);
    expect(r.mixed).toBe(true);
    // Majority still wins — the fail-loud verification catches the leftovers.
    expect(r.user).toBe('root');
    expect(r.uids.sort()).toEqual([0, 1100]);
  });

  it('falls back to the caller guess when the probe returned nothing', () => {
    expect(chooseRestructureUser('', WORKSPACE_USER).user).toBe(WORKSPACE_USER);
    expect(chooseRestructureUser('__RESTRUCTURE_OWNER_PROBE_DONE\n', 'root').user).toBe('root');
  });
});

// Train #27 — the /import wizard's admin_panel scope on an EXISTING web repo
// (a cloned monorepo with frontend/ + backend/, no ROOT package.json) got a
// fresh web-crud-db Next.js/Drizzle/Neon scaffold staged OVER /app, burying
// the imported app and becoming what the preview served. `isExtendModeRoot`
// is the guard that now suppresses ALL template staging at an extend run's
// un-restructured root, regardless of what's (or isn't) on disk there.
describe('isExtendModeRoot', () => {
  it('suppresses staging at the extend root — the exact bug scenario', () => {
    // A cloned monorepo has no root package.json, so the OLD greenfield check
    // misread it as empty. This guard does not even look at the filesystem:
    // spec.partial + outputDir === '/app' is enough to know Phase 1 already
    // cloned real content there.
    expect(isExtendModeRoot(true, '/app')).toBe(true);
  });

  it('never fires for a greenfield (non-partial) run', () => {
    expect(isExtendModeRoot(false, '/app')).toBe(false);
  });

  it('never fires for a freshly-restructured DUAL subfolder', () => {
    // decideOutputLayout only ever returns '/app' when NOT dual — a dual
    // build's outputDirFor returns '/app/website' or '/app/mobile-app', which
    // ARE genuinely fresh and must still get scaffolded.
    expect(isExtendModeRoot(true, '/app/website')).toBe(false);
    expect(isExtendModeRoot(true, '/app/mobile-app')).toBe(false);
  });
});
