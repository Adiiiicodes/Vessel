// Design-signal sampler — reads a small, byte-bounded, representative set of a
// cloned repo's files through the existing RepoFileSystem abstraction, so the
// conversion summarizer can extract the product's PURPOSE and DESIGN PHILOSOPHY
// (palette, typography, tone, key screens) without dumping a whole large repo
// into an LLM context. Prioritizes the highest-signal files first (manifests,
// theme/token files, global CSS, app shell/entry, home page, then screens).
//
// Pure over an injected RepoFileSystem (container-backed in prod, in-memory in
// tests) and degraded-safe: any read failure is skipped; it never throws.

import type { RepoFileSystem } from './types.js';

/** A file selected for the design/purpose brief, with its (capped) contents. */
export interface SampledFile {
    /** Repo-relative POSIX path (no leading slash). */
    path: string;
    /** UTF-8 contents, truncated to the per-file byte cap. */
    content: string;
}

export interface SampleDesignFilesOptions {
    /** Total byte budget across all sampled files (default 80 KiB). */
    maxTotalBytes?: number;
    /** Per-file byte cap (default 12 KiB). */
    maxFileBytes?: number;
    /** Maximum number of files to include (default 36). */
    maxFiles?: number;
}

const DEFAULT_MAX_TOTAL_BYTES = 80 * 1024;
const DEFAULT_MAX_FILE_BYTES = 12 * 1024;
const DEFAULT_MAX_FILES = 36;

/**
 * Share of BOTH budgets (bytes and file count) reserved for "screen tier" files
 * (rank ≥ 4 — screens/pages, remaining stylesheets, components) before rank-2/3
 * (design-tokens/seed-data) files are allowed to spend past their own share. A
 * repo with many small data/constants/theme/store
 * files (or one oversized generated fixture) would otherwise exhaust the whole
 * budget or the whole `maxFiles` count before a single screen is ever read — the
 * summarizer then has to describe every screen from its file NAME alone
 * (ChainReactApp2023: 73 screens, zero sampled). Ranks 0-1 (manifest, README /
 * app-config, navigator/router) are NEVER limited by this reserve: they are
 * always small and are exactly what tells the summarizer how many screens exist
 * in the first place.
 */
export const SCREEN_TIER_RESERVE_FRACTION = 0.4;
/** A DATA_FILE_RE/DATA_DIR_RE match past this size reads as an auto-generated
 *  fixture (e.g. a dumped API response), not hand-authored seed data. */
export const GENERATED_FIXTURE_SIZE_THRESHOLD = 40 * 1024;
/** Per-file cap applied to an oversized generated-fixture match instead of the
 *  ordinary `maxFileBytes` — a full 12 KiB slice of a 177 KB blob is low-signal
 *  and expensive; this leaves far more of the budget for actual screens. */
export const GENERATED_FIXTURE_MAX_BYTES = 4 * 1024;

// How many candidate files we'll even consider ranking (guards against a
// pathological listing). The sampler reads at most `maxFiles` of these. This is
// a cut-off on the RAW listing order, not on rank — so it must stay comfortably
// above the number of source files in a normal app, or a navigator/store file
// late in the listing would never be ranked at all.
const MAX_CANDIDATES = 1200;

function basename(path: string): string {
    const i = path.lastIndexOf('/');
    return i === -1 ? path : path.slice(i + 1);
}

const TAILWIND_CONFIG_RE = /^tailwind\.config\.(js|cjs|mjs|ts)$/i;
const APP_CONFIG_RE = /^app\.config\.(js|ts|mjs|cjs)$/i;
const README_RE = /^readme(\.mdx?|\.txt)?$/i;
const TOKEN_FILE_RE = /(^|\/)(theme|tokens|colors?|palette|design[-_]?system|typography)\.[jt]sx?$/i;
const GLOBAL_CSS_RE = /(^|\/)(globals?|index|app|main|tailwind)\.(css|scss|sass)$/i;
const ANY_STYLE_RE = /\.(css|scss|sass)$/i;
const ENTRY_FILE_RE = /(^|\/)(_?layout|_app|app|main|root|index)\.[jt]sx?$/i;
const HOME_PAGE_RE = /(^|\/)(app|src\/app|pages|src\/pages)\/(page|index)\.[jt]sx?$/i;
const SCREEN_DIR_RE = /(^|\/)(app|pages|src\/app|src\/pages|screens|src\/screens|views|src\/views)\//i;
const PAGE_FILE_RE = /(^|\/)(page|index|screen)\.[jt]sx?$/i;
const COMPONENT_DIR_RE = /(^|\/)(components|src\/components|ui|src\/ui)\//i;
// Screen/route/store modules are frequently plain `.js` / `.ts` — a React Native
// app's screens, navigators and Redux slices almost always are. Matching only
// `.jsx`/`.tsx` here used to drop EVERY screen, the navigator and the data file
// of a plain-JS Expo repo, so the brief lost drawer-only screens (Favorites) and
// every per-item color. Keep the extension test wide.
const CODE_SCREEN_EXT_RE = /\.[jt]sx?$/i;
// Declared-routes signal: the navigator / router configuration is the ONLY place
// that lists screens reachable from a drawer or a side menu, so it must always be
// in the sample or those screens are invisible to the summarizer.
const NAVIGATOR_RE =
    /(^|\/)(navigation|navigator|navigators|routes|router|routing)\//i;
