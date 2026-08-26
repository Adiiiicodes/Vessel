// Spec-builder tests — LLM JSON parsing/sanitization, the static fallback brief,
// and the end-to-end buildConversionSpec (LLM path via a stubbed fetch, plus the
// degraded no-key path). The LLM is never actually called over the network.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalysisResult, AuthInfo, ProjectType } from '../../ingestion/types.js';
import type { SampledFile } from '../../ingestion/design-sampler.js';
import type {
    ConversionLlmDeps,
    ConversionSpec,
    SourceDataCollection,
    SourceDataItem,
} from '../types.js';
import {
    buildConversionSpec,
    buildSummaryUserMessage,
    fallbackBrief,
    parseSourceBrief,
    withPersistedSpecDefaults,
    boundSourceDataFiles,
    MAX_SOURCE_DATA_BYTES,
    MAX_SOURCE_DATA_FILE_BYTES,
    MAX_SOURCE_DATA_FILES,
    MAX_SOURCE_DATA_ITEMS,
    MAX_TOKENS,
    TRUNCATED_RETRY_MAX_TOKENS,
    SOURCE_SUMMARY_SYSTEM_PROMPT,
} from '../spec-builder.js';

function makeAnalysis(overrides: {
    project_type?: ProjectType;
    frameworks?: string[];
    styling?: string | null;
    database?: string | null;
    auth?: AuthInfo | null;
    modules?: string[];
    tables?: number;
}): AnalysisResult {
    const frameworks = overrides.frameworks ?? [];
    return {
        stack: {
            languages: ['typescript'],
            frameworks,
            package_manager: 'npm',
            database: overrides.database ?? null,
            styling: overrides.styling ?? null,
            deploy_target: null,
            confidence: 0.8,
        },
        project_type: overrides.project_type ?? 'unknown',
        workspaces: [{ path: '.', kind: 'unknown', framework: frameworks[0] ?? null }],
        present: {
            routes: [],
            client_calls: [],
            db_schema: Array.from({ length: overrides.tables ?? 0 }, (_, i) => ({ table: `t${i}`, columns: [] })),
            auth: overrides.auth ?? null,
            modules: overrides.modules ?? [],
        },
        missing: [],
        runtime: { ran: false, services_started: [], health: [] },
    };
}

const deps: ConversionLlmDeps = { apiKey: 'test-key', model: 'test/model', appUrl: 'http://x', timeoutMs: 5000 };

function mockFetchReturning(content: string): void {
    vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ choices: [{ message: { content } }], usage: {} }),
        }),
    );
}

