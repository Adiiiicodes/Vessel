// The sibling workspace layout. A cloned MERN monorepo used to be moved WHOLE
// into /app/website, so the user's backend ended up nested inside a directory
// called "website" — invisible to every consumer that reasons about named app
// dirs, and delivered back to them under paths they never wrote. These pin the
// plan (monorepo vs plain), the scripts that execute it, and the reverse mapping
// that puts the user's own paths back on the PR.

import { describe, it, expect } from 'vitest';
import {
    APP_LAYOUT_DIRS,
    LAYOUT_MARKER_PATH,
    appPathToRepoPath,
    buildExtraRootsScanScript,
    buildLayoutMarkerWriteScript,
    buildLayoutReindexScript,
    buildPlanScript,
    buildRestructureScript,
    classifyRestructureOutcome,
    extraChangeSetRoots,
    gitPathToAppPath,
    isNestedWorkspacePath,
    layoutAppPrefix,
    parseLayoutMarker,
    planRestructure,
} from './workspace-layout.js';
import type { Workspace } from '../generation/types/partial-gen.types.js';

const ws = (path: string, kind: Workspace['kind']): Workspace => ({ path, kind, framework: null });

describe('APP_LAYOUT_DIRS', () => {
    it('names all three siblings — website, backend, mobile-app', () => {
        expect([...APP_LAYOUT_DIRS]).toEqual(['website', 'backend', 'mobile-app']);
    });
});

describe('planRestructure', () => {
    it('a plain / frontend-only repo keeps the whole-repo move (unchanged behaviour)', () => {
        for (const w of [undefined, [ws('.', 'frontend')], [ws('.', 'fullstack')]]) {
            const plan = planRestructure('website', w);
            expect(plan.kind).toBe('whole');
            // The gitdir travels with the tree, so git's worktree stays coherent.
            expect(plan.marker.gitRoot).toBe('/app/website');
            expect(plan.marker.moves).toEqual([{ repo: '.', app: 'website' }]);
        }
    });

    it('the MERN monorepo splits into /app/website + /app/backend siblings', () => {
        const plan = planRestructure('website', [ws('frontend', 'frontend'), ws('backend', 'backend')]);
        expect(plan).toMatchObject({ kind: 'split', frontendFrom: 'frontend', backendFrom: 'backend' });
        // `.git` stays at /app: whichever half it followed, the other would fall
        // outside its worktree and read as a wholesale deletion.
        expect(plan.marker.gitRoot).toBe('/app');
        expect(plan.marker.moves).toEqual([
            { repo: 'frontend', app: 'website' },
            { repo: 'backend', app: 'backend' },
        ]);
    });

    it('a root app beside a nested backend sweeps the root into website/', () => {
        // Next.js at `/` with an Express `server/` — no frontend workspace entry,
        // so "the frontend" is whatever is left at the root.
        const plan = planRestructure('website', [ws('.', 'frontend'), ws('server', 'backend')]);
        expect(plan).toMatchObject({ kind: 'split', frontendFrom: '.', backendFrom: 'server' });
        expect(plan.marker.moves).toEqual([
            { repo: '.', app: 'website' },
            { repo: 'server', app: 'backend' },
        ]);
    });

    it('never splits the MOBILE half — a cloned Expo repo has no backend to hoist', () => {
        const plan = planRestructure('mobile-app', [ws('apps/mobile', 'mobile'), ws('apps/api', 'backend')]);
        expect(plan.kind).toBe('whole');
        expect(plan.marker.gitRoot).toBe('/app/mobile-app');
    });

    it('a backend AT the repo root is not a workspace to hoist', () => {
        expect(planRestructure('website', [ws('.', 'backend')]).kind).toBe('whole');
    });

    it('refuses to move a path it cannot safely interpolate into a shell script', () => {
        for (const bad of ['../escape', 'a b', "it's", '/abs/path', '']) {
            expect(isNestedWorkspacePath(bad)).toBe(false);
            expect(planRestructure('website', [ws('frontend', 'frontend'), ws(bad, 'backend')]).kind)
                .toBe('whole');
        }
        expect(isNestedWorkspacePath('apps/api')).toBe(true);
        expect(isNestedWorkspacePath('.')).toBe(false);
    });
});