const NAVIGATOR_FILE_RE = /(^|\/)[\w-]*(navigator|navigation|routes|router)\.[jt]sx?$/i;
// State-store signal: Redux/Zustand/MobX/Context stores are where "favorites",
// "cart", "bookmarks" style features actually live.
const STORE_DIR_RE =
    /(^|\/)(store|stores|redux|slices|reducers|actions|context|contexts|providers|state|hooks)\//i;
const STORE_FILE_RE = /(^|\/)[\w-]*(slice|reducer|store|context|provider)\.[jt]sx?$/i;
// Seed/domain data: per-item and per-category design tokens (the 10 category hex
// values of a meals app) live in these files, not in the theme file.
const DATA_DIR_RE = /(^|\/)(data|constants|models|config|fixtures|mocks?|seed|seeds)\//i;
const DATA_FILE_RE = /(^|\/)[\w-]*(data|categories|items|products|constants|seed)\.[jt]sx?$/i;
const DATA_EXT_RE = /\.(json|[jt]sx?)$/i;
// i18n / locale strings: the LITERAL copy a component only references by translation
// KEY (`translate("common.appClosedPart1")`) lives here, not in the component file
// that renders it. A component-only sample can name the shape of a banner/disclaimer
// without ever seeing its actual wording or an embedded domain — exactly the gap that
// let a conversion invent a plausible-looking but wrong URL for a source's literal
// "go to ChainReactConf.com" banner. Ranked WITH seed/domain data (2): both are literal
// content a component only points at, not screens/UI to describe.
const I18N_DIR_RE = /(^|\/)(i18n|locales?|lang|langs|translations?|strings)\//i;
// Repo metadata / tooling that matches a broad pattern but carries no signal.
const NOISE_FILE_RE =
    /(^|\/)(babel|metro|jest|vitest|webpack|rollup|vite|eslint|prettier|postcss|commitlint|nyc|karma)\.config\.[cm]?[jt]s$/i;
const NOISE_PATH_RE = /(^|\/)(__tests__|__mocks__|test|tests|e2e|coverage|\.expo|\.next|dist|build)\//i;
const NOISE_TEST_FILE_RE = /\.(test|spec|d)\.[jt]sx?$/i;

/**
 * Assign a priority rank to a file (lower = sampled first). Returns null for
 * files that carry no useful design/purpose signal.
 */
