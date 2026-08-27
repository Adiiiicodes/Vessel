// Unit tests for the configurable dehydrate sentinel. The default (package.json)
// must reproduce the original greenfield check; the broader list lets non-Node
// repos (Python/Go) persist.

import { describe, it, expect } from 'vitest';
import {
    buildDehydrateExcludes,
    buildDehydrateSentinelCheck,
    buildDehydrateSnapshotExcludes,
    buildMetroCachePreserveScript,
    buildNextCachePreserveScript,
    buildSnapshotSentinelTest,
    DEHYDRATE_APP_DIRS,
    MAX_PRESERVED_METRO_CACHE_MB,
    MAX_PRESERVED_NEXT_CACHE_MB,
    METRO_CACHE_APP_DIRS,
    NEXT_CACHE_APP_DIRS,
} from './volume.service.js';

describe('buildDehydrateSentinelCheck', () => {
    it('default [package.json] still guards the single-engine root', () => {
        const s = buildDehydrateSentinelCheck(['package.json']);
        expect(s).toContain('if [ ! -f /vol/.staging/package.json ]');
        expect(s).toContain('rm -rf /vol/.staging; exit 3; fi;');
    });

    // FIX-DD — the production failure: engine 'both', project afd404ab, inactivity
    // dehydrate exited 3 with "staging missing sentinel (package.json)". A dual
    // workspace has NOTHING at /app root, so the root-only check aborted every
    // dual dehydrate → container-failed → Rebuild served a stale volume.
    it('accepts every sibling app dir: root OR website/ OR backend/ OR mobile-app/', () => {
        const s = buildDehydrateSentinelCheck(['package.json']);
        expect(s).toContain(
            'if [ ! -f /vol/.staging/package.json ] && [ ! -f /vol/.staging/website/package.json ] && ' +
                '[ ! -f /vol/.staging/backend/package.json ] && ' +
                '[ ! -f /vol/.staging/mobile-app/package.json ]; then',
        );
        // ONE dir short of the sentinel is enough to persist: the abort fires only
        // when ALL of them are missing.
        expect(s.match(/\[ ! -f/g)).toHaveLength(4);
        // `backend` is the cloned monorepo's own backend workspace, hoisted to a
        // sibling by the restructure. Missing it here meant a split workspace could
        // fail the sentinel and abort its dehydrate outright.
        expect(DEHYDRATE_APP_DIRS).toEqual(['.', 'website', 'backend', 'mobile-app']);
    });

    it('broader manifest list aborts only when NONE of them exist, at any app dir', () => {
        const s = buildDehydrateSentinelCheck(['package.json', 'pyproject.toml', 'go.mod', 'requirements.txt']);
        for (const f of ['package.json', 'pyproject.toml', 'go.mod', 'requirements.txt']) {
            for (const d of ['', 'website/', 'backend/', 'mobile-app/']) {
                expect(s).toContain(`[ ! -f /vol/.staging/${d}${f} ]`);
            }
        }
        expect(s.match(/\[ ! -f/g)).toHaveLength(16);
        // Message stays short: files listed once, dirs listed once.
        expect(s).toContain(
            'staging missing sentinel (package.json|pyproject.toml|go.mod|requirements.txt ' +
                'under .|website|backend|mobile-app)',
        );
    });

    it('filters unsafe entries and falls back to package.json when nothing safe remains', () => {
        expect(buildDehydrateSentinelCheck(['bad name', '../x', 'a/b'])).toContain(
            'if [ ! -f /vol/.staging/package.json ]',
        );
        expect(buildDehydrateSentinelCheck([])).toContain('if [ ! -f /vol/.staging/package.json ]');
        // No unfiltered path ever reaches the shell.
        expect(buildDehydrateSentinelCheck(['bad name', '../x'])).not.toContain('..');
    });
});

// ---------------------------------------------------------------------------
// FIX-R — the dehydrate include list must carry Next's dev COMPILE CACHE.
// Evidence: resume = 89.2s of which devserver_ready = 83.4s (deps/hydrate/db all
// < 2s), i.e. a pure Next cold first-compile, because `.next` was excluded whole
// and `.next/cache/webpack` never survived a stop→resume.
// ---------------------------------------------------------------------------

describe('buildDehydrateExcludes', () => {
    const ex = buildDehydrateExcludes();

    it('KEEPS ./.next/cache — it is no longer swallowed by a blanket .next exclude', () => {
        expect(ex).not.toContain('--exclude="./.next"');
        expect(ex).not.toContain('--exclude="./.next/*"');
        expect(ex).not.toMatch(/--exclude="\.\/\.next\/cache"/);
        expect(ex).not.toMatch(/--exclude="\.\/\.next\/cache\/\*"/);
    });

    it('still excludes every .next BUILD OUTPUT dir (a stale one could be served)', () => {
        for (const d of ['./.next/server', './.next/static', './.next/types', './.next/trace']) {
            expect(ex).toContain(`--exclude="${d}"`);
        }
        // The optimized-image cache is regenerable and saves no compile time.
        expect(ex).toContain('--exclude="./.next/cache/images"');
    });

    it('keeps every regenerable exclusion (node_modules, Expo, build dirs)', () => {
        for (const d of [
            './node_modules',
            './.expo',
            './web-build',
            './dist',
            './.turbo',
            './.cache',
            './.figma',
        ]) {
            expect(ex).toContain(`--exclude="${d}"`);
            expect(ex).toContain(`--exclude="${d}/*"`);
        }
        expect(ex).toContain('--exclude="./.expo-web.log"');
    });

    // A repository's history is the one thing under /app that cannot be
    // regenerated, so a backup without it is not a backup. Both lists must agree:
    // the snapshot is the tar's SOURCE, so excluding .git there would drop it
    // regardless of what the tar excludes say.
    it('does NOT exclude .git — history is the one thing a backup must carry', () => {
        expect(ex).not.toContain('--exclude="./.git"');
        expect(ex).not.toContain('--exclude="./website/.git"');
        expect(buildDehydrateSnapshotExcludes('__snap__')).not.toContain('--exclude=./.git');
    });

    // FIX-DD — a tar --exclude pattern is matched against the WHOLE member name,
    // so './node_modules' never matched './website/node_modules'. A dual project
    // therefore shipped website/node_modules + website/.next into the volume.
    it('applies every exclusion under EVERY sibling app dir, not just the root', () => {
        for (const p of ['./website', './backend', './mobile-app']) {
            for (const d of ['node_modules', '.expo', 'web-build', 'dist', '.turbo', '.cache']) {
                expect(ex).toContain(`--exclude="${p}/${d}"`);
                expect(ex).toContain(`--exclude="${p}/${d}/*"`);
            }
            expect(ex).toContain(`--exclude="${p}/.expo-web.log"`);
        }
    });

    it('preserves <app>/.next/cache in EACH dir — build output only is dropped', () => {
        for (const p of ['.', './website', './backend', './mobile-app']) {
            for (const d of ['.next/server', '.next/static', '.next/types', '.next/trace', '.next/cache/images']) {
                expect(ex).toContain(`--exclude="${p}/${d}"`);
            }
            // FIX-R semantics per subdir: the compile cache itself is never excluded.
            expect(ex).not.toContain(`--exclude="${p}/.next"`);
            expect(ex).not.toContain(`--exclude="${p}/.next/cache"`);
        }
    });
});

describe('buildDehydrateSnapshotExcludes', () => {
    const ex = buildDehydrateSnapshotExcludes('__astra_dehydrate_snap__');

    it('keeps the single-engine root patterns (.next excluded WHOLE, cache re-added after)', () => {
        for (const d of ['node_modules', '.next', '.expo', '.expo-web.log', 'web-build', 'dist',
            '.turbo', '.cache', '.figma', '.source']) {
            expect(ex).toContain(`--exclude=./${d}`);
        }
    });

    // Without this the snapshot `cp` duplicated hundreds of MB of website/node_modules
    // onto the container overlay, and left a website/.next for the FIX-R cache copy
    // to nest inside itself.
    it('excludes the same trees under website/, backend/ and mobile-app/', () => {
        for (const p of ['./website', './backend', './mobile-app']) {
            for (const d of ['node_modules', '.next', '.expo', 'web-build', 'dist']) {
                expect(ex).toContain(`--exclude=${p}/${d}`);
            }
        }
    });

    it('excludes its own output dir once, at the root where it lives', () => {
        expect(ex).toContain('--exclude=./__astra_dehydrate_snap__');
        expect(ex).not.toContain('--exclude=./website/__astra_dehydrate_snap__');
    });
});

describe('buildSnapshotSentinelTest', () => {
    const snap = '/app/__astra_dehydrate_snap__';

    // A dual snapshot used to test false → fell back to tarring the LIVE /app,
    // i.e. every dual dehydrate raced its running dev servers (dehydrate_pipe_error)
    // instead of reading the static tree.
    it('accepts the manifest at the root or at ANY sibling app dir', () => {
        expect(buildSnapshotSentinelTest(snap)).toBe(
            `test -f ${snap}/package.json || test -f ${snap}/website/package.json || ` +
                `test -f ${snap}/backend/package.json || test -f ${snap}/mobile-app/package.json`,
        );
    });

    it('falls back to package.json for an unsafe sentinel name', () => {
        expect(buildSnapshotSentinelTest(snap, 'a/../b')).toContain(`test -f ${snap}/package.json`);
        expect(buildSnapshotSentinelTest(snap, 'a/../b')).not.toContain('..');
    });
});

describe('buildNextCachePreserveScript', () => {
    const snap = '/app/__astra_dehydrate_snap__';
    const s = buildNextCachePreserveScript(snap);

    it('copies .next/cache into the snapshot at the SAME relative path (hydrate needs no change)', () => {
        expect(s).toContain('c="/app/$d/.next/cache"');
        expect(s).toContain(`mkdir -p "${snap}/$d/.next"`);
        expect(s).toContain(`cp -a "$c" "${snap}/$d/.next/"`);
    });

    it('covers the single-engine root AND the web half of a dual layout', () => {
        expect(s).toContain('for d in . website; do');
        expect(NEXT_CACHE_APP_DIRS).toEqual(['.', 'website']);
    });

    it('caps the copy and skips (never fails) an over-budget or unmeasurable cache', () => {
        expect(s).toContain(`-gt ${MAX_PRESERVED_NEXT_CACHE_MB}`);
        expect(s).toContain('NEXTCACHE_SKIP');
        expect(s).toContain('NEXTCACHE_KEPT');
        // A missing/odd `du` output must `continue`, not abort the dehydrate.
        expect(s).toContain("case \"$sz\" in ''|*[!0-9]*)");
        expect(s.trimEnd().endsWith('true')).toBe(true);
    });

    it('drops the regenerable optimized-image cache from the copy', () => {
        expect(s).toContain(`rm -rf "${snap}/$d/.next/cache/images"`);
    });

    it('honours an explicit cap override', () => {
        expect(buildNextCachePreserveScript(snap, 50)).toContain('-gt 50');
    });
});

// ---------------------------------------------------------------------------
// FIX-1b — the mobile-lane analog of FIX-R. Metro's transform cache is
// redirected (via TMPDIR on the expo launch, see pipeline.service.ts) into
// `<mobile-app>/.metro-cache`, which — like `.next/cache` — must be EXCLUDED
// from the default dehydrate/snapshot tar and re-added here, capped, or a
// resumed mobile lane cold-rebundles every module on every resume.
// ---------------------------------------------------------------------------

describe('.metro-cache is excluded like .next, everywhere .next is', () => {
    it('is excluded (whole) from the dehydrate untar list, per app dir', () => {
        const ex = buildDehydrateExcludes();
        for (const p of ['.', './website', './backend', './mobile-app']) {
            expect(ex).toContain(`--exclude="${p}/.metro-cache"`);
            expect(ex).toContain(`--exclude="${p}/.metro-cache/*"`);
        }
    });

    it('is excluded (whole) from the static snapshot copy', () => {
        const ex = buildDehydrateSnapshotExcludes('__astra_dehydrate_snap__');
        for (const p of ['.', './website', './backend', './mobile-app']) {
            expect(ex).toContain(`--exclude=${p}/.metro-cache`);
        }
    });
});

describe('buildMetroCachePreserveScript', () => {
    const snap = '/app/__astra_dehydrate_snap__';
    const s = buildMetroCachePreserveScript(snap);

    it('copies .metro-cache into the snapshot at the SAME relative path', () => {
        expect(s).toContain('c="/app/$d/.metro-cache"');
        expect(s).toContain(`mkdir -p "${snap}/$d"`);
        expect(s).toContain(`cp -a "$c" "${snap}/$d/"`);
    });

    it('only the mobile-app dir can have a Metro cache — Next apps never do', () => {
        expect(s).toContain('for d in mobile-app; do');
        expect(METRO_CACHE_APP_DIRS).toEqual(['mobile-app']);
    });

    it('caps the copy and skips (never fails) an over-budget or unmeasurable cache', () => {
        expect(s).toContain(`-gt ${MAX_PRESERVED_METRO_CACHE_MB}`);
        expect(s).toContain('METROCACHE_SKIP');
        expect(s).toContain('METROCACHE_KEPT');
        expect(s).toContain("case \"$sz\" in ''|*[!0-9]*)");
        expect(s.trimEnd().endsWith('true')).toBe(true);
    });

    it('honours an explicit cap override', () => {
        expect(buildMetroCachePreserveScript(snap, 50)).toContain('-gt 50');
    });
});