function fakeResponse(content: string, finishReason?: string): { ok: true; status: 200; json: () => Promise<unknown> } {
    return {
        ok: true,
        status: 200,
        json: async () => ({
            choices: [{ message: { content }, ...(finishReason ? { finish_reason: finishReason } : {}) }],
            usage: {},
        }),
    };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('parseSourceBrief', () => {
    it('parses a valid brief, sanitizing the palette and deduping arrays', () => {
        const json = JSON.stringify({
            purpose: 'A habit tracker.',
            audience: 'people building routines',
            key_screens: ['Home', 'Home', 'Stats'],
            notable_features: ['Streaks'],
            component_inventory: ['Card', 'Tab bar'],
            design: {
                palette: ['#0A0A0A', 'rgb(255,0,0)', 'not a color at all with spaces', 'teal'],
                typography: 'Inter, 3-step scale',
                style_keywords: ['minimal', 'rounded'],
                spacing: 'airy',
                tone: 'encouraging',
            },
            needs_data: true,
            notes: null,
        });
        const b = parseSourceBrief(json);
        expect(b.purpose).toBe('A habit tracker.');
        expect(b.keyScreens).toEqual(['Home', 'Stats']); // deduped
        expect(b.designPhilosophy.palette).toEqual(['#0A0A0A', 'rgb(255,0,0)', 'teal']); // junk dropped
        expect(b.designPhilosophy.typography).toBe('Inter, 3-step scale');
        expect(b.needsDataHint).toBe(true);
    });

    it('strips code fences before parsing', () => {
        const b = parseSourceBrief('```json\n{"purpose":"X"}\n```');
        expect(b.purpose).toBe('X');
    });

    it('parses per-screen layouts and derives keyScreens from them', () => {
        const json = JSON.stringify({
            purpose: 'X.',
            screens: [
                { name: 'Home', layout: 'Hero then grid.' },
                { name: 'Detail', layout: 'Big image, then info.' },
            ],
            design: { palette: [] },
        });
        const b = parseSourceBrief(json);
        expect(b.screens).toHaveLength(2);
        expect(b.screens[0]).toEqual({ name: 'Home', layout: 'Hero then grid.' });
        expect(b.keyScreens).toEqual(['Home', 'Detail']); // derived from screen names
    });

    // Regression: the source's 10 per-category hex values had nowhere to live in
    // the spec, so the converted site rendered every category tile the same brown.
    it('captures per-item colors, dedupes them and drops unusable entries', () => {
        const json = JSON.stringify({
            purpose: 'Browse meals by category.',
            design: {
                palette: ['#f7287b'],
                item_colors: [
                    { name: 'Italian', color: '#f5428d' },
                    { name: 'Quick & Easy', color: '#f54242' },
                    { name: 'Italian', color: '#000000' }, // duplicate name → dropped
                    { name: 'Hamburgers', color: 'not a colour at all' }, // bad color → dropped
                    { name: '', color: '#123456' }, // no name → dropped
                    { color: '#654321' }, // no name key → dropped
                    'nonsense', // not an object → dropped
                ],
            },
        });
        const b = parseSourceBrief(json);
        expect(b.designPhilosophy.itemColors).toEqual([
            { name: 'Italian', color: '#f5428d', textColor: null },
            { name: 'Quick & Easy', color: '#f54242', textColor: null },
        ]);
    });

    // The meals source drew BLACK labels on its coloured tiles; the tile hue alone
    // let the conversion fall back to the global text color and lose the pairing.
    it('captures a per-item label color, and keeps the item when there is none', () => {
        const b = parseSourceBrief(
            JSON.stringify({
                purpose: 'X.',
                design: {
                    item_colors: [
                        { name: 'Italian', color: '#f5428d', text_color: '#000000' },
                        { name: 'German', color: '#f54242' },
                        { name: 'French', color: '#f5d142', text_color: 'not a colour at all' },
                    ],
                },
            }),
        );
        expect(b.designPhilosophy.itemColors).toEqual([
            { name: 'Italian', color: '#f5428d', textColor: '#000000' },
            { name: 'German', color: '#f54242', textColor: null },
            { name: 'French', color: '#f5d142', textColor: null },
        ]);
    });

    it('bounds the per-item color list so a big catalogue cannot flood the prompt', () => {
        const item_colors = Array.from({ length: 60 }, (_, i) => ({
            name: `Cat ${i}`,
            color: `#0000${(i % 10).toString()}0`,
        }));
        const b = parseSourceBrief(JSON.stringify({ purpose: 'X.', design: { item_colors } }));
        expect(b.designPhilosophy.itemColors.length).toBe(24);
        expect(b.designPhilosophy.itemColors[0]?.name).toBe('Cat 0');
    });

    it('defaults per-item colors to an empty list when absent', () => {
        expect(parseSourceBrief('{"purpose":"X"}').designPhilosophy.itemColors).toEqual([]);
        expect(fallbackBrief(makeAnalysis({})).designPhilosophy.itemColors).toEqual([]);
    });

    // Regression: run-004 rendered contrast-computed tile labels because there was
    // nowhere for "the source paints one shared default label color" to live —
    // only PER-item text colors existed. header_color / chip_color are the same
    // gap for the header-vs-body collapse and the vanished ingredient/step chips.
    it('captures header_color, item_label_color, chip_color and chip_text_color', () => {
        const b = parseSourceBrief(
            JSON.stringify({
                purpose: 'X.',
                design: {
                    header_color: '#351401',
                    item_label_color: '#000000',
                    chip_color: '#e2b497',
                    chip_text_color: '#351401',
                },
            }),
        );
        expect(b.designPhilosophy.headerColor).toBe('#351401');
        expect(b.designPhilosophy.itemLabelColor).toBe('#000000');
        expect(b.designPhilosophy.chipColor).toBe('#e2b497');
        expect(b.designPhilosophy.chipTextColor).toBe('#351401');
    });

    it('defaults header/label/chip colors to null when absent or unusable', () => {
        const b = parseSourceBrief(
            JSON.stringify({ purpose: 'X.', design: { header_color: 'not a colour at all' } }),
        );
        expect(b.designPhilosophy.headerColor).toBeNull();
        expect(b.designPhilosophy.itemLabelColor).toBeNull();
        expect(b.designPhilosophy.chipColor).toBeNull();
        expect(b.designPhilosophy.chipTextColor).toBeNull();
        expect(fallbackBrief(makeAnalysis({})).designPhilosophy.headerColor).toBeNull();
    });

    // P2 run-006 P3' — run-004 and run-005 both shipped a plausible-looking but
    // non-compliant card (dark bg, left-aligned title, non-uppercased meta, a
    // horizontal-list layout) despite the palette already being correct: a global
    // palette pins colors, not what one specific recurring component looks like.
    describe('component style contract', () => {
        it('captures the card/chip/subtitle/shadow/typography contract', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    design: {
                        component_style: {
                            card: {
                                background_color: '#ffffff',
                                title_color: '#111111',
                                title_align: 'center',
                                title_bold: true,
                                meta_uppercase: true,
                                vertical_layout: true,
                            },
                            chip: { background_color: '#e2b497', text_color: '#351401', radius_px: 6 },
                            subtitle: { color: '#e2b497', align: 'center', underline: true },
                            shadow: {
                                offset_x: 4,
                                offset_y: 4,
                                blur_px: 0,
                                color: '#776EFB',
                                hard: true,
                                raw: null,
                            },
                            typography: {
                                heading_family: 'Gotham Rounded',
                                body_family: 'Gotham SSm',
                                weight_pattern: 'condensed bold uppercase headings',
                                substitute: 'Poppins',
                            },
                        },
                    },
                }),
            );
            expect(b.designPhilosophy.componentStyle).toEqual({
                card: {
                    backgroundColor: '#ffffff',
                    titleColor: '#111111',
                    titleAlign: 'center',
                    titleBold: true,
                    metaUppercase: true,
                    verticalLayout: true,
                },
                chip: { backgroundColor: '#e2b497', textColor: '#351401', radiusPx: 6 },
                subtitle: { color: '#e2b497', align: 'center', underline: true },
                shadow: { offsetX: 4, offsetY: 4, blurPx: 0, color: '#776EFB', hard: true, raw: null },
                typography: {
                    headingFamily: 'Gotham Rounded',
                    bodyFamily: 'Gotham SSm',
                    weightPattern: 'condensed bold uppercase headings',
                    substitute: 'Poppins',
                },
            });
        });

        // A spec persisted before shadow became an object shape had a bare CSS
        // string there — the LLM parse path must still accept it (defensive; the
        // extraction prompt itself only ever asks for the object shape now).
        it('accepts a legacy bare-string shadow and wraps it as raw', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    design: { component_style: { shadow: 'rgba(0,0,0,0.41) 0 10px 15px' } },
                }),
            );
            expect(b.designPhilosophy.componentStyle.shadow).toEqual({
                offsetX: null,
                offsetY: null,
                blurPx: null,
                color: null,
                hard: false,
                raw: 'rgba(0,0,0,0.41) 0 10px 15px',
            });
        });

        it('defaults every role to null when component_style is absent', () => {
            const b = parseSourceBrief('{"purpose":"X"}');
            expect(b.designPhilosophy.componentStyle).toEqual({
                card: null,
                chip: null,
                subtitle: null,
                shadow: null,
                typography: null,
            });
            expect(fallbackBrief(makeAnalysis({})).designPhilosophy.componentStyle).toEqual({
                card: null,
                chip: null,
                subtitle: null,
                shadow: null,
                typography: null,
            });
        });

        it('drops an unusable color/value and nulls the whole role when nothing survives', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    design: {
                        component_style: {
                            card: { background_color: 'not a colour', title_align: 'diagonal' },
                            chip: { radius_px: -5 },
                            subtitle: { underline: false },
                            shadow: { hard: false, offset_x: 'not a number' },
                            typography: {},
                        },
                    },
                }),
            );
            expect(b.designPhilosophy.componentStyle.card).toBeNull();
            expect(b.designPhilosophy.componentStyle.chip).toBeNull();
            expect(b.designPhilosophy.componentStyle.subtitle).toBeNull();
            expect(b.designPhilosophy.componentStyle.shadow).toBeNull();
            expect(b.designPhilosophy.componentStyle.typography).toBeNull();
        });

        it('keeps a role when only one usable fact is present', () => {
            const b = parseSourceBrief(
                JSON.stringify({ purpose: 'X.', design: { component_style: { chip: { radius_px: 6 } } } }),
            );
            expect(b.designPhilosophy.componentStyle.chip).toEqual({
                backgroundColor: null,
                textColor: null,
                radiusPx: 6,
            });
        });

        it('clamps radius_px to a sane range and rounds it', () => {
            const b = parseSourceBrief(
                JSON.stringify({ purpose: 'X.', design: { component_style: { chip: { radius_px: 999.6 } } } }),
            );
            expect(b.designPhilosophy.componentStyle.chip?.radiusPx).toBe(64);
        });

        // Regression: two consecutive production app→web conversions of a subject
        // with a signature hard-offset (neubrutalist) shadow shipped `box-shadow:
        // none` or a generic soft/blurred shadow — `hard` is the fact that most
        // changes what gets rendered, so it must round-trip on its own.
        it('keeps hard:true even with no other numeric facts, and defaults hard to false', () => {
            const hard = parseSourceBrief(
                JSON.stringify({ purpose: 'X.', design: { component_style: { shadow: { hard: true } } } }),
            );
            expect(hard.designPhilosophy.componentStyle.shadow).toEqual({
                offsetX: null,
                offsetY: null,
                blurPx: null,
                color: null,
                hard: true,
                raw: null,
            });

            const soft = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    design: { component_style: { shadow: { offset_x: 0, offset_y: 10, blur_px: 15 } } },
                }),
            );
            expect(soft.designPhilosophy.componentStyle.shadow?.hard).toBe(false);
        });

        it('clamps shadow offsets to a sane range', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    design: { component_style: { shadow: { offset_x: 999, offset_y: -999 } } },
                }),
            );
            expect(b.designPhilosophy.componentStyle.shadow?.offsetX).toBe(64);
            expect(b.designPhilosophy.componentStyle.shadow?.offsetY).toBe(-64);
        });

        it('names a websafe/Google Fonts substitute for a commercial font pairing', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    design: {
                        component_style: {
                            typography: { heading_family: 'Gotham', substitute: 'Montserrat' },
                        },
                    },
                }),
            );
            expect(b.designPhilosophy.componentStyle.typography).toEqual({
                headingFamily: 'Gotham',
                bodyFamily: null,
                weightPattern: null,
                substitute: 'Montserrat',
            });
        });

        it('a historical spec with no componentStyle key defaults every role to null', () => {
            const historical = {
                designPhilosophy: {
                    palette: [],
                    itemColors: [],
                },
            } as unknown as ConversionSpec;
            expect(withPersistedSpecDefaults(historical)?.designPhilosophy.componentStyle).toEqual({
                card: null,
                chip: null,
                subtitle: null,
                shadow: null,
                typography: null,
            });
        });

        // A row persisted before shadow was an object had `componentStyle.shadow`
        // as a bare string — withPersistedSpecDefaults must normalize it to the
        // new object shape, not leak the string through untouched.
        it('a historical spec with a legacy string shadow normalizes it to the object shape', () => {
            const historical = {
                designPhilosophy: {
                    palette: [],
                    itemColors: [],
                    componentStyle: {
                        card: null,
                        chip: null,
                        subtitle: null,
                        shadow: 'rgba(0,0,0,0.41) 0 10px 15px',
                    },
                },
            } as unknown as ConversionSpec;
            expect(withPersistedSpecDefaults(historical)?.designPhilosophy.componentStyle).toEqual({
                card: null,
                chip: null,
                subtitle: null,
                shadow: {
                    offsetX: null,
                    offsetY: null,
                    blurPx: null,
                    color: null,
                    hard: false,
                    raw: 'rgba(0,0,0,0.41) 0 10px 15px',
                },
                typography: null,
            });
        });
    });

    // P2 run-006 P1' — run-005 rendered a uniform near-black `#351401` (the header
    // chrome color) for every tile label instead of the source's literal
    // `#000000`; the prompt must warn against that specific confusion.
    it('warns item_label_color must be the literal value, not a nearby brand/chrome color', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/LITERAL rendered value for item_label_color/);
        expect(p).toMatch(/do NOT substitute a nearby brand, chrome or\s*header color/);
    });

    // P2 run-006 P3' — declares the component_style contract in the JSON shape.
    it('asks for the component style contract and declares it in the JSON shape', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/RECURRING\s*component roles as component_style/);
        expect(p).toMatch(/CARD component/);
        expect(p).toMatch(/CHIP\/tag\/badge\/pill component/);
        expect(p).toMatch(/SUBTITLE\/section-label component/);
        expect(p).toContain('"component_style":{"card":{"background_color":string|null');
        expect(p).toContain('"chip":{"background_color":string|null');
        expect(p).toContain('"subtitle":{"color":string|null');
    });

    // run-008 B3/B4 — the shadow field must capture STYLE (offset/blur/color/a
    // hard flag), not just a free-text CSS string, and a fourth recurring role
    // (typography) must be pinned with a websafe/Google Fonts substitute.
    it('asks for hard-offset shadow facts and declares the object shape', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/up to four RECURRING/);
        expect(p).toMatch(/HARD, solid, NON-BLURRED offset shadow/);
        expect(p).toMatch(/neubrutalist.*duotone stacked card/);
        expect(p).toMatch(/Set hard:true ONLY for a solid block/);
        expect(p).toContain(
            '"shadow":{"offset_x":number|null,"offset_y":number|null,"blur_px":number|null,' +
                '"color":string|null,"hard":boolean,"raw":string|null}|null',
        );
    });

    // Train #24: a production conversion's typography contract landed at
    // extraction (a real family + a "Poppins" substitute both came back) and
    // still shipped Tailwind's default stack — because the build sandbox that
    // conversion feeds has NO network access, "load Poppins" was never
    // achievable in the first place. The extraction prompt now asks for an
    // OS-installed WEBSAFE substitute instead of a Google Fonts name.
    it('asks for the typography pairing and an OS-installed websafe substitute (never Google Fonts)', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/TYPOGRAPHY pairing actually used for headings vs body text/);
        expect(p).toMatch(/name a free, OS-INSTALLED WEBSAFE/);
        expect(p).toMatch(/Do NOT name a Google Fonts family/);
        expect(p).toMatch(/no network access to fetch one/);
        expect(p).toMatch(/Gotham.*Trebuchet MS/);
        expect(p).toContain(
            '"typography":{"heading_family":string|null,"body_family":string|null,' +
                '"weight_pattern":string|null,"substitute":string|null}|null',
        );
    });

    // Fix 3 — persistent, always-rendered UI copy (banners, footers) must be
    // extracted verbatim, not treated as prose the summarizer can paraphrase.
    // Train #24: the real regression was a component that only references
    // copy by i18n/translation KEY — the literal wording lives in a separate
    // locale file the summarizer must actually resolve, not guess from the key.
    it('asks for notable persistent copy, i18n-key resolution, and declares it in the JSON shape', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/NOTABLE PERSISTENT COPY/);
        expect(p).toMatch(/unconditionally shown regardless of state/);
        expect(p).toMatch(/VERBATIM, CHARACTER FOR CHARACTER/);
        expect(p).toMatch(/composed from translation\/i18n keys/);
        expect(p).toMatch(/never invent, paraphrase, or guess a plausible-sounding wording, a domain, or a/);
        expect(p).toMatch(/Do NOT soften, shorten,\s*summarize or omit real, resolved copy/);
        expect(p).toContain('"notable_copy":[{"label":string,"text":string,"source_path":string|null}]');
    });

    // Regression: the converted meals site INVENTED 18 recipes (2/10 source titles
    // matched) because the source's rows never travelled through the spec.
    describe('sourceData digest', () => {
        it('extracts collections, exact item names and stringified fields', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'Browse meals by category.',
                    source_data: [
                        {
                            name: 'categories',
                            items: [{ name: 'Italian', fields: { id: 'c1', color: '#f5428d' } }],
                        },
                        {
                            name: 'meals',
                            items: [
                                {
                                    // Non-string values and a link array are the norm in a
                                    // source data file; they must survive as strings. `isVegan`
                                    // is true on at least one item, so the dead-field drop
                                    // (below) leaves it in place on both.
                                    name: 'Spaghetti with Tomato Sauce',
                                    fields: { categoryIds: ['c1', 'c2'], duration: 20, isVegan: false },
                                },
                                { title: 'Toast Hawaii', fields: { duration: 10, isVegan: true } },
                            ],
                        },
                    ],
                }),
            );
            expect(b.sourceData).toEqual([
                { name: 'categories', items: [{ name: 'Italian', fields: { id: 'c1', color: '#f5428d' } }] },
                {
                    name: 'meals',
                    items: [
                        {
                            name: 'Spaghetti with Tomato Sauce',
                            fields: { categoryIds: 'c1, c2', duration: '20', isVegan: 'false' },
                        },
                        { name: 'Toast Hawaii', fields: { duration: '10', isVegan: 'true' } },
                    ],
                },
            ]);
        });

        it('drops unusable entries (no name, no items, not an object) and dedupes collections', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [
                        { name: 'meals', items: [{ name: 'Toast Hawaii' }] },
                        { name: 'MEALS', items: [{ name: 'Duplicate collection' }] }, // same name → dropped
                        { name: 'empty', items: [] }, // no items → dropped
                        { items: [{ name: 'orphan' }] }, // no collection name → dropped
                        { name: 'partial', items: [{ fields: { a: 'b' } }, 'nonsense', { name: 'Kept' }] },
                        'nonsense',
                    ],
                }),
            );
            expect(b.sourceData).toEqual([
                { name: 'meals', items: [{ name: 'Toast Hawaii', fields: {} }] },
                { name: 'partial', items: [{ name: 'Kept', fields: {} }] },
            ]);
        });

        it('caps the total item count across collections at MAX_SOURCE_DATA_ITEMS', () => {
            const collection = (name: string): SourceDataCollection => ({
                name,
                items: Array.from({ length: 30 }, (_, i) => ({ name: `${name}-${i}`, fields: { k: 'v' } })),
            });
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [collection('a'), collection('b'), collection('c')],
                }),
            );
            const total = b.sourceData.reduce((n, c) => n + c.items.length, 0);
            expect(total).toBe(MAX_SOURCE_DATA_ITEMS);
            // Truncated from the TAIL — the summarizer lists primary collections first.
            expect(b.sourceData.map((c) => c.name)).toEqual(['a', 'b']);
            expect(b.sourceData[0]?.items[0]?.name).toBe('a-0');
        });

        it('trims the digest until its JSON fits MAX_SOURCE_DATA_BYTES', () => {
            const fat = (i: number): SourceDataItem => ({
                name: `item-${i}`,
                fields: { a: 'x'.repeat(200), b: 'y'.repeat(200), c: 'z'.repeat(200), d: 'w'.repeat(200) },
            });
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [
                        { name: 'first', items: [fat(0), fat(1)] },
                        { name: 'second', items: Array.from({ length: 20 }, (_, i) => fat(i + 2)) },
                    ],
                }),
            );
            expect(Buffer.byteLength(JSON.stringify(b.sourceData), 'utf8')).toBeLessThanOrEqual(
                MAX_SOURCE_DATA_BYTES,
            );
            // The head survives; the tail is what gets dropped.
            expect(b.sourceData[0]?.name).toBe('first');
            expect(b.sourceData[0]?.items[0]?.name).toBe('item-0');
            const total = b.sourceData.reduce((n, c) => n + c.items.length, 0);
            expect(total).toBeGreaterThan(0);
            expect(total).toBeLessThan(22);
        });

        // Regression: run-004 rendered "Vegan · Vegetarian · Lactose free" badges on
        // every meal detail page from 4 dietary booleans that are false on ALL 10
        // source rows — dead code the source app itself never surfaces as UI.
        it('drops a field that is false/empty on every item in the collection', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [
                        {
                            name: 'meals',
                            items: [
                                { name: 'Toast Hawaii', fields: { isVegan: false, isSpicy: false, duration: 10 } },
                                { name: 'Spaghetti', fields: { isVegan: false, isSpicy: false, duration: 20 } },
                            ],
                        },
                    ],
                }),
            );
            expect(b.sourceData[0]?.items).toEqual([
                { name: 'Toast Hawaii', fields: { duration: '10' } },
                { name: 'Spaghetti', fields: { duration: '20' } },
            ]);
        });

        it('keeps a field (on every item, including the false ones) when at least one item has it set', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [
                        {
                            name: 'meals',
                            items: [
                                { name: 'Toast Hawaii', fields: { isVegan: false } },
                                { name: 'Veggie Bowl', fields: { isVegan: true } },
                            ],
                        },
                    ],
                }),
            );
            expect(b.sourceData[0]?.items).toEqual([
                { name: 'Toast Hawaii', fields: { isVegan: 'false' } },
                { name: 'Veggie Bowl', fields: { isVegan: 'true' } },
            ]);
        });

        it('treats "no"/"none"/"null" values as dead the same way as "false"/"0"', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [
                        {
                            name: 'meals',
                            items: [
                                { name: 'A', fields: { tag: 'none', count: 0 } },
                                { name: 'B', fields: { tag: 'no', count: 0 } },
                            ],
                        },
                    ],
                }),
            );
            expect(b.sourceData[0]?.items).toEqual([{ name: 'A', fields: {} }, { name: 'B', fields: {} }]);
        });

        // P2 run-006 P4' — run-004 AND run-005 both painted "Vegan · Vegetarian ·
        // Lactose Free" badges from dietary booleans that vary true/false per row
        // (so dropDeadFields never caught them) but that no source screen actually
        // displays. source_data_never_rendered is the explicit signal for that case.
        it('drops fields the summarizer marks as never rendered by any source screen, even when they vary per item', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [
                        {
                            name: 'meals',
                            items: [
                                { name: 'Toast Hawaii', fields: { isVegan: true, duration: 10 } },
                                { name: 'Spaghetti', fields: { isVegan: false, duration: 20 } },
                            ],
                        },
                    ],
                    source_data_never_rendered: { meals: ['isVegan'] },
                }),
            );
            expect(b.sourceData[0]?.items).toEqual([
                { name: 'Toast Hawaii', fields: { duration: '10' } },
                { name: 'Spaghetti', fields: { duration: '20' } },
            ]);
        });

        it('matches the collection name case-insensitively and only affects the named collection', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [
                        { name: 'Meals', items: [{ name: 'A', fields: { isVegan: true, id: 'm1' } }] },
                        { name: 'categories', items: [{ name: 'B', fields: { isVegan: true, id: 'c1' } }] },
                    ],
                    source_data_never_rendered: { meals: ['isVegan'] },
                }),
            );
            expect(b.sourceData.find((c) => c.name === 'Meals')?.items).toEqual([{ name: 'A', fields: { id: 'm1' } }]);
            // Different collection, not named in the map — untouched.
            expect(b.sourceData.find((c) => c.name === 'categories')?.items).toEqual([
                { name: 'B', fields: { isVegan: 'true', id: 'c1' } },
            ]);
        });

        it('defaults to an empty never-rendered map when absent or malformed', () => {
            const withoutMap = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [{ name: 'meals', items: [{ name: 'A', fields: { isVegan: true } }] }],
                }),
            );
            expect(withoutMap.sourceData[0]?.items).toEqual([{ name: 'A', fields: { isVegan: 'true' } }]);

            const malformed = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    source_data: [{ name: 'meals', items: [{ name: 'A', fields: { isVegan: true } }] }],
                    source_data_never_rendered: 'not an object',
                }),
            );
            expect(malformed.sourceData[0]?.items).toEqual([{ name: 'A', fields: { isVegan: 'true' } }]);
        });

        it('degrades to an empty digest when source_data is missing or malformed', () => {
            expect(parseSourceBrief('{"purpose":"X"}').sourceData).toEqual([]);
            expect(parseSourceBrief('{"purpose":"X","source_data":"meals"}').sourceData).toEqual([]);
            expect(parseSourceBrief('{"purpose":"X","source_data":null}').sourceData).toEqual([]);
            expect(fallbackBrief(makeAnalysis({})).sourceData).toEqual([]);
        });
    });

    // Fix 3 — the source's ClosedBanner-style live copy must survive verbatim.
    describe('notableCopy', () => {
        it('extracts labeled, verbatim copy items with their source path', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    notable_copy: [
                        {
                            label: 'ClosedBanner',
                            text: 'Hey, this app is not being used in 2024; go to ChainReactConf.com to get all the details!',
                            source_path: 'app/i18n/en.ts',
                        },
                        { label: 'Footer credit', text: 'Built with Ignite by Infinite Red' },
                    ],
                }),
            );
            expect(b.notableCopy).toEqual([
                {
                    label: 'ClosedBanner',
                    text: 'Hey, this app is not being used in 2024; go to ChainReactConf.com to get all the details!',
                    sourcePath: 'app/i18n/en.ts',
                },
                { label: 'Footer credit', text: 'Built with Ignite by Infinite Red', sourcePath: null },
            ]);
        });

        it('sanitizes an absolute or path-traversal source_path to null', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    notable_copy: [
                        { label: 'A', text: 'a', source_path: '/etc/passwd' },
                        { label: 'B', text: 'b', source_path: '../../secrets.env' },
                    ],
                }),
            );
            // A leading slash is stripped (repo-relative), not a reason to drop the
            // path outright — only `..` traversal is rejected.
            expect(b.notableCopy[0]).toEqual({ label: 'A', text: 'a', sourcePath: 'etc/passwd' });
            expect(b.notableCopy[1]).toEqual({ label: 'B', text: 'b', sourcePath: null });
        });

        it('drops unusable entries (no label, no text, not an object) and dedupes by label', () => {
            const b = parseSourceBrief(
                JSON.stringify({
                    purpose: 'X.',
                    notable_copy: [
                        { label: 'Banner', text: 'First' },
                        { label: 'Banner', text: 'Duplicate label, dropped' },
                        { label: '', text: 'No label, dropped' },
                        { label: 'No text' },
                        'nonsense',
                    ],
                }),
            );
            expect(b.notableCopy).toEqual([{ label: 'Banner', text: 'First', sourcePath: null }]);
        });

        it('bounds the list to MAX_NOTABLE_COPY entries', () => {
            const notable_copy = Array.from({ length: 30 }, (_, i) => ({ label: `Item ${i}`, text: `Text ${i}` }));
            const b = parseSourceBrief(JSON.stringify({ purpose: 'X.', notable_copy }));
            expect(b.notableCopy.length).toBe(12);
        });

        it('defaults to an empty list when absent or malformed', () => {
            expect(parseSourceBrief('{"purpose":"X"}').notableCopy).toEqual([]);
            expect(parseSourceBrief('{"purpose":"X","notable_copy":"a banner"}').notableCopy).toEqual([]);
            expect(fallbackBrief(makeAnalysis({})).notableCopy).toEqual([]);
        });

        it('a historical spec with no notableCopy key defaults to []', () => {
            const legacy = { sourceData: [], designPhilosophy: { itemColors: [] } } as unknown as ConversionSpec;
            expect(withPersistedSpecDefaults(legacy)?.notableCopy).toEqual([]);
        });

        it('backfills sourcePath:null on a historical notableCopy item persisted before the field existed', () => {
            const legacy = {
                sourceData: [],
                designPhilosophy: { itemColors: [] },
                notableCopy: [{ label: 'ClosedBanner', text: 'Old text, no sourcePath key at all' }],
            } as unknown as ConversionSpec;
            expect(withPersistedSpecDefaults(legacy)?.notableCopy).toEqual([
                { label: 'ClosedBanner', text: 'Old text, no sourcePath key at all', sourcePath: null },
            ]);
        });
    });

    it('throws when purpose is missing or empty', () => {
        expect(() => parseSourceBrief('{"purpose":""}')).toThrow();
        expect(() => parseSourceBrief('{"audience":"x"}')).toThrow();
        expect(() => parseSourceBrief('not json')).toThrow();
    });
});