function rankFile(path: string): number | null {
    const base = basename(path).toLowerCase();
    const isRoot = !path.includes('/');

    // Drop tooling configs, build output and tests before anything else — the
    // widened extension matching below would otherwise pull them in.
    if (NOISE_PATH_RE.test(path) || NOISE_TEST_FILE_RE.test(path)) return null;
    if (NOISE_FILE_RE.test(path)) return null;

    // 0 — root manifest: product name, deps (stack), scripts.
    if (base === 'package.json') return isRoot ? 0 : 6;

    // 1 — purpose signal: README + Expo/app config (name, theme, splash).
    if (README_RE.test(base)) return 1;
    if (APP_CONFIG_RE.test(base) || base === 'app.json') return 1;

    // 1 — the declared route table. Ranked WITH the manifests, not with ordinary
    //     screens: it is the only file that reveals screens reachable solely from
    //     a drawer / side menu, so it must never be squeezed out by the budget.
    if (NAVIGATOR_RE.test(path) || NAVIGATOR_FILE_RE.test(path)) {
        return CODE_SCREEN_EXT_RE.test(path) ? 1 : null;
    }

    // 2 — design tokens: tailwind config, theme/token/color/palette modules.
    if (TAILWIND_CONFIG_RE.test(base)) return 2;
    if (TOKEN_FILE_RE.test(path)) return 2;

    // 2 — seed / domain data. Carries the per-item and per-category colors that
    //     no theme file holds (e.g. a hex per category in a meals app).
    if (DATA_DIR_RE.test(path) || DATA_FILE_RE.test(path)) {
        return DATA_EXT_RE.test(path) ? 2 : null;
    }

    // 2 — i18n / locale strings. See I18N_DIR_RE above: the literal wording a
    //     component only names by translation key lives here.
    if (I18N_DIR_RE.test(path)) {
        return DATA_EXT_RE.test(path) ? 2 : null;
    }

    // 3 — global stylesheet (CSS vars / :root palette), then app shell/entry,
    //     then the home page.
    if (GLOBAL_CSS_RE.test(path)) return 3;
    if (ENTRY_FILE_RE.test(path)) return 3;
    if (HOME_PAGE_RE.test(path)) return 3;

    // 3 — state stores (Redux slices/reducers, Zustand, Context providers).
    //     Features like favorites / bookmarks / cart exist only here.
    if (STORE_DIR_RE.test(path) || STORE_FILE_RE.test(path)) {
        return CODE_SCREEN_EXT_RE.test(path) ? 3 : null;
    }

    // 6 (checked here, BEFORE the rank-4 screen-dir catch-all below) — notable
    // components. `SCREEN_DIR_RE` matches any `app/` path SEGMENT, which is right
    // for Next.js (`app/` IS the route tree) but wrong for an Expo/Ignite-style
    // repo where `app/` is the whole source root and components/i18n/services/
    // theme/utils all live under it too — without this check first, EVERY
    // component in `app/components/*` would tie with real screens at rank 4 and,
    // sorted alphabetically ('c' < 's'), spend the screen-tier budget before a
    // single real screen (`app/screens/*`) or i18n string file was ever reached.
    if (COMPONENT_DIR_RE.test(path) && CODE_SCREEN_EXT_RE.test(path)) return 6;

    // 4 — other screens / pages / route files (feature + content signal).
    if (SCREEN_DIR_RE.test(path) && CODE_SCREEN_EXT_RE.test(path)) return 4;
    if (PAGE_FILE_RE.test(path)) return 4;

    // 5 — any remaining stylesheet (utility CSS, module CSS).
    if (ANY_STYLE_RE.test(path)) return 5;

    return null;
}

/**
 * Sample a bounded, representative set of design/purpose-signal files from a
 * cloned repo. Deterministic (ranked, then path-sorted) so the same repo yields
 * the same brief. Never throws; returns whatever it could read within budget.
 */