describe('buildPlanScript', () => {
    it('WHOLE: one script does the mkdir and the moves, skipping every sibling dir', () => {
        const s = buildRestructureScript('website');
        expect(s).toContain('mkdir -p /app/website');
        for (const d of APP_LAYOUT_DIRS) expect(s).toContain(`! -name ${d}`);
        expect(s).toContain('-exec mv -t /app/website {} +');
        // The mover's identity must own the destination, so nothing is split out
        // into a separate privileged step.
        expect(s.indexOf('mkdir -p /app/website')).toBeLessThan(s.indexOf('-exec mv'));
        expect(s).not.toContain('sh -c');
        // `.git` is NOT kept back: it travels with the tree it belongs to.
        expect(s).not.toContain('! -name .git');
    });

    // NOTE the backend workspace is `server`, not `backend`: a workspace literally
    // named `backend` is ALREADY at /app/backend and must emit no move at all (see
    // "workspace already at its destination" below). This case is the genuine
    // two-rename shape.
    it('SPLIT (nested frontend): two plain renames, and the destinations must not pre-exist', () => {
        const plan = planRestructure('website', [ws('frontend', 'frontend'), ws('server', 'backend')]);
        const s = buildPlanScript(plan);
        expect(s).toContain('mv /app/frontend /app/website && mv /app/server /app/backend');
        // A pre-existing destination would nest the source inside it — the very bug
        // this layout removes — so the move verifies both landed as directories.
        expect(s).toContain('[ -d /app/website ] && [ -d /app/backend ]');
        expect(s).not.toContain('mkdir -p /app/website');
        // Leftover here means "a source that did not move"; the repo root stays
        // populated on purpose (README, root manifests, .git).
        expect(s).toContain('__RESTRUCTURE_LEFT=$(ls -d /app/frontend /app/server');
    });

    it('SPLIT (root frontend): hoists the backend FIRST, then sweeps the root, keeping .git', () => {
        const plan = planRestructure('website', [ws('.', 'frontend'), ws('server', 'backend')]);
        const s = buildPlanScript(plan);
        expect(s.indexOf('mv /app/server /app/backend')).toBeLessThan(s.indexOf('-exec mv -t /app/website'));
        // `.git` and the marker stay at the root — the sweep must not carry them off.
        expect(s).toContain('! -name .git');
        expect(s).toContain('! -name .vessel-layout.json');
        for (const d of APP_LAYOUT_DIRS) expect(s).toContain(`! -name ${d}`);
    });

    it('every plan emits the two verification markers ("no news" is never success)', () => {
        for (const plan of [
            planRestructure('website', undefined),
            planRestructure('website', [ws('frontend', 'frontend'), ws('backend', 'backend')]),
            planRestructure('website', [ws('.', 'frontend'), ws('server', 'backend')]),
        ]) {
            const s = buildPlanScript(plan);
            expect(s).toContain('echo "__RESTRUCTURE_EXIT=$?"');
            expect(s).toContain('__RESTRUCTURE_LEFT=');
        }
        expect(classifyRestructureOutcome('__RESTRUCTURE_EXIT=0\n__RESTRUCTURE_LEFT=\n').ok).toBe(true);
        expect(classifyRestructureOutcome('__RESTRUCTURE_EXIT=0\n__RESTRUCTURE_LEFT=/app/frontend \n'))
            .toMatchObject({ ok: false, leftover: ['/app/frontend'] });
    });
});

describe('the persisted marker', () => {
    it('round-trips through the write script (single-quoting is airtight)', () => {
        const plan = planRestructure('website', [ws('frontend', 'frontend'), ws('backend', 'backend')]);
        const s = buildLayoutMarkerWriteScript(plan.marker);
        expect(s).toContain(`> ${LAYOUT_MARKER_PATH}`);
        expect(s).not.toContain("''");
        const json = /printf '%s' '(.*)' >/.exec(s)?.[1] ?? '';
        expect(parseLayoutMarker(json)).toEqual(plan.marker);
    });

    it('anything unrecognized parses to null ⇒ the pre-existing single-dir behaviour', () => {
        for (const bad of ['', '   ', 'not json', '{}', '{"version":2,"gitRoot":"/app","moves":[]}']) {
            expect(parseLayoutMarker(bad)).toBeNull();
        }
        expect(parseLayoutMarker(null)).toBeNull();
    });

    it('re-syncs the index only where a gitdir actually is', () => {
        const s = buildLayoutReindexScript('/app');
        expect(s).toContain('if [ -d /app/.git ]');
        expect(s).toContain('git -C /app add -A');
        // Mixed-ownership workspaces reject an unguarded git read outright.
        expect(s).toContain('GIT_CONFIG_GLOBAL=');
    });
});