// Regression: the first production app→web conversion shipped without the source
// app's drawer-only Favorites screen (and its Redux favorites state) because the
// summarizer was never told to read the navigator/store, only "the key screens".
describe('SOURCE_SUMMARY_SYSTEM_PROMPT', () => {
    it('demands every screen registered in ANY navigator, including drawer-only ones', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/EVERY screen or route registered in ANY navigator/i);
        expect(p).toMatch(/drawer/i);
        expect(p).toMatch(/bottom-tab|tab/i);
        expect(p).toMatch(/stack/i);
        // Reachable-only-from-a-drawer screens are called out as non-optional.
        expect(p).toMatch(/side menu/i);
        expect(p).toMatch(/STILL COUNTS/);
    });

    it('demands state-store features (Redux/Zustand/Context), naming favorites', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/Redux/i);
        expect(p).toMatch(/Context/i);
        expect(p).toMatch(/favorites/i);
        expect(p).toMatch(/bookmarks|wishlist|saved/i);
    });

    it('asks for per-item colors and declares them in the JSON shape', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/PER-ITEM COLORS/);
        expect(p).toMatch(/categories, tags or/i);
        expect(p).toContain('"item_colors":[{"name":string,"color":string,"text_color":string|null}]');
        // Explicitly not interchangeable with the global palette.
        expect(p).toMatch(/not interchangeable with the palette/i);
        // The label colour painted ON the item (black labels on coloured tiles).
        expect(p).toMatch(/text_color is the label \/ text colour the source paints ON that item/);
    });

    it('asks for header/label/chip color roles and declares them in the JSON shape', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/header_color = the color of the top navigation\/header\/toolbar chrome/i);
        expect(p).toMatch(/DIFFERENT color from the page background/);
        expect(p).toMatch(/item_label_color = the ONE label\/text color the source paints/i);
        expect(p).toMatch(/chip_color \/ chip_text_color = the fill and label color/i);
        expect(p).toContain('"header_color":string|null');
        expect(p).toContain('"item_label_color":string|null');
        expect(p).toContain('"chip_color":string|null');
        expect(p).toContain('"chip_text_color":string|null');
    });

    it('asks for the source dataset and declares it in the JSON shape', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/SOURCE DATA/);
        expect(p).toMatch(/data \/ constants \/ seed \/ model files/);
        expect(p).toContain(
            '"source_data":[{"name":string,"items":[{"name":string,"fields":{"key":string}}]}]',
        );
        // Exact titles + the id links that join items to categories.
        expect(p).toMatch(/spelled EXACTLY as the source spells it/);
        expect(p).toMatch(/links a row to its categories or a category to its rows/);
        expect(p).toMatch(/cap the digest at ~60 rows/);
    });

    // P2 run-006 P4' — the never-rendered-field instruction, and its JSON shape.
    it('asks for dead/never-rendered fields and declares them in the JSON shape', () => {
        const p = SOURCE_SUMMARY_SYSTEM_PROMPT;
        expect(p).toMatch(/DEAD FIELDS/);
        expect(p).toMatch(/NEVER actually displayed by ANY source screen/);
        expect(p).toMatch(/can vary true\/false per item and STILL be dead/i);
        expect(p).toContain('"source_data_never_rendered":{"<collection name>":string[]}');
    });
});