export async function sampleDesignFiles(
    fs: RepoFileSystem,
    opts: SampleDesignFilesOptions = {},
): Promise<SampledFile[]> {
    const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;

    let all: string[];
    try {
        all = await fs.listFiles();
    } catch {
        return [];
    }

    const ranked: Array<{ path: string; rank: number }> = [];
    for (const path of all) {
        if (path.includes('/node_modules/') || path.startsWith('node_modules/') || path.includes('/.git/')) {
            continue;
        }
        const rank = rankFile(path);
        if (rank !== null) ranked.push({ path, rank });
        if (ranked.length >= MAX_CANDIDATES) break;
    }

    // Rank ascending, then path ascending for a stable, deterministic order.
    ranked.sort((a, b) => (a.rank - b.rank) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    // Ranks 2-3 (design tokens + seed data, then global CSS/entry/home/stores)
    // may only spend UP TO their own share of each budget; the reserve below is
    // held back for rank ≥ 4 (screens/pages, remaining stylesheets, components).
    // Ranks 0-1 are exempt — see SCREEN_TIER_RESERVE_FRACTION.
    const screenReserveBytes = Math.floor(maxTotalBytes * SCREEN_TIER_RESERVE_FRACTION);
    const screenReserveFiles = Math.max(1, Math.floor(maxFiles * SCREEN_TIER_RESERVE_FRACTION));
    const limitedTierByteCeiling = maxTotalBytes - screenReserveBytes;
    const limitedTierFileCeiling = maxFiles - screenReserveFiles;

    const out: SampledFile[] = [];
    let usedBytes = 0;
    let limitedTierFilesUsed = 0;
    for (const { path, rank } of ranked) {
        if (out.length >= maxFiles) break;
        if (usedBytes >= maxTotalBytes) break;

        const isLimitedTier = rank === 2 || rank === 3;
        if (isLimitedTier && (usedBytes >= limitedTierByteCeiling || limitedTierFilesUsed >= limitedTierFileCeiling)) {
            continue;
        }

        let content: string | null;
        try {
            content = await fs.readFile(path);
        } catch {
            content = null;
        }
        if (content === null || content.length === 0) continue;

        // An oversized DATA_FILE_RE/DATA_DIR_RE match reads as a generated
        // fixture, not hand-authored seed data — give it a much smaller slice so
        // it can't eat the budget other (real) files need. Never exceeds a
        // caller-supplied smaller maxFileBytes.
        const perFileCap =
            isSourceDataFile(path) && content.length > GENERATED_FIXTURE_SIZE_THRESHOLD
                ? Math.min(GENERATED_FIXTURE_MAX_BYTES, maxFileBytes)
                : maxFileBytes;
        const remaining = maxTotalBytes - usedBytes;
        const cap = Math.min(perFileCap, remaining);
        const clipped = content.length > cap ? content.slice(0, cap) : content;
        out.push({ path, content: clipped });
        usedBytes += clipped.length;
        if (isLimitedTier) limitedTierFilesUsed++;
    }

    return out;
}

/** True for a seed/domain DATA file — the same rank-2 rule `rankFile` applies. */
export function isSourceDataFile(path: string): boolean {
    if (NOISE_PATH_RE.test(path) || NOISE_TEST_FILE_RE.test(path)) return false;
    if (NOISE_FILE_RE.test(path)) return false;
    if (!DATA_EXT_RE.test(path)) return false;
    return DATA_DIR_RE.test(path) || DATA_FILE_RE.test(path);
}

/** Budgets for the VERBATIM data-file sample (see sampleSourceDataFiles). */
const DEFAULT_SOURCE_DATA_MAX_FILES = 5;
const DEFAULT_SOURCE_DATA_MAX_FILE_BYTES = 32 * 1024;
const DEFAULT_SOURCE_DATA_MAX_TOTAL_BYTES = 64 * 1024;

/**
 * Sample the source's DATA files at full fidelity, for STAGING rather than for
 * summarization.
 *
 * `sampleDesignFiles` exists to feed an LLM, so it clips every file at 12 KiB and
 * spends its budget across 36 files of every kind — which is right for extracting
 * a palette and a screen list, and useless for reproducing a catalogue: the
 * summarizer's digest is bounded at ~60 rows of a handful of fields, so run-003
 * reproduced all 10 meal TITLES and then re-imagined every body (wrong durations,
 * zero ingredient/step matches) and shipped an empty imageUrl on all of them.
 *
 * This pass therefore reads FEWER files at a HIGHER per-file cap and hands them
 * to the workspace untouched, so the generating agent can transform real rows
 * instead of inventing them. Deterministic (ranked, then path-sorted) and
 * degraded-safe — any read failure is skipped; it never throws.
 */
export async function sampleSourceDataFiles(
    fs: RepoFileSystem,
    opts: SampleDesignFilesOptions = {},
): Promise<SampledFile[]> {
    const maxFiles = opts.maxFiles ?? DEFAULT_SOURCE_DATA_MAX_FILES;
    const maxFileBytes = opts.maxFileBytes ?? DEFAULT_SOURCE_DATA_MAX_FILE_BYTES;
    const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_SOURCE_DATA_MAX_TOTAL_BYTES;

    let all: string[];
    try {
        all = await fs.listFiles();
    } catch {
        return [];
    }

    const candidates: string[] = [];
    for (const path of all) {
        if (path.includes('/node_modules/') || path.startsWith('node_modules/')) continue;
        // `.git/` at the ROOT too, not only nested — a repo's own git dir is
        // listed without a leading slash and would otherwise slip through.
        if (path.includes('/.git/') || path.startsWith('.git/')) continue;
        if (isSourceDataFile(path)) candidates.push(path);
        if (candidates.length >= MAX_CANDIDATES) break;
    }
    candidates.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const out: SampledFile[] = [];
    let usedBytes = 0;
    for (const path of candidates) {
        if (out.length >= maxFiles) break;
        if (usedBytes >= maxTotalBytes) break;

        let content: string | null;
        try {
            content = await fs.readFile(path);
        } catch {
            content = null;
        }
        if (content === null || content.length === 0) continue;

        const cap = Math.min(maxFileBytes, maxTotalBytes - usedBytes);
        const clipped = content.length > cap ? content.slice(0, cap) : content;
        out.push({ path, content: clipped });
        usedBytes += clipped.length;
    }

    return out;
}