describe('reverse mapping (what delivery puts on the PR)', () => {
    const whole = parseLayoutMarker(
        JSON.stringify({ version: 1, gitRoot: '/app/website', moves: [{ repo: '.', app: 'website' }] }),
    );
    const split = parseLayoutMarker(
        JSON.stringify({
            version: 1,
            gitRoot: '/app',
            moves: [
                { repo: 'frontend', app: 'website' },
                { repo: 'server', app: 'backend' },
            ],
        }),
    );

    it('no marker ⇒ identity, in both directions', () => {
        expect(gitPathToAppPath(null, 'src/a.ts')).toBe('src/a.ts');
        expect(appPathToRepoPath(null, 'src/a.ts')).toBe('src/a.ts');
        expect(layoutAppPrefix(null)).toBe('');
        expect(extraChangeSetRoots(null)).toEqual([]);
    });

    it('WHOLE: git paths gain the /app prefix, PR paths lose it', () => {
        expect(layoutAppPrefix(whole)).toBe('website');
        expect(gitPathToAppPath(whole, 'src/a.ts')).toBe('website/src/a.ts');
        expect(appPathToRepoPath(whole, 'website/src/a.ts')).toBe('src/a.ts');
        // The engine's new app dir is unmapped — it is genuinely new to the repo.
        expect(appPathToRepoPath(whole, 'mobile-app/App.tsx')).toBe('mobile-app/App.tsx');
    });

    it('SPLIT: longest destination prefix wins, unmapped root files pass through', () => {
        expect(layoutAppPrefix(split)).toBe('');
        expect(gitPathToAppPath(split, 'website/a.ts')).toBe('website/a.ts');
        expect(appPathToRepoPath(split, 'website/src/a.ts')).toBe('frontend/src/a.ts');
        expect(appPathToRepoPath(split, 'backend/src/api.ts')).toBe('server/src/api.ts');
        expect(appPathToRepoPath(split, 'README.md')).toBe('README.md');
        expect(appPathToRepoPath(split, 'mobile-app/App.tsx')).toBe('mobile-app/App.tsx');
    });

    it('a `.`-rooted move does not swallow its siblings', () => {
        // Both a '.'→website and a 'server'→backend move are recorded; a backend
        // path must not be resolved through the root move.
        const rootSplit = parseLayoutMarker(
            JSON.stringify({
                version: 1,
                gitRoot: '/app',
                moves: [
                    { repo: '.', app: 'website' },
                    { repo: 'server', app: 'backend' },
                ],
            }),
        );
        expect(appPathToRepoPath(rootSplit, 'website/app/page.tsx')).toBe('app/page.tsx');
        expect(appPathToRepoPath(rootSplit, 'backend/index.js')).toBe('server/index.js');
    });
});

describe('extraChangeSetRoots', () => {
    it('lists the app dirs the WHOLE layout puts outside the git worktree', () => {
        const whole = parseLayoutMarker(
            JSON.stringify({ version: 1, gitRoot: '/app/website', moves: [{ repo: '.', app: 'website' }] }),
        );
        expect(extraChangeSetRoots(whole)).toEqual(['backend', 'mobile-app']);
    });

    it('a SPLIT keeps everything inside one worktree, so there is nothing extra', () => {
        const split = parseLayoutMarker(
            JSON.stringify({ version: 1, gitRoot: '/app', moves: [{ repo: 'frontend', app: 'website' }] }),
        );
        expect(extraChangeSetRoots(split)).toEqual([]);
    });

    it('the scan prunes regenerable trees and emits /app-relative paths', () => {
        const s = buildExtraRootsScanScript(['mobile-app'], 2000);
        expect(s).toContain('find /app/mobile-app -mindepth 1');
        for (const d of ['node_modules', '.git', '.expo', '.next']) expect(s).toContain(`-name ${d}`);
        expect(s).toContain("sed 's|^/app/||'");
        expect(s).toContain('head -n 2000');
    });

    // This scan bypasses git, so .gitignore does not protect it. `.metro-cache`
    // (Metro's transform cache, created because the launcher points TMPDIR there)
    // was missing from the prune list, so a dual mobile delivery swept 27 opaque
    // cache blobs into the change-set; the pre-push secret scan then flagged them
    // and blocked the push outright.
    it('prunes .metro-cache — it is created by the launcher, not by the user', () => {
        expect(buildExtraRootsScanScript(['mobile-app'], 2000)).toContain('-name .metro-cache');
    });

    // Same bypass, worse content: the agent's session store holds the whole
    // conversation. `.opencode` alone stopped covering it at the harness swap.
    it('prunes the agent store under both its old and its current names', () => {
        const s = buildExtraRootsScanScript(['mobile-app'], 2000);
        for (const d of ['.opencode', '.astra-engine', '.astra']) expect(s).toContain(`-name ${d} `);
    });
});