describe('fallbackBrief', () => {
    it('derives purpose + screens + features + needsData from static analysis', () => {
        const b = fallbackBrief(
            makeAnalysis({
                project_type: 'frontend',
                frameworks: ['nextjs'],
                styling: 'tailwind',
                auth: { scheme: 'jwt', ref: null },
                modules: ['projects', 'billing'],
            }),
        );
        expect(b.purpose).toContain('Next.js');
        expect(b.keyScreens).toContain('Sign in / Sign up');
        expect(b.keyScreens).toContain('Projects screen');
        expect(b.notableFeatures).toContain('User authentication');
        expect(b.needsDataHint).toBe(true);
        expect(b.notes).toMatch(/static analysis/i);
    });
});

describe('buildSummaryUserMessage', () => {
    it('embeds detected facts and the sampled file blocks', () => {
        const files: SampledFile[] = [{ path: 'app/page.tsx', content: 'export default function Page(){}' }];
        const msg = buildSummaryUserMessage(makeAnalysis({ frameworks: ['nextjs'], modules: ['blog'] }), files);
        expect(msg).toContain('detected_stack');
        expect(msg).toContain('FILE: app/page.tsx');
        expect(msg).toContain('export default function Page');
    });
});

describe('buildConversionSpec', () => {
    it('uses the LLM brief on success and folds in routing + user prompt', async () => {
        mockFetchReturning(
            JSON.stringify({
                purpose: 'A recipe app.',
                audience: 'home cooks',
                key_screens: ['Feed', 'Recipe detail'],
                notable_features: ['Save recipes'],
                component_inventory: ['Recipe card'],
                design: { palette: ['#FF7A00'], typography: 'Poppins', style_keywords: ['warm'], spacing: null, tone: 'friendly' },
                needs_data: false,
                notes: null,
            }),
        );
        const spec = await buildConversionSpec(deps, {
            analysis: makeAnalysis({ project_type: 'mobile', frameworks: ['expo'] }),
            sampledFiles: [{ path: 'App.tsx', content: 'x' }],
            userPrompt: '  add a dark mode  ',
        });
        expect(spec.direction).toBe('app-to-web');
        expect(spec.sourcePlatform).toBe('mobile');
        expect(spec.targetPlatform).toBe('web');
        expect(spec.purpose).toBe('A recipe app.');
        expect(spec.designPhilosophy.palette).toEqual(['#FF7A00']);
        expect(spec.userPrompt).toBe('add a dark mode'); // trimmed
    });

    it('web source + data-driven brief → web-db target scaffold + needsData', async () => {
        mockFetchReturning(
            JSON.stringify({ purpose: 'A CRM.', design: { palette: [] }, needs_data: true }),
        );
        const spec = await buildConversionSpec(deps, {
            analysis: makeAnalysis({ project_type: 'mobile', frameworks: ['expo'] }),
            sampledFiles: [],
        });
        // mobile source → web target; brief.needs_data lifts it to web-db.
        expect(spec.targetPlatform).toBe('web');
        expect(spec.needsData).toBe(true);
        expect(spec.targetScaffold).toBe('web-db');
    });

    it('falls back to the static brief when the LLM is unavailable (no api key)', async () => {
        const noKey: ConversionLlmDeps = { ...deps, apiKey: '' };
        const spec = await buildConversionSpec(noKey, {
            analysis: makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'], styling: 'tailwind' }),
            sampledFiles: [],
        });
        expect(spec.direction).toBe('web-to-app');
        expect(spec.targetPlatform).toBe('mobile');
        expect(spec.targetScaffold).toBe('mobile');
        expect(spec.purpose).toContain('Next.js');
        expect(spec.notes).toMatch(/static analysis/i);
    });

    it('carries a drawer-only screen and its Redux feature into the spec (favorites)', async () => {
        // The drawer+redux shape of the meals app that lost Favorites in prod.
        mockFetchReturning(
            JSON.stringify({
                purpose: 'Browse meals by category and save favorites.',
                screens: [
                    { name: 'Categories', layout: 'Grid of coloured category tiles.' },
                    { name: 'Meals Overview', layout: 'List of meal cards for a category.' },
                    { name: 'Meal Detail', layout: 'Hero image, ingredients, steps.' },
                    { name: 'Favorites', layout: 'List of favorited meal cards; empty state when none.' },
                    { name: 'Filters', layout: 'Toggle switches for dietary filters.' },
                ],
                notable_features: ['Favorite/unfavorite a meal (Redux favorites state)', 'Dietary filters'],
                component_inventory: ['Category tile', 'Meal card', 'Drawer navigation'],
                design: { palette: ['#f5428d'] },
                needs_data: true,
            }),
        );
        const spec = await buildConversionSpec(deps, {
            analysis: makeAnalysis({ project_type: 'mobile', frameworks: ['expo'] }),
            sampledFiles: [
                { path: 'navigation/MealsNavigator.js', content: 'createDrawerNavigator({ Filters: {} })' },
                { path: 'store/reducers/meals.js', content: 'TOGGLE_FAVORITE' },
            ],
        });

        // Favorites is a first-class screen, not dropped for being drawer-only.
        expect(spec.keyScreens).toContain('Favorites');
        expect(spec.keyScreens).toContain('Filters');
        expect(spec.screens.map((s) => s.name)).toContain('Favorites');
        expect(spec.notableFeatures.join(' ')).toMatch(/favorite/i);
    });

    it('carries the source dataset onto the spec so the target seeds real rows', async () => {
        mockFetchReturning(
            JSON.stringify({
                purpose: 'Browse meals by category.',
                design: { palette: [] },
                source_data: [
                    { name: 'meals', items: [{ name: 'Toast Hawaii', fields: { duration: 10 } }] },
                ],
            }),
        );
        const spec = await buildConversionSpec(deps, {
            analysis: makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'] }),
            sampledFiles: [{ path: 'data/dummy-data.js', content: 'export const MEALS = []' }],
        });
        expect(spec.sourceData).toEqual([
            { name: 'meals', items: [{ name: 'Toast Hawaii', fields: { duration: '10' } }] },
        ]);
    });

    it('carries notable persistent copy onto the spec so it can be rendered verbatim', async () => {
        mockFetchReturning(
            JSON.stringify({
                purpose: 'A conference app.',
                design: { palette: [] },
                notable_copy: [
                    {
                        label: 'ClosedBanner',
                        text: 'Hey, this app is not being used in 2024; go to ChainReactConf.com to get all the details!',
                        source_path: 'app/i18n/en.ts',
                    },
                ],
            }),
        );
        const spec = await buildConversionSpec(deps, {
            analysis: makeAnalysis({ project_type: 'mobile', frameworks: ['expo'] }),
            sampledFiles: [],
        });
        expect(spec.notableCopy).toEqual([
            {
                label: 'ClosedBanner',
                text: 'Hey, this app is not being used in 2024; go to ChainReactConf.com to get all the details!',
                sourcePath: 'app/i18n/en.ts',
            },
        ]);
    });

    it('leaves sourceData empty on the degraded (static) path', async () => {
        const noKey: ConversionLlmDeps = { ...deps, apiKey: '' };
        const spec = await buildConversionSpec(noKey, {
            analysis: makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'] }),
            sampledFiles: [],
        });
        expect(spec.sourceData).toEqual([]);
    });

    it('web source → mobile target keeps mobile scaffold even if brief says needs_data', async () => {
        mockFetchReturning(JSON.stringify({ purpose: 'A store.', design: { palette: [] }, needs_data: true }));
        const spec = await buildConversionSpec(deps, {
            analysis: makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'] }),
            sampledFiles: [],
        });
        expect(spec.targetPlatform).toBe('mobile');
        expect(spec.targetScaffold).toBe('mobile');
        expect(spec.needsData).toBe(false);
    });
});

