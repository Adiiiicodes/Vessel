// Design-sampler tests over an in-memory RepoFileSystem — verifies priority
// ordering, byte/file budgets, node_modules exclusion, and degraded safety.

import { describe, it, expect } from 'vitest';
import type { RepoFileSystem } from './types.js';
import {
    sampleDesignFiles,
    sampleSourceDataFiles,
    GENERATED_FIXTURE_MAX_BYTES,
    GENERATED_FIXTURE_SIZE_THRESHOLD,
} from './design-sampler.js';

function memFs(files: Record<string, string>): RepoFileSystem {
    return {
        listFiles: () => Promise.resolve(Object.keys(files)),
        readFile: (p: string) =>
            Promise.resolve(Object.prototype.hasOwnProperty.call(files, p) ? files[p] ?? null : null),
    };
}

describe('sampleDesignFiles', () => {
    it('prioritizes manifests + design tokens + entry over generic screens', async () => {
        const fs = memFs({
            'package.json': '{"name":"acme"}',
            'README.md': '# Acme',
            'tailwind.config.ts': 'export default { theme: {} }',
            'app/globals.css': ':root { --bg: #fff; }',
            'app/layout.tsx': 'export default function L(){}',
            'app/page.tsx': 'export default function P(){}',
            'app/settings/page.tsx': 'export default function S(){}',
            'components/Button.tsx': 'export const Button = () => null',
            'src/util/math.ts': 'export const add = (a,b)=>a+b', // no signal → excluded
        });
        const out = await sampleDesignFiles(fs);
        const paths = out.map((f) => f.path);

        expect(paths).toContain('package.json');
        expect(paths).toContain('tailwind.config.ts');
        expect(paths).toContain('app/globals.css');
        expect(paths).not.toContain('src/util/math.ts');
        // package.json (rank 0) comes before a generic screen (rank 4).
        expect(paths.indexOf('package.json')).toBeLessThan(paths.indexOf('app/settings/page.tsx'));
    });

    it('samples Expo mobile design signal (app.json, App.tsx, screens)', async () => {
        const fs = memFs({
            'package.json': '{"name":"m"}',
            'app.json': '{"expo":{"name":"M"}}',
            'App.tsx': 'export default function App(){}',
            'src/screens/HomeScreen.tsx': 'export function HomeScreen(){}',
            'src/theme/colors.ts': 'export const colors = { primary: "#123456" }',
        });
        const paths = (await sampleDesignFiles(fs)).map((f) => f.path);
        expect(paths).toContain('app.json');
        expect(paths).toContain('App.tsx');
        expect(paths).toContain('src/theme/colors.ts');
        expect(paths).toContain('src/screens/HomeScreen.tsx');
    });

    // Regression (app→web conversion scored 48/42): a plain-JS React Native repo
    // has screens, navigators, stores and seed data in `.js`, not `.jsx`. The
    // sampler used to match `\.[jt]sx$` only, so it sent the LLM nothing but
    // package.json / README / app.json / constants — the drawer-only Favorites
    // screen and the 10 per-category hex values were literally never seen.
    it('samples a plain-JS React Native repo: navigator, drawer screens, store, seed data', async () => {
        const fs = memFs({
            'package.json': '{"name":"meals"}',
            'App.js': 'export default function App(){ return <MealsNavigator/> }',
            'navigation/MealsNavigator.js':
                "createDrawerNavigator({ Favorites: FavoritesScreen, MealsFavs: FavNavigator })",
            'screens/CategoriesScreen.js': 'export default function CategoriesScreen(){}',
            'screens/FavoritesScreen.js': 'export default function FavoritesScreen(){}',
            'screens/MealDetailScreen.js': 'export default function MealDetailScreen(){}',
            'store/reducers/meals.js': 'case TOGGLE_FAVORITE: return { favoriteMeals: [] }',
            'store/actions/meals.js': 'export const toggleFavorite = id => ({ type: TOGGLE_FAVORITE, mealId: id })',
            'data/dummy-data.js': "new Category('c1','Italian','#f5428d')",
            'models/category.js': 'class Category { constructor(id,title,color){} }',
            'constants/Colors.js': "export default { primaryColor: '#f7287b' }",
        });
        const paths = (await sampleDesignFiles(fs)).map((f) => f.path);

        // The route table — the only place a drawer-only screen is declared.
        expect(paths).toContain('navigation/MealsNavigator.js');
        // Every screen, including the one that is not in the main navigator.
        expect(paths).toContain('screens/FavoritesScreen.js');
        expect(paths).toContain('screens/CategoriesScreen.js');
        expect(paths).toContain('screens/MealDetailScreen.js');
        // The favorites feature lives in the store, not on a screen.
        expect(paths).toContain('store/reducers/meals.js');
        // Per-item design tokens (10 category hexes) live in the seed data.
        expect(paths).toContain('data/dummy-data.js');
        expect(paths).toContain('constants/Colors.js');
        expect(paths).toContain('App.js');
    });

    it('ranks the navigator and seed data above ordinary screens so the budget never drops them', async () => {
        const files: Record<string, string> = {
            'package.json': '{}',
            'navigation/AppNavigator.js': 'createDrawerNavigator({})',
            'data/dummy-data.js': "['#f5428d']",
            'store/favoritesSlice.ts': 'createSlice({ name: "favorites" })',
        };
        for (let i = 0; i < 30; i++) files[`screens/Screen${i}.js`] = `s${i}`;

        const paths = (await sampleDesignFiles(memFs(files), { maxFiles: 4 })).map((f) => f.path);
        expect(paths).toContain('navigation/AppNavigator.js');
        expect(paths).toContain('data/dummy-data.js');
        // Stores (rank 3) still beat generic screens (rank 4).
        const anyScreen = paths.findIndex((p) => /^screens\//.test(p));
        expect(anyScreen === -1 || paths.indexOf('navigation/AppNavigator.js') < anyScreen).toBe(true);
    });

    it('does not let the widened extension match pull in tooling, tests or build output', async () => {
        const fs = memFs({
            'package.json': '{}',
            'babel.config.js': 'module.exports = {}',
            'metro.config.js': 'module.exports = {}',
            'jest.config.ts': 'export default {}',
            'screens/HomeScreen.test.js': 'it("works", () => {})',
            'store/types.d.ts': 'declare module "x"',
            '__tests__/App.js': 'it("renders", () => {})',
            '.next/server/page.js': 'compiled',
            'screens/HomeScreen.js': 'export default function HomeScreen(){}',
        });
        const paths = (await sampleDesignFiles(fs)).map((f) => f.path);
        expect(paths).toContain('screens/HomeScreen.js');
        expect(paths).not.toContain('babel.config.js');
        expect(paths).not.toContain('metro.config.js');
        expect(paths).not.toContain('jest.config.ts');
        expect(paths).not.toContain('screens/HomeScreen.test.js');
        expect(paths).not.toContain('store/types.d.ts');
        expect(paths).not.toContain('__tests__/App.js');
        expect(paths).not.toContain('.next/server/page.js');
    });

    it('excludes node_modules and .git paths', async () => {
        const fs = memFs({
            'package.json': '{}',
            'node_modules/react/package.json': '{}',
            '.git/config': '[core]',
        });
        const paths = (await sampleDesignFiles(fs)).map((f) => f.path);
        expect(paths).toEqual(['package.json']);
    });

    it('enforces the per-file byte cap and total budget', async () => {
        const big = 'x'.repeat(50_000);
        const fs = memFs({
            'package.json': big,
            'app/page.tsx': big,
            'app/a/page.tsx': big,
        });
        const out = await sampleDesignFiles(fs, { maxTotalBytes: 20_000, maxFileBytes: 8_000, maxFiles: 10 });
        for (const f of out) expect(f.content.length).toBeLessThanOrEqual(8_000);
        const total = out.reduce((n, f) => n + f.content.length, 0);
        expect(total).toBeLessThanOrEqual(20_000);
    });

    it('respects the maxFiles cap', async () => {
        const files: Record<string, string> = {};
        for (let i = 0; i < 30; i++) files[`app/p${i}/page.tsx`] = `c${i}`;
        const out = await sampleDesignFiles(fs2(files), { maxFiles: 5 });
        expect(out.length).toBe(5);
    });

    it('is degraded-safe when listing throws', async () => {
        const brokenFs: RepoFileSystem = {
            listFiles: () => Promise.reject(new Error('boom')),
            readFile: () => Promise.resolve(null),
        };
        expect(await sampleDesignFiles(brokenFs)).toEqual([]);
    });
});

// Train #19 — a real conversion (ChainReactApp2023-shaped: navigators + 73
// screen files + one 177 KB API-response fixture) sampled ZERO rank-4 screen
// files: the 80 KiB budget was fully spent on rank ≤3 data/theme/store files
// before a single screen was ever reached, so the summarizer had to describe
// every screen from its file NAME alone. The sampler now reserves a share of
// BOTH budgets for rank ≥ 4 files, and caps an oversized generated-fixture
// match at a much smaller per-file ceiling.
describe('sampleDesignFiles — screen-tier budget reservation (Train #19)', () => {
    it('reserves file-count headroom for screens against many small rank-2/3 files', async () => {
        const files: Record<string, string> = {
            'package.json': '{"name":"conf"}',
            'navigation/AppNavigator.js': 'createStackNavigator({})',
        };
        // 40 small rank-2/3 files (data/constants/theme) — more than default
        // maxFiles (36) on their own, exactly the shape that starved screens.
        for (let i = 0; i < 40; i++) files[`data/set${i}.js`] = `export const SET_${i} = []`;
        // 73 screens, ChainReactApp2023-shaped.
        for (let i = 0; i < 73; i++) files[`screens/Screen${i}.js`] = `export default function Screen${i}(){}`;

        const out = await sampleDesignFiles(fs2(files));
        const paths = out.map((f) => f.path);

        expect(paths).toContain('navigation/AppNavigator.js');
        // The whole point: at least one screen survives the budget/file-count
        // fight against 40 rank-2/3 filler files, instead of zero.
        expect(paths.some((p) => p.startsWith('screens/'))).toBe(true);
        expect(out.length).toBeLessThanOrEqual(36);
    });

    it('reserves byte-budget headroom for screens against a few large rank-2/3 files', async () => {
        const files: Record<string, string> = {
            'package.json': '{}',
            'navigation/AppNavigator.js': 'createStackNavigator({})',
        };
        // 5 data files at 15 KiB each (75 KiB — most of the default 80 KiB
        // total) but each individually under the generated-fixture threshold.
        for (let i = 0; i < 5; i++) files[`data/set${i}.js`] = `export const SET_${i} = "${'x'.repeat(15 * 1024)}"`;
        for (let i = 0; i < 10; i++) files[`screens/Screen${i}.js`] = `x`.repeat(2 * 1024);

        const out = await sampleDesignFiles(fs2(files));
        const paths = out.map((f) => f.path);

        expect(paths.some((p) => p.startsWith('screens/'))).toBe(true);
        const dataBytesUsed = out
            .filter((f) => f.path.startsWith('data/'))
            .reduce((n, f) => n + f.content.length, 0);
        // Rank 2/3 files never spend past their 60% share of the 80 KiB budget.
        expect(dataBytesUsed).toBeLessThanOrEqual(Math.ceil(80 * 1024 * 0.6));
    });

    it('caps an oversized DATA_FILE_RE match (a generated fixture) at a much smaller ceiling', async () => {
        const bigFixture = 'x'.repeat(GENERATED_FIXTURE_SIZE_THRESHOLD + 1024);
        const out = await sampleDesignFiles(fs2({ 'data/apiFixture.json': bigFixture }));
        expect(out[0]?.content.length).toBe(GENERATED_FIXTURE_MAX_BYTES);
    });

    it('does not shrink a data file at or under the generated-fixture threshold', async () => {
        const smallFixture = 'x'.repeat(GENERATED_FIXTURE_SIZE_THRESHOLD - 1024);
        // Widen the ordinary per-file cap past the fixture's size so the ONLY
        // thing that could shrink it is the (here, un-triggered) fixture rule.
        const out = await sampleDesignFiles(fs2({ 'data/apiFixture.json': smallFixture }), {
            maxFileBytes: GENERATED_FIXTURE_SIZE_THRESHOLD,
            maxTotalBytes: GENERATED_FIXTURE_SIZE_THRESHOLD * 2,
        });
        expect(out[0]?.content.length).toBe(smallFixture.length);
    });

    it('never lets a caller-supplied smaller maxFileBytes be exceeded by the fixture cap', async () => {
        const bigFixture = 'x'.repeat(GENERATED_FIXTURE_SIZE_THRESHOLD + 1024);
        const out = await sampleDesignFiles(fs2({ 'data/apiFixture.json': bigFixture }), { maxFileBytes: 512 });
        expect(out[0]?.content.length).toBe(512);
    });
});

// Train #24 — a real conversion (ChainReactApp2023, an Ignite/Expo boilerplate
// where `app/` is the WHOLE source root, not just a routes folder: screens,
// components, i18n, navigators, services, theme and utils all live under it).
// `SCREEN_DIR_RE` matches any `app/` path segment, so EVERY file under `app/`
// tied with real screens at rank 4 — and, sorted alphabetically, `app/components/*`
// (which sorts before `app/i18n` and `app/screens`) spent the whole screen-tier
// budget on component files. Two concrete failures followed: (1) the literal
// wording of a persistent banner lived in `app/i18n/en.ts`
// (`appClosedLinkText: "ChainReactConf.com"`), which never got sampled, so the
// summarizer — grounded only in the component file's translation KEYS — invented
// a plausible-looking but WRONG paraphrase and domain; (2) real screens under
// `app/screens/*` were crowded out by dozens of `app/components/*` files that are
// not screens at all.
describe('sampleDesignFiles — components/i18n no longer outrank real screens (Train #24)', () => {
    it('samples the i18n/locale file that carries a component-referenced string literally', async () => {
        const files: Record<string, string> = {
            'package.json': '{"name":"conf"}',
            'navigation/AppNavigator.js': 'createStackNavigator({})',
            'components/ClosedBanner.tsx':
                'translate("common.appClosedPart1"); translate("common.appClosedLinkText")',
            'i18n/en.ts':
                'appClosedPart1: "Hey, this app is not being used in 2024; go to ", ' +
                'appClosedLinkText: "ChainReactConf.com"',
        };
        for (let i = 0; i < 40; i++) files[`components/Widget${i}.tsx`] = `export const W${i} = () => null`;

        const paths = (await sampleDesignFiles(fs2(files))).map((f) => f.path);
        expect(paths).toContain('i18n/en.ts');
    });

    it('does not let app/components/* (Ignite/Expo boilerplate) tie with real app/screens/*', async () => {
        const files: Record<string, string> = {
            'package.json': '{"name":"conf"}',
            'app/navigators/AppNavigator.tsx': 'createStackNavigator({})',
        };
        // Alphabetically-first component pile, shaped like the real repo (more
        // components than screens) — this used to exhaust the rank-4 budget
        // before a single real screen was reached.
        for (let i = 0; i < 40; i++) files[`app/components/Widget${i}.tsx`] = `export const W${i} = () => null`;
        for (let i = 0; i < 10; i++) files[`app/screens/Screen${i}/Screen${i}.tsx`] = `export default function S${i}(){}`;
        files['app/i18n/en.ts'] = 'export default { hello: "hi" }';

        const out = await sampleDesignFiles(fs2(files));
        const paths = out.map((f) => f.path);

        expect(paths.some((p) => p.startsWith('app/screens/'))).toBe(true);
        expect(paths).toContain('app/i18n/en.ts');
        // Components are still sampled (rank 6, secondary signal) — just never
        // ahead of real screens/i18n content for the same budget.
        const firstScreenIdx = paths.findIndex((p) => p.startsWith('app/screens/'));
        const firstComponentIdx = paths.findIndex((p) => p.startsWith('app/components/'));
        if (firstComponentIdx !== -1) {
            expect(firstScreenIdx).toBeLessThan(firstComponentIdx);
        }
    });
});

function fs2(files: Record<string, string>): RepoFileSystem {
    return {
        listFiles: () => Promise.resolve(Object.keys(files)),
        readFile: (p: string) =>
            Promise.resolve(Object.prototype.hasOwnProperty.call(files, p) ? files[p] ?? null : null),
    };
}

// FIX-H2 — the VERBATIM data-file pass. `sampleDesignFiles` clips at 12 KiB and
// spends its budget across 36 files of every kind, which is right for a palette +
// screen list and useless for reproducing a catalogue: run-003 reproduced all 10
// source meal titles and then re-imagined every body. This pass reads FEWER files
// WHOLE so the pipeline can stage them.
describe('sampleSourceDataFiles', () => {
    it('selects only DATA files, ignoring screens/tokens/manifests', async () => {
        const fs = memFs({
            'package.json': '{"name":"meals"}',
            'tailwind.config.ts': 'export default {}',
            'app/globals.css': ':root{}',
            'app/page.tsx': 'export default function P(){}',
            'data/dummy-data.js': 'export const MEALS = []',
            'src/data/categories.ts': 'export const CATEGORIES = []',
            'constants/colors.js': 'export const C = {}',
            'src/util/math.ts': 'export const add = (a,b)=>a+b',
        });
        const paths = (await sampleSourceDataFiles(fs)).map((f) => f.path);

        expect(paths).toContain('data/dummy-data.js');
        expect(paths).toContain('src/data/categories.ts');
        expect(paths).toContain('constants/colors.js');
        expect(paths).not.toContain('package.json');
        expect(paths).not.toContain('app/page.tsx');
        expect(paths).not.toContain('src/util/math.ts');
    });

    it('reads a data file WHOLE where the design sample would clip it at 12 KiB', async () => {
        // A real meals data file with ingredients + steps easily passes 12 KiB —
        // exactly the bodies run-003 lost.
        const big = 'x'.repeat(20 * 1024);
        const fs = memFs({ 'data/dummy-data.js': big });

        const design = await sampleDesignFiles(fs);
        const verbatim = await sampleSourceDataFiles(fs);

        expect(design[0]?.content.length).toBe(12 * 1024);
        expect(verbatim[0]?.content.length).toBe(20 * 1024);
    });

    it('bounds itself to 5 files and 64 KiB in total', async () => {
        const files: Record<string, string> = {};
        for (let i = 0; i < 12; i++) files[`data/set-${i}.json`] = '{"k":1}';
        const out = await sampleSourceDataFiles(memFs(files));
        expect(out.length).toBe(5);

        const fat: Record<string, string> = {};
        for (let i = 0; i < 4; i++) fat[`data/set-${i}.json`] = 'y'.repeat(30 * 1024);
        const capped = await sampleSourceDataFiles(memFs(fat));
        expect(capped.reduce((n, f) => n + f.content.length, 0)).toBeLessThanOrEqual(64 * 1024);
    });

    it('skips node_modules, .git and test fixtures', async () => {
        const fs = memFs({
            'node_modules/pkg/data/index.js': 'x',
            '.git/data/config.json': 'x',
            '__tests__/data/fixture.json': 'x',
            'data/meals.spec.ts': 'x',
            'data/meals.ts': 'export const MEALS = []',
        });
        expect((await sampleSourceDataFiles(fs)).map((f) => f.path)).toEqual(['data/meals.ts']);
    });

    it('is deterministic (path-sorted) and degraded-safe', async () => {
        const fs = memFs({ 'data/b.json': '2', 'data/a.json': '1', 'data/c.json': '3' });
        expect((await sampleSourceDataFiles(fs)).map((f) => f.path)).toEqual([
            'data/a.json',
            'data/b.json',
            'data/c.json',
        ]);

        const brokenFs: RepoFileSystem = {
            listFiles: () => Promise.reject(new Error('boom')),
            readFile: () => Promise.resolve(null),
        };
        expect(await sampleSourceDataFiles(brokenFs)).toEqual([]);
    });
});