// IDENTITY MOVES (prod 07:48 IST, project 1fae63dd). The clone root IS /app, so a
// monorepo whose backend workspace is literally `backend/` is ALREADY at its
// destination. The mover emitted `mv /app/backend /app/backend/backend` anyway →
// "cannot move to a subdirectory of itself" → the && chain died → fail-loud
// aborted the whole run. The plan and the marker were never wrong; only the
// script was, so the mapping must survive the fix untouched.
describe('split restructure — workspace already at its destination', () => {
    const planFor = (frontend: string, backend: string): ReturnType<typeof planRestructure> =>
        planRestructure('website', [ws(frontend, 'frontend'), ws(backend, 'backend')]);

    it('emits NO self-move for a backend/ workspace that is already /app/backend', () => {
        const plan = planFor('web', 'backend');
        expect(plan.kind).toBe('split');
        const script = buildPlanScript(plan);
        expect(script).not.toContain('mv /app/backend /app/backend');
        // The frontend half is NOT an identity move, so it still gets its rename.
        expect(script).toContain('mv /app/web /app/website');
    });

    it('still records the identity move in the marker so delivery reverse-maps it', () => {
        const plan = planFor('web', 'backend');
        expect(plan.marker).toEqual({
            version: 1,
            gitRoot: '/app',
            moves: [
                { repo: 'web', app: 'website' },
                { repo: 'backend', app: 'backend' },
            ],
        });
        expect(appPathToRepoPath(plan.marker, 'backend/src/index.ts')).toBe('backend/src/index.ts');
        expect(appPathToRepoPath(plan.marker, 'website/page.tsx')).toBe('web/page.tsx');
    });

    it('emits no self-move when the FRONTEND workspace is already /app/website', () => {
        const script = buildPlanScript(planFor('website', 'api'));
        expect(script).not.toContain('mv /app/website /app/website');
        expect(script).toContain('mv /app/api /app/backend');
    });

    it('drops BOTH moves when both halves are already in place, and probes nothing', () => {
        const script = buildPlanScript(planFor('website', 'backend'));
        expect(script).not.toContain('mv ');
        // Nothing had to move ⇒ nothing can be "left behind" ⇒ empty leftover marker,
        // which is what classifyRestructureOutcome needs to call this a success.
        expect(script).toContain('__RESTRUCTURE_LEFT=');
        expect(classifyRestructureOutcome('__RESTRUCTURE_EXIT=0\n__RESTRUCTURE_LEFT=').ok).toBe(true);
        // The post-state assertions still run — the dirs must genuinely exist.
        expect(script).toContain('[ -d /app/website ]');
        expect(script).toContain('[ -d /app/backend ]');
    });

    it('root-frontend split skips the self-move but still sweeps the root into website/', () => {
        const plan = planRestructure('website', [ws('backend', 'backend')]);
        expect(plan.kind).toBe('split');
        const script = buildPlanScript(plan);
        expect(script).not.toContain('mv /app/backend /app/backend');
        expect(script).toContain('mkdir -p /app/website');
        expect(script).toContain('-exec mv -t /app/website');
    });

    it('a NESTED backend workspace is unaffected — it still moves', () => {
        const script = buildPlanScript(planFor('apps/web', 'packages/api'));
        expect(script).toContain('mv /app/packages/api /app/backend');
        expect(script).toContain('mv /app/apps/web /app/website');
    });
});