// Train #19 — generation c2dd2738 correctly extracted a full 13-screen IA but
// hit the hard MAX_TOKENS ceiling mid the `screens` array; the response was
// truncated, JSON.parse threw, and extractBrief's catch discarded EVERYTHING
// for the static fallback (keyScreens: ["Home"]). finish_reason "length" is
// now read off the response and retried once with double the budget.
describe('buildConversionSpec — truncation retry (finish_reason "length")', () => {
    it('retries once with doubled max_tokens when the first completion is truncated, and uses the retry result', async () => {
        const truncated = '{"purpose":"A recipe app.","screens":[{"name":"Feed","layout":"L"}';
        const full = JSON.stringify({
            purpose: 'A recipe app.',
            screens: [
                { name: 'Feed', layout: 'L' },
                { name: 'Detail', layout: 'D' },
            ],
            design: { palette: [] },
        });

        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(fakeResponse(truncated, 'length'))
            .mockResolvedValueOnce(fakeResponse(full, 'stop'));
        vi.stubGlobal('fetch', fetchMock);

        const info = vi.fn();
        const spec = await buildConversionSpec(
            { ...deps, log: { info } },
            { analysis: makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'] }), sampledFiles: [] },
        );

        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [, firstInit] = fetchMock.mock.calls[0] as [string, { body: string }];
        const [, secondInit] = fetchMock.mock.calls[1] as [string, { body: string }];
        const firstBody = JSON.parse(firstInit.body) as { max_tokens: number };
        const secondBody = JSON.parse(secondInit.body) as { max_tokens: number };
        expect(firstBody.max_tokens).toBe(MAX_TOKENS);
        expect(secondBody.max_tokens).toBe(TRUNCATED_RETRY_MAX_TOKENS);
        expect(spec.keyScreens).toEqual(['Feed', 'Detail']);
        expect(info).toHaveBeenCalledWith(
            expect.objectContaining({ caller: 'conversion_brief', max_tokens: MAX_TOKENS }),
            'conversion_brief_truncated_retry',
        );
    });

    it('does not retry when finish_reason is "stop" even if parsing later fails for an unrelated reason', async () => {
        const fetchMock = vi.fn().mockResolvedValueOnce(fakeResponse('not json at all', 'stop'));
        vi.stubGlobal('fetch', fetchMock);

        await buildConversionSpec(deps, {
            analysis: makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'] }),
            sampledFiles: [],
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('salvages a truncated screens array (12+ of 13) instead of degrading to the static stub, even when the retry is ALSO truncated', async () => {
        const screens = Array.from({ length: 13 }, (_, i) => ({
            name: `Screen ${i + 1}`,
            layout: `Layout for screen ${i + 1}.`,
        }));
        const full = JSON.stringify({ purpose: 'A 13-screen conference app.', screens, design: { palette: [] } });
        // Cut mid-way through the LAST screen's layout string — the same shape as
        // hitting max_tokens mid-array; both the initial call and the doubled
        // retry return this (simulating a repo that still doesn't fit).
        const cutIdx = full.lastIndexOf('Layout for screen 13.') + 12;
        const truncated = full.slice(0, cutIdx);

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fakeResponse(truncated, 'length')));

        const spec = await buildConversionSpec(deps, {
            analysis: makeAnalysis({ project_type: 'mobile', frameworks: ['expo'] }),
            sampledFiles: [],
        });

        // At least 12 of 13 screens survive — nowhere near the static fallback's
        // ["Home"]. (The 13th may partially survive too, name-only, since its
        // "name" key had already completed before the cut — see the salvage
        // tests below for that exact shape.)
        expect(spec.keyScreens.length).toBeGreaterThanOrEqual(12);
        expect(spec.keyScreens).not.toEqual(['Home']);
        expect(spec.keyScreens).toContain('Screen 1');
        expect(spec.keyScreens).toContain('Screen 12');
    });
});

// The salvage path (parseJsonLoose → salvageTruncatedJson) is exercised directly
// through parseSourceBrief with hand-truncated JSON, covering the shapes a hard
// max_tokens cutoff actually produces: mid-string, mid-array, mid-object (a
// dangling trailing comma), and truncation nested several levels deep.
describe('parseSourceBrief — truncated-JSON salvage', () => {
    it('recovers a screens array truncated mid-string on the FIRST field of the last item, dropping it whole', () => {
        const full = JSON.stringify({
            purpose: 'A conference app.',
            screens: [
                { name: 'Home', layout: 'Feed of sessions.' },
                { name: 'Schedule', layout: 'List of talks by day.' },
                { name: 'Speakers', layout: 'Grid of speaker cards.' },
            ],
        });
        // Cut inside the last screen's "name" string, before ANY of its
        // key/value pairs completed — nothing about it is salvageable, so the
        // whole item is dropped; the two earlier, complete screens survive.
        const cutIdx = full.indexOf('"Speakers"') + 5;
        const truncated = full.slice(0, cutIdx);

        const b = parseSourceBrief(truncated);
        expect(b.purpose).toBe('A conference app.');
        expect(b.screens.map((s) => s.name)).toEqual(['Home', 'Schedule']);
    });

    it('recovers a screens array truncated mid-string on a LATER field of the last item, keeping the name and dropping only that field', () => {
        const full = JSON.stringify({
            purpose: 'A conference app.',
            screens: [
                { name: 'Home', layout: 'Feed of sessions.' },
                { name: 'Speakers', layout: 'Grid of speaker cards.' },
            ],
        });
        // Cut inside the last screen's "layout" value — its "name" key/value pair
        // already completed, so that much of the item is still salvageable: the
        // screen survives with an empty layout rather than being dropped whole.
        const cutIdx = full.indexOf('"Grid of speaker') + 10;
        const truncated = full.slice(0, cutIdx);

        const b = parseSourceBrief(truncated);
        expect(b.screens.map((s) => s.name)).toEqual(['Home', 'Speakers']);
        expect(b.screens[1]?.layout).toBe('');
    });

    it('recovers a top-level string array truncated mid-array (component_inventory)', () => {
        const full = JSON.stringify({ purpose: 'X.', component_inventory: ['Card', 'Button', 'Tab bar'] });
        const cutIdx = full.indexOf('"Tab bar"') + 4; // mid-string, inside the array
        const truncated = full.slice(0, cutIdx);

        const b = parseSourceBrief(truncated);
        expect(b.componentInventory).toEqual(['Card', 'Button']);
    });

    it('recovers truncation mid-object — a dangling trailing comma inside a nested fields object', () => {
        // Ends right after a comma inside the second item's "fields" object: the
        // next key never arrived. The salvage closes back to a valid object,
        // keeping the item but dropping only its incomplete trailing field.
        const truncated =
            '{"purpose":"X.","source_data":[{"name":"meals","items":[' +
            '{"name":"Toast Hawaii","fields":{"duration":"10"}},' +
            '{"name":"Spaghetti","fields":{"duration":"20",';

        const b = parseSourceBrief(truncated);
        expect(b.purpose).toBe('X.');
        expect(b.sourceData).toEqual([
            {
                name: 'meals',
                items: [
                    { name: 'Toast Hawaii', fields: { duration: '10' } },
                    { name: 'Spaghetti', fields: { duration: '20' } },
                ],
            },
        ]);
    });

    it('recovers truncation nested several levels deep, mid-string with no preceding comma in the incomplete item', () => {
        // Cuts mid-string on the SECOND item's "name" value, immediately after
        // its opening brace — nothing in that item is salvageable, so it is
        // dropped whole; the first item (three levels down: object → array →
        // object → array) survives intact.
        const truncated =
            '{"purpose":"X.","source_data":[{"name":"meals","items":[' +
            '{"name":"Toast Hawaii","fields":{"duration":"10"}},' +
            '{"name":"Spag';

        const b = parseSourceBrief(truncated);
        expect(b.sourceData).toEqual([{ name: 'meals', items: [{ name: 'Toast Hawaii', fields: { duration: '10' } }] }]);
    });

    it('still throws when there is no recoverable JSON at all', () => {
        expect(() => parseSourceBrief('not json, no braces')).toThrow();
        expect(() => parseSourceBrief('{')).toThrow();
    });
});

// Even with the retry + salvage above, a brief can still come back thin (LLM
// unavailable, both calls truncated and unrecoverable, …). Fail loud when the
// static analysis or a sampled navigator's own content says the repo has more
// screens than that, instead of silently shipping a near-empty spec.
describe('buildConversionSpec — conversion_brief_degraded_large_repo', () => {
    it('warns when the brief is thin but a sampled navigator reveals many screens', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fakeResponse('not valid json')));

        const navigatorContent = Array.from({ length: 13 }, (_, i) => `Talk${i + 1}Screen`).join(', ');
        const info = vi.fn();
        const warn = vi.fn();
        await buildConversionSpec(
            { ...deps, log: { info, warn } },
            {
                analysis: makeAnalysis({ project_type: 'mobile', frameworks: ['expo'] }),
                sampledFiles: [{ path: 'navigation/AppNavigator.tsx', content: navigatorContent }],
            },
        );

        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ caller: 'conversion_brief', key_screens_count: 1 }),
            'conversion_brief_degraded_large_repo',
        );
        const [fields] = warn.mock.calls[0] as [{ screen_signal: number }];
        expect(fields.screen_signal).toBeGreaterThan(3);
    });

    it('falls back to log.info when the logger has no warn method', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fakeResponse('not valid json')));
        const navigatorContent = Array.from({ length: 13 }, (_, i) => `Talk${i + 1}Screen`).join(', ');
        const info = vi.fn();

        await buildConversionSpec(
            { ...deps, log: { info } },
            {
                analysis: makeAnalysis({ project_type: 'mobile', frameworks: ['expo'] }),
                sampledFiles: [{ path: 'navigation/AppNavigator.tsx', content: navigatorContent }],
            },
        );

        expect(info).toHaveBeenCalledWith(
            expect.objectContaining({ caller: 'conversion_brief' }),
            'conversion_brief_degraded_large_repo',
        );
    });

    it('does not warn when the brief is thin AND there is no large-repo signal', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fakeResponse('not valid json')));
        const warn = vi.fn();
        const info = vi.fn();

        await buildConversionSpec(
            { ...deps, log: { info, warn } },
            { analysis: makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'] }), sampledFiles: [] },
        );

        expect(warn).not.toHaveBeenCalled();
    });
});

// conversion_spec is JSONB persisted verbatim, so a session created by an earlier
// build has no sourceData and no per-item textColor — while the TypeBox mirror marks
// both required. Re-reading such a row must default, not fail.
describe('withPersistedSpecDefaults', () => {
    const historical = {
        direction: 'app-to-web',
        sourcePlatform: 'mobile',
        targetPlatform: 'web',
        targetScaffold: 'web-db',
        sourceStack: 'Expo (React Native)',
        purpose: 'Browse meals by category.',
        audience: null,
        keyScreens: ['Categories'],
        screens: [],
        componentInventory: [],
        notableFeatures: [],
        designPhilosophy: {
            palette: ['#f5428d'],
            typography: null,
            styleKeywords: [],
            spacing: null,
            tone: null,
            primaryColor: null,
            textColor: null,
            backgroundColor: null,
            itemColors: [{ name: 'Italian', color: '#f5428d' }],
        },
        needsData: true,
        sourceHasNoUi: false,
        userPrompt: null,
        notes: null,
    } as unknown as ConversionSpec;

    it('defaults the fields a historical row cannot carry', () => {
        const spec = withPersistedSpecDefaults(historical);
        expect(spec?.sourceData).toEqual([]);
        expect(spec?.designPhilosophy.itemColors).toEqual([
            { name: 'Italian', color: '#f5428d', textColor: null },
        ]);
        // A row persisted before header/label/chip colors existed defaults to null.
        expect(spec?.designPhilosophy.headerColor).toBeNull();
        expect(spec?.designPhilosophy.itemLabelColor).toBeNull();
        expect(spec?.designPhilosophy.chipColor).toBeNull();
        expect(spec?.designPhilosophy.chipTextColor).toBeNull();
        // Everything else is untouched.
        expect(spec?.purpose).toBe('Browse meals by category.');
        expect(spec?.designPhilosophy.palette).toEqual(['#f5428d']);
    });

    it('produces the same key set a freshly built spec has, and maps null to null', async () => {
        const fresh = await buildConversionSpec(
            { ...deps, apiKey: '' },
            { analysis: makeAnalysis({ project_type: 'frontend', frameworks: ['nextjs'] }), sampledFiles: [] },
        );
        const normalized = withPersistedSpecDefaults(historical);
        expect(Object.keys(normalized ?? {}).sort()).toEqual(Object.keys(fresh).sort());
        expect(Object.keys(normalized?.designPhilosophy ?? {}).sort()).toEqual(
            Object.keys(fresh.designPhilosophy).sort(),
        );
        expect(withPersistedSpecDefaults(null)).toBeNull();
    });
});

// FIX-H2 (a) — run-003 reproduced all 10 source meal TITLES exactly and shipped
// `imageUrl: ''` on every one of them, so the converted site had no photo
// anywhere: its single biggest defect. An image URL is the cheapest field on a
// row and the most expensive to lose, because nothing re-derives it.
describe('source-data digest — image/URL fields (FIX-H2)', () => {
    const digestOf = (fields: Record<string, unknown>): Record<string, string> =>
        parseSourceBrief(
            JSON.stringify({
                purpose: 'X.',
                source_data: [{ name: 'meals', items: [{ name: 'Toast Hawaii', fields }] }],
            }),
        ).sourceData[0]?.items[0]?.fields ?? {};

    it('keeps an image field even when it is declared LAST, past the field cap', () => {
        const fields = digestOf({
            id: 'm1',
            categoryIds: ['c1', 'c2'],
            duration: 10,
            complexity: 'simple',
            affordability: 'affordable',
            isGlutenFree: true,
            isVegan: false,
            imageUrl: 'https://cdn.example.com/toast-hawaii.jpg',
        });
        expect(fields['imageUrl']).toBe('https://cdn.example.com/toast-hawaii.jpg');
    });

    it('recognises the many names a source gives its image field', () => {
        for (const key of ['image', 'photo', 'thumbnail', 'uri', 'src', 'coverImage', 'poster_url']) {
            const fields = digestOf({ a: '1', b: '2', c: '3', d: '4', e: '5', f: '6', [key]: 'https://x/y.jpg' });
            expect(fields[key]).toBe('https://x/y.jpg');
        }
    });

    it('gives a URL room past the ordinary 200-char value cap', () => {
        const long = `https://cdn.example.com/${'a'.repeat(300)}.jpg`;
        expect(digestOf({ imageUrl: long })['imageUrl']).toBe(long);
        // A non-URL field keeps the old 200-char clamp.
        expect(digestOf({ notes: 'z'.repeat(300) })['notes']?.length).toBe(200);
    });

    it('carries the display scalars a card renders alongside the image', () => {
        const fields = digestOf({
            imageUrl: 'https://x/y.jpg',
            duration: 20,
            complexity: 'simple',
            affordability: 'affordable',
        });
        expect(fields['duration']).toBe('20');
        expect(fields['complexity']).toBe('simple');
        expect(fields['affordability']).toBe('affordable');
    });

    it('preserves source order among the non-image fields', () => {
        const fields = digestOf({ id: 'm1', duration: 10, image: 'https://x/y.jpg', title2: 'z' });
        // Image hoisted to the front; everything else keeps its declared order.
        expect(Object.keys(fields)).toEqual(['image', 'id', 'duration', 'title2']);
    });

    it('asks the summarizer for the image URL and exact display scalars', () => {
        expect(SOURCE_SUMMARY_SYSTEM_PROMPT).toMatch(/ALWAYS include the row's IMAGE \/ photo URL/);
        expect(SOURCE_SUMMARY_SYSTEM_PROMPT).toMatch(/imageUrl, image, photo, thumbnail, uri, src/);
        expect(SOURCE_SUMMARY_SYSTEM_PROMPT).toMatch(/never round, re-unit or estimate a number/);
    });
});

// FIX-H2 (b) — the VERBATIM half: the source's data files ride on the spec from
// analyze (where the clone exists) to generate (where it does not).
describe('sourceDataFiles on the spec (FIX-H2)', () => {
    it('bounds the list to 5 files / 64 KiB and strips unsafe paths', () => {
        const many = Array.from({ length: 9 }, (_, i) => ({ path: `data/f${i}.json`, content: '{}' }));
        expect(boundSourceDataFiles(many)).toHaveLength(MAX_SOURCE_DATA_FILES);

        const fat = Array.from({ length: 4 }, (_, i) => ({
            path: `data/f${i}.json`,
            content: 'x'.repeat(30 * 1024),
        }));
        const bounded = boundSourceDataFiles(fat);
        expect(bounded.reduce((n, f) => n + f.content.length, 0)).toBeLessThanOrEqual(
            MAX_SOURCE_DATA_FILE_BYTES,
        );

        // These paths are joined onto /app/.source/ inside the sandbox.
        expect(
            boundSourceDataFiles([
                { path: '../../etc/passwd', content: 'x' },
                { path: '/abs/data.json', content: 'x' },
                { path: '', content: 'x' },
                { path: 'data/ok.json', content: '' },
                { path: 'data/keep.json', content: '{}' },
            ]),
        ).toEqual([{ path: 'abs/data.json', content: 'x' }, { path: 'data/keep.json', content: '{}' }]);
    });

    it('a historical spec with no sourceDataFiles key defaults to []', () => {
        const legacy = { sourceData: [], designPhilosophy: { itemColors: [] } } as unknown as ConversionSpec;
        expect(withPersistedSpecDefaults(legacy)?.sourceDataFiles).toEqual([]);
    });
});
