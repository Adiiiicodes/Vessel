// Prompt-builder tests — the generation base prompt + the resolved generation
// input (platform/scaffold/prompt). Deterministic; always run.

import { describe, it, expect } from 'vitest';
import type { ConversionSpec } from '../types.js';
import { buildConversionBasePrompt, resolveConversionGeneration } from '../prompt-builder.js';
import { promptNeedsDatabase } from '../../sandbox/pipeline.service.js';

function makeSpec(overrides: Partial<ConversionSpec>): ConversionSpec {
    return {
        direction: 'web-to-app',
        sourcePlatform: 'web',
        targetPlatform: 'mobile',
        targetScaffold: 'mobile',
        sourceStack: 'Next.js + Tailwind CSS (TypeScript)',
        purpose: 'A minimalist habit tracker.',
        audience: 'people building routines',
        keyScreens: ['Home', 'Stats'],
        screens: [],
        componentInventory: ['Streak card', 'Bottom nav'],
        notableFeatures: ['Daily streaks', 'Reminders'],
        designPhilosophy: {
            palette: ['#0A0A0A', '#FF7A00'],
            typography: 'Inter, 3-step scale',
            styleKeywords: ['minimal', 'rounded'],
            spacing: 'airy',
            tone: 'encouraging',
            primaryColor: '#FF7A00',
            textColor: '#0A0A0A',
            backgroundColor: '#FFFFFF',
            headerColor: null,
            itemLabelColor: null,
            chipColor: null,
            chipTextColor: null,
            itemColors: [],
            componentStyle: { card: null, chip: null, subtitle: null, shadow: null, typography: null },
        },
        sourceData: [],
        sourceDataFiles: [],
        notableCopy: [],
        needsData: false,
        sourceHasNoUi: false,
        userPrompt: null,
        notes: null,
        ...overrides,
    };
}

const MEALS_SOURCE_DATA: ConversionSpec['sourceData'] = [
    {
        name: 'categories',
        items: [
            { name: 'Italian', fields: { id: 'c1', color: '#f5428d' } },
            { name: 'Quick & Easy', fields: { id: 'c2', color: '#f54242' } },
        ],
    },
    {
        name: 'meals',
        items: [
            {
                name: 'Spaghetti with Tomato Sauce',
                fields: { categoryIds: 'c1, c2', duration: '20', affordability: 'affordable' },
            },
            { name: 'Toast Hawaii', fields: { categoryIds: 'c2', duration: '10' } },
        ],
    },
];

describe('buildConversionBasePrompt (web → app)', () => {
    const prompt = buildConversionBasePrompt(makeSpec({}));

    it('targets a React Native app and forbids code porting', () => {
        expect(prompt).toContain('React Native (Expo) mobile app');
        expect(prompt).toContain('Do NOT port or copy the source code');
    });

    it('includes purpose, audience, screens, features, components', () => {
        expect(prompt).toContain('A minimalist habit tracker.');
        expect(prompt).toContain('Primary audience: people building routines.');
        expect(prompt).toContain('- Home');
        expect(prompt).toContain('- Daily streaks');
        expect(prompt).toContain('- Streak card');
    });

    it('emits per-screen layout blocks when screens carry layout detail', () => {
        const p = buildConversionBasePrompt(
            makeSpec({ screens: [{ name: 'Home', layout: 'Hero on top, then a 3-card grid.' }] }),
        );
        expect(p).toContain('## Screens to recreate');
        expect(p).toContain('### Home');
        expect(p).toContain('Hero on top, then a 3-card grid.');
    });

    it('injects the exact palette and native adaptation guidance', () => {
        expect(prompt).toContain('#0A0A0A, #FF7A00');
        expect(prompt).toContain('expo-router');
        expect(prompt).toContain('AsyncStorage');
    });

    it('emits color roles and mobile-native completeness directives', () => {
        expect(prompt).toContain('primary / accent / CTA = #FF7A00');
        expect(prompt).toContain('SafeAreaView');
        expect(prompt).toContain('open directly into the tab navigator');
        expect(prompt).toContain('## Sample content');
        expect(prompt).toContain('## Mobile UI rules');
        expect(prompt).toContain('COMPACT pills');
        expect(prompt).toContain('SIGNED-IN demo user');
        expect(prompt).toContain('loading skeleton');
        expect(prompt).toContain('distinct, subject-appropriate image');
    });

    it('omits the data/accounts section when needsData is false', () => {
        expect(prompt).not.toContain('## Data & accounts');
    });
});

describe('buildConversionBasePrompt (app → web, data-driven)', () => {
    const spec = makeSpec({
        direction: 'app-to-web',
        sourcePlatform: 'mobile',
        targetPlatform: 'web',
        targetScaffold: 'web-db',
        sourceStack: 'Expo (React Native) (TypeScript)',
        needsData: true,
    });
    const prompt = buildConversionBasePrompt(spec);

    it('targets a website and includes web adaptation guidance', () => {
        expect(prompt).toContain('Recreate this product as a website');
        expect(prompt).toContain('responsive layout');
    });

    it('includes DB/auth directives that trigger the DB scaffold heuristic', () => {
        expect(prompt).toContain('## Data & accounts');
        expect(prompt).toMatch(/database/i);
        expect(prompt).toMatch(/authentication/i);
    });

    // Regression guardrails for the 48/42-scoring first production conversion.
    it('forbids inventing marketing sections the source does not have', () => {
        expect(prompt).toContain('Map pages 1:1 onto the source screens');
        expect(prompt).toMatch(/do NOT invent a marketing or landing page/);
        expect(prompt).toMatch(/testimonials/);
        expect(prompt).toMatch(/NOT a promo site/);
        expect(prompt).toMatch(/Keep the source's screen chrome and structure/);
    });

    it('requires header nav to every screen, including drawer-only ones', () => {
        expect(prompt).toMatch(/site header present on EVERY page navigates to EVERY screen/);
        expect(prompt).toMatch(/drawer, side menu or overflow menu/);
        expect(prompt).toMatch(/favorites/i);
        expect(prompt).toMatch(/No listed screen may be unreachable/);
    });

    // P2 run-006 C5' — run-005 shipped the browser's default outline (near-black
    // on a dark header) on the header/nav links specifically, even though tiles
    // and cards already had a working custom focus ring.
    it('requires a custom focus-visible ring on the header/nav links specifically', () => {
        expect(prompt).toMatch(/Every header\/nav link MUST show a visible custom focus ring/);
        expect(prompt).toContain('focus-visible:ring-2');
        expect(prompt).toMatch(/Do not rely on the browser's default outline/);
    });

    it('requires the complete source dataset, not a subset', () => {
        expect(prompt).toMatch(/Carry the COMPLETE source dataset/);
        expect(prompt).toMatch(/count them and name them exactly/);
        expect(prompt).toMatch(/Never ship a representative subset/);
    });

    it('requires hover / focus-visible / active states', () => {
        expect(prompt).toMatch(/hover, focus-visible and active states/);
        expect(prompt).toMatch(/Never remove focus outlines/);
    });

    it('keeps the DB instructions consistent with the scaffold pattern', () => {
        expect(prompt).toMatch(/SEED the database with the source's complete dataset/);
        expect(prompt).toContain("`export const dynamic = 'force-dynamic'`");
        expect(prompt).toMatch(/never at module top level or during the build/);
        expect(prompt).toMatch(/degrade to an empty\/skeleton state rather than a 500/);
        // A fallback must not read as permission to skip the database.
        expect(prompt).toMatch(/never a substitute for wiring it up/);
    });

    it('leaves the mobile branch untouched', () => {
        const mobile = buildConversionBasePrompt(makeSpec({}));
        expect(mobile).toContain('expo-router');
        expect(mobile).not.toContain('Map pages 1:1 onto the source screens');
        expect(mobile).not.toContain('persistent site header');
        expect(mobile).not.toContain('## Web UI rules');
    });
});

// FIX-I2 — run-003 (app→web) scored 70/78 with three per-item/layout defects the
// spec ALREADY carried the right data for: the model derived gradients from the
// exact hexes, ignored itemColors.textColor and left labels white, and emitted
// `sm:grid-cols-2` (one column at the 390px width the source lays out 2-up at).
describe('web UI rules (FIX-I2 per-item colour + layout prohibitions)', () => {
    const webPrompt = buildConversionBasePrompt(
        makeSpec({
            direction: 'app-to-web',
            sourcePlatform: 'mobile',
            targetPlatform: 'web',
            targetScaffold: 'web',
            sourceStack: 'Expo (React Native)',
        }),
    );

    it('emits the web UI rules section for a web target', () => {
        expect(webPrompt).toContain('## Web UI rules');
    });

    it('forbids deriving a gradient from the exact colors', () => {
        expect(webPrompt).toMatch(/Paint every color listed above as a FLAT, SOLID value/);
        expect(webPrompt).toMatch(/do NOT write a helper that turns one color into a gradient pair/);
        expect(webPrompt).toContain('never `linear-gradient(...)`');
        expect(webPrompt).toContain('bg-gradient-to-*');
    });

    it('requires the per-item label text color to actually bind', () => {
        expect(webPrompt).toMatch(/that item's label MUST render in it/);
        expect(webPrompt).toMatch(/Set the tile background and its label color TOGETHER/);
        expect(webPrompt).toMatch(/`text-white` \/ `text-black` utility must never override it/);
    });

    it('pins grid density to the BASE (unprefixed) breakpoint', () => {
        expect(webPrompt).toMatch(/Grid density is set at the BASE \(mobile-first\) breakpoint/);
        expect(webPrompt).toContain('`grid-cols-2`');
        expect(webPrompt).toContain('NOT `sm:grid-cols-2` or `md:grid-cols-2`');
        expect(webPrompt).toMatch(/use responsive prefixes only to ADD/);
    });

    it('requires a real per-page title', () => {
        expect(webPrompt).toMatch(/Every page\/route sets a real, specific <title>/);
    });

    // Regression: `useState(() => loadFavorites())` read localStorage in the state
    // initializer, so SSR rendered empty and the client rendered non-empty — a
    // hydration mismatch on /favorites and a detail star stuck showing the wrong
    // state. Web-only: mobile has no localStorage / hydration boundary.
    it('requires client-side storage to be read after mount, not in a useState initializer', () => {
        expect(webPrompt).toMatch(/read that storage inside a `useEffect` AFTER mount/);
        expect(webPrompt).toMatch(/never inside a `useState` initializer or during the first render/);
        expect(webPrompt).toMatch(/gate any UI whose content depends on it behind a `mounted` flag/);
    });
});

describe('buildConversionBasePrompt edge cases', () => {
    it('uses a color-fallback line when the palette is empty', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ designPhilosophy: { palette: [], typography: null, styleKeywords: [], spacing: null, tone: null, primaryColor: null, textColor: null, backgroundColor: null, headerColor: null, itemLabelColor: null, chipColor: null, chipTextColor: null, itemColors: [], componentStyle: { card: null, chip: null, subtitle: null, shadow: null, typography: null } } }));
        expect(prompt).toContain("reproduce the source's colors faithfully");
    });

    // Regression: a global palette cannot express a hue per category, so the
    // converted meals site painted all 10 category tiles the same brown.
    it('emits per-item colors bound to their own items when the spec carries them', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    itemColors: [
                        { name: 'Italian', color: '#f5428d', textColor: null },
                        { name: 'Quick & Easy', color: '#f54242', textColor: null },
                    ],
                },
            }),
        );
        expect(prompt).toContain('Per-item colors — use these EXACT colors');
        expect(prompt).toContain('Italian = #f5428d');
        expect(prompt).toContain('Quick & Easy = #f54242');
        expect(prompt).toMatch(/bind each to ITS OWN item/);
        expect(prompt).toMatch(/do NOT substitute a palette color or reuse one color across items/);
        // No label colour in the source ⇒ no label clause and no label suffix.
        expect(prompt).not.toContain('label text');
    });

    // Regression: the meals source painted BLACK labels on every coloured category
    // tile; carrying only the tile hue let the conversion fall back to the global
    // text color, so the labels vanished into the tile.
    it('emits the per-item label text color when the source defines one', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    itemColors: [
                        { name: 'Italian', color: '#f5428d', textColor: '#000000' },
                        { name: 'Quick & Easy', color: '#f54242', textColor: null },
                    ],
                },
            }),
        );
        expect(prompt).toContain('Italian = #f5428d (label text #000000)');
        // The entry without a label colour keeps the plain form.
        expect(prompt).toContain('Quick & Easy = #f54242');
        expect(prompt).not.toContain('Quick & Easy = #f54242 (label');
        expect(prompt).toMatch(/where a label text color is given paint that item's own label in it/);
    });

    it('omits the per-item color line when the source has none', () => {
        expect(buildConversionBasePrompt(makeSpec({}))).not.toContain('Per-item colors');
    });

    // Regression: run-004 rendered white/dark-brown tile labels from a
    // WCAG-luminance `readableTextColor()` helper the model wrote itself, even
    // though the source paints a flat black label on every tile.
    it('bans contrast-computed labels and states the source default when itemColors are present', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    itemLabelColor: '#000000',
                    itemColors: [{ name: 'Italian', color: '#f5428d', textColor: null }],
                },
            }),
        );
        expect(prompt).toMatch(/NEVER compute a label\/text color from contrast, luminance/);
        expect(prompt).toMatch(/readableTextColor/);
        expect(prompt).toContain("source's own default instead: #000000");
    });

    it('falls back to plain black when itemColors are present but there is no shared default', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    itemColors: [{ name: 'Italian', color: '#f5428d', textColor: null }],
                },
            }),
        );
        expect(prompt).toMatch(/use the source default \(plain black\) rather than inventing one/);
    });

    it('omits the contrast-ban clause when there are no item colors at all', () => {
        expect(buildConversionBasePrompt(makeSpec({}))).not.toMatch(/readableTextColor/);
    });

    // Regression: the source's #e2b497 ingredient/step chips rendered exactly in
    // run-003 and vanished in run-004 — a global palette/primary color cannot
    // express a small accent reserved for tag/chip/badge UI.
    it('emits the exact chip/tag/badge color when the spec carries one', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    chipColor: '#e2b497',
                    chipTextColor: '#351401',
                },
            }),
        );
        expect(prompt).toContain('Chip / tag / badge / pill color');
        expect(prompt).toContain('background #e2b497, text #351401');
        expect(prompt).toMatch(/Do not substitute a palette color/);
    });

    it('omits the chip color line when the source has none', () => {
        expect(buildConversionBasePrompt(makeSpec({}))).not.toContain('Chip / tag / badge');
    });

    // Regression: the header collapsed into the body background
    // (`bg-background/80` reused for both) — the source used two distinct browns.
    it('emits a distinct header/nav chrome color role when the spec carries one', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: { ...makeSpec({}).designPhilosophy, headerColor: '#351401' },
            }),
        );
        expect(prompt).toContain('header/nav chrome = #351401');
        expect(prompt).toMatch(/never collapse the two into one shared token/);
    });

    // Regression: the converted "Meals" site INVENTED 18 recipes and matched only 2
    // of the 10 source titles. The generating model only ever sees this prompt, so
    // the source's rows have to be in it verbatim or they get made up.
    it('emits the source dataset for 1:1 reproduction when the spec carries one', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ sourceData: MEALS_SOURCE_DATA }));
        expect(prompt).toContain('## Source data to reproduce EXACTLY');
        // Collections, with their counts, and every item name spelled as the source does.
        expect(prompt).toContain('### categories (2)');
        expect(prompt).toContain('### meals (2)');
        expect(prompt).toContain('- Italian — id: c1; color: #f5428d');
        expect(prompt).toContain('- Spaghetti with Tomato Sauce — categoryIds: c1, c2; duration: 20; affordability: affordable');
        expect(prompt).toContain('- Toast Hawaii — categoryIds: c2; duration: 10');
        // 1:1, no invention, no padding, no dropping.
        expect(prompt).toMatch(/Reproduce every name\/title character-for-character/);
        expect(prompt).toMatch(/Invent nothing, rename nothing/);
        expect(prompt).toMatch(/MUST equal the count shown here/);
        // Many-to-many category links survive too (a meal in two categories).
        expect(prompt).toMatch(/appears under EVERY one of them/);
        expect(prompt).toMatch(/a category lists EVERY item that names it/);
        // The mobile "seed rich, REALISTIC sample data" section is redirected at it,
        // so the two sections can't be read as licence to invent a catalogue.
        expect(prompt).toMatch(/The seed module's content IS the source data listed above/);
    });

    it('omits the source-data section entirely when the spec carries no data', () => {
        const prompt = buildConversionBasePrompt(makeSpec({}));
        expect(prompt).not.toContain('## Source data to reproduce EXACTLY');
        expect(prompt).not.toContain('Source data');
    });

    // P2 run-006 P4' — dietary-boolean badges rendered from fields the digest
    // never carries (they were dropped upstream by dropDeadFields /
    // dropNeverRenderedFields); the prompt must forbid inventing UI for anything
    // not listed here, not just rely on the fields being absent.
    it('forbids rendering UI for a field the digest omits', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ sourceData: MEALS_SOURCE_DATA }));
        expect(prompt).toMatch(/only fields allowed to become UI/);
        expect(prompt).toMatch(/never invent a badge, pill, label, icon or filter/);
        expect(prompt).toMatch(/a fabrication, not a\s*reproduction/);
    });

    // A spec replayed from the conversion_spec JSONB column can predate sourceData
    // (resume / re-generate reads the stored spec verbatim). Omit the section — do
    // NOT abort the generation on `undefined.length`.
    it('tolerates a persisted spec that has no sourceData key at all', () => {
        const legacy = makeSpec({});
        delete (legacy as { sourceData?: unknown }).sourceData;
        const prompt = buildConversionBasePrompt(legacy);
        expect(prompt).toContain('## Product purpose');
        expect(prompt).not.toContain('## Source data to reproduce EXACTLY');
    });

    // Regression: the source's category grid was 2-up at 390px and the conversion
    // collapsed it to one column, halving what fits on the first screen.
    it('requires the source phone-width grid density in the mobile UI rules', () => {
        const prompt = buildConversionBasePrompt(makeSpec({}));
        expect(prompt).toContain('## Mobile UI rules');
        expect(prompt).toMatch(/MATCH THE GRID DENSITY the source shows at phone width/);
        expect(prompt).toMatch(/if the source lays out N columns there, render N columns/);
        expect(prompt).toMatch(/do NOT collapse a 2-up grid of category\/product\/recipe cards into a single column/);
    });

    it('adds a no-UI design instruction when the source has no UI', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ sourceHasNoUi: true }));
        expect(prompt).toContain('no existing UI to copy');
    });

    it('appends user instructions when present', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ userPrompt: 'add a dark mode toggle' }));
        expect(prompt).toContain('## Additional user instructions');
        expect(prompt).toContain('add a dark mode toggle');
    });
});

// P2 run-006 P3' — run-004 and run-005 both shipped a plausible-looking but
// non-compliant card/chip pair despite the palette already being correct. This
// section states the literal per-component contract as MUST-copy values instead
// of folding it into the prose design guidance, which was proven insufficient.
describe('component contract (P3\')', () => {
    const specWithContract = makeSpec({
        designPhilosophy: {
            ...makeSpec({}).designPhilosophy,
            componentStyle: {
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
                shadow: {
                    offsetX: null,
                    offsetY: null,
                    blurPx: null,
                    color: null,
                    hard: false,
                    raw: 'rgba(0,0,0,0.41) 0 10px 15px',
                },
                typography: {
                    headingFamily: 'Gotham Rounded',
                    bodyFamily: 'Gotham SSm',
                    weightPattern: 'condensed bold uppercase headings',
                    substitute: 'Poppins',
                },
            },
        },
    });

    it('emits the section header and card facts as MUST-copy, not a suggestion', () => {
        const prompt = buildConversionBasePrompt(specWithContract);
        expect(prompt).toContain('## Component contract — copy these EXACT values');
        expect(prompt).toMatch(/Card component .*copy exactly, this is a fixed spec, not a starting point/);
        expect(prompt).toContain('background #ffffff');
        expect(prompt).toContain('title text color #111111');
        expect(prompt).toContain('title center-aligned');
        expect(prompt).toContain('title bold');
        expect(prompt).toMatch(/meta\/subtitle row rendered UPPERCASE IN CODE/);
        expect(prompt).toMatch(/image stacked ABOVE the content as a vertical card/);
    });

    it('bans inverting the chip background/text pair and states the radius', () => {
        const prompt = buildConversionBasePrompt(specWithContract);
        expect(prompt).toContain('Chip / tag / badge / pill component');
        expect(prompt).toContain('background #e2b497');
        expect(prompt).toContain('text #351401');
        expect(prompt).toContain('6px corner radius');
        expect(prompt).toMatch(/NEVER invert this background\/text pair/);
    });

    it('states the subtitle underline rule and the soft shadow verbatim', () => {
        const prompt = buildConversionBasePrompt(specWithContract);
        expect(prompt).toContain('Subtitle / section-label component');
        expect(prompt).toContain('color #e2b497');
        expect(prompt).toContain('center-aligned');
        expect(prompt).toMatch(/a ~2px underline rule drawn beneath it/);
        expect(prompt).toContain('box-shadow: rgba(0,0,0,0.41) 0 10px 15px');
        expect(prompt).toMatch(/apply this exact shadow to every tile AND card/);
    });

    // Regression: two consecutive production conversions of a subject with a
    // signature hard-offset (neubrutalist) shadow shipped `box-shadow: none` or
    // a generic soft/blurred shadow — the free-text shadow field was read as a
    // style to approximate, not a literal spec to copy.
    it('states a HARD offset shadow distinctly from a soft one, with its numeric facts', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    componentStyle: {
                        card: null,
                        chip: null,
                        subtitle: null,
                        shadow: { offsetX: 4, offsetY: 4, blurPx: 0, color: '#776EFB', hard: true, raw: null },
                        typography: null,
                    },
                },
            }),
        );
        expect(prompt).toMatch(/HARD, solid, NON-BLURRED offset shadow/);
        expect(prompt).toContain('offset 4px/4px');
        expect(prompt).toContain('blur 0px');
        expect(prompt).toContain('color #776EFB');
        expect(prompt).toContain('box-shadow: 4px 4px 0px #776EFB');
        expect(prompt).toMatch(/soft\/blurred shadow, or `box-shadow: none`, is the exact miss to avoid/);
    });

    // Regression (Train #24): a production conversion carried this exact
    // contract (family + substitute both populated) all the way to the prompt
    // and still shipped Tailwind's default system-ui stack — naming a
    // substitute in prose gave the model nothing MECHANICAL to do. This also
    // must never point the model at `next/font/google` / a Google Fonts name:
    // the build sandbox has no network access to fetch one.
    it('states the typography pairing as NON-NEGOTIABLE with a websafe substitute and mobile wiring', () => {
        const prompt = buildConversionBasePrompt(specWithContract);
        expect(prompt).toContain('Typography pairing (NON-NEGOTIABLE)');
        expect(prompt).toContain('headings in Gotham Rounded');
        expect(prompt).toContain('body text in Gotham SSm');
        expect(prompt).toContain('condensed bold uppercase headings');
        expect(prompt).toMatch(/approximate it with Poppins or an equivalent OS-installed WEBSAFE font/);
        expect(prompt).toMatch(/do not fall back to a system-ui\/Tailwind default stack/);
        // mobile (this spec's targetPlatform) — theme tokens, never a font fetch.
        expect(prompt).toMatch(/shared theme\/typography tokens file/);
        expect(prompt).toMatch(/never reach for `expo-font`\/`@expo-google-fonts\/\*`/);
        expect(prompt).toMatch(/NO network access/);
    });

    it('gives web-specific wiring (tailwind.config.ts, next\\/font\\/google forbidden) for a web target', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                targetPlatform: 'web',
                targetScaffold: 'web',
                designPhilosophy: specWithContract.designPhilosophy,
            }),
        );
        expect(prompt).toMatch(/add `fontFamily: \{ heading: \[\.\.\.\], body: \[\.\.\.\] \}` to `tailwind\.config\.ts`/);
        expect(prompt).toMatch(/font-heading.\/.font-body. to the actual heading and body elements/);
        expect(prompt).toMatch(/never reach for `next\/font\/google`/);
        expect(prompt).toMatch(/NO network access/);
    });

    it('states the plain family facts without a substitute clause when none is given', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    componentStyle: {
                        card: null,
                        chip: null,
                        subtitle: null,
                        shadow: null,
                        typography: {
                            headingFamily: 'Helvetica Neue',
                            bodyFamily: 'Helvetica Neue',
                            weightPattern: null,
                            substitute: null,
                        },
                    },
                },
            }),
        );
        expect(prompt).toContain('Typography pairing (NON-NEGOTIABLE)');
        expect(prompt).toContain('headings in Helvetica Neue');
        expect(prompt).not.toContain('approximate it with');
        expect(prompt).not.toContain('WEBSAFE');
    });

    it('omits the typography line when the spec carries no typography contract', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    componentStyle: {
                        card: null,
                        chip: { backgroundColor: '#e2b497', textColor: '#351401', radiusPx: 6 },
                        subtitle: null,
                        shadow: null,
                        typography: null,
                    },
                },
            }),
        );
        expect(prompt).not.toContain('Typography pairing');
    });

    it('flags a horizontal card layout as explicitly, not just omits vertical', () => {
        const prompt = buildConversionBasePrompt(
            makeSpec({
                designPhilosophy: {
                    ...makeSpec({}).designPhilosophy,
                    componentStyle: {
                        card: {
                            backgroundColor: null,
                            titleColor: null,
                            titleAlign: null,
                            titleBold: false,
                            metaUppercase: false,
                            verticalLayout: false,
                        },
                        chip: null,
                        subtitle: null,
                        shadow: null,
                        typography: null,
                    },
                },
            }),
        );
        expect(prompt).toMatch(/image placed BESIDE the content as a horizontal row — never a stacked vertical card/);
    });

    it('omits the section entirely when the spec carries no component-style facts', () => {
        const prompt = buildConversionBasePrompt(makeSpec({}));
        expect(prompt).not.toContain('## Component contract');
    });

    // A spec replayed from the conversion_spec JSONB column can predate this
    // field entirely (resume / re-generate reads the stored spec verbatim).
    it('tolerates a persisted spec with no componentStyle key at all', () => {
        const legacy = makeSpec({});
        delete (legacy.designPhilosophy as { componentStyle?: unknown }).componentStyle;
        const prompt = buildConversionBasePrompt(legacy);
        expect(prompt).toContain('## Product purpose');
        expect(prompt).not.toContain('## Component contract');
    });

    it('reinforces literal component-contract compliance in the Web UI rules', () => {
        const webSpec = makeSpec({
            direction: 'app-to-web',
            sourcePlatform: 'mobile',
            targetPlatform: 'web',
            targetScaffold: 'web',
            sourceStack: 'Expo (React Native)',
            designPhilosophy: specWithContract.designPhilosophy,
        });
        const prompt = buildConversionBasePrompt(webSpec);
        expect(prompt).toMatch(/those values are literal — copy them into the actual rendered className\/style/);
        expect(prompt).toMatch(/Keyboard focus must always be visible on EVERY interactive element/);
    });
});

describe('web guardrails do not disturb scaffold routing', () => {
    const webSpec = (needsData: boolean): ConversionSpec =>
        makeSpec({
            direction: 'app-to-web',
            sourcePlatform: 'mobile',
            targetPlatform: 'web',
            targetScaffold: needsData ? 'web-db' : 'web',
            sourceStack: 'Expo (React Native)',
            needsData,
        });

    // The guardrail text is prose that flows through pipeline.service's
    // promptNeedsDatabase heuristic. An early draft said "a persistent site
    // header", which matched /persist(ent)?/ and silently staged web-crud-db for
    // every non-data-driven app→web conversion. Keep the wording DB-word-free.
    it('a non-data-driven web conversion still reads as needing no database', () => {
        expect(promptNeedsDatabase(buildConversionBasePrompt(webSpec(false)))).toBe(false);
    });

    it('a data-driven web conversion still reads as needing a database', () => {
        expect(promptNeedsDatabase(buildConversionBasePrompt(webSpec(true)))).toBe(true);
    });

    // The FIX-I2 web UI rules are emitted for EVERY web conversion, so they are
    // held to the same DB-word-free bar as the guardrails above.
    it('the web UI rules do not flip a non-data-driven conversion onto the DB scaffold', () => {
        const prompt = buildConversionBasePrompt(webSpec(false));
        expect(prompt).toContain('## Web UI rules');
        expect(promptNeedsDatabase(prompt)).toBe(false);
    });

    // The source-data digest is emitted for EVERY conversion, so its wording is
    // held to the same DB-word-free bar as the guardrails above.
    it('the source-data section does not flip a non-data-driven conversion onto the DB scaffold', () => {
        const spec = { ...webSpec(false), sourceData: MEALS_SOURCE_DATA };
        expect(buildConversionBasePrompt(spec)).toContain('## Source data to reproduce EXACTLY');
        expect(promptNeedsDatabase(buildConversionBasePrompt(spec))).toBe(false);
    });

    // Same bar for the ## Language section, which is emitted for EVERY conversion.
    it('the language section does not flip a non-data-driven conversion onto the DB scaffold', () => {
        const prompt = buildConversionBasePrompt(webSpec(false));
        expect(prompt).toContain('## Language');
        expect(promptNeedsDatabase(prompt)).toBe(false);
    });
});

// Everything this platform writes on a server is TypeScript. A conversion always
// lands on one of our own all-TypeScript templates, but the source repo sits
// right there in `.source/` and can be a JavaScript project — "recreate this
// product" is exactly the instruction under which a model copies its file
// extensions across. See sandbox/ts-only-gate.ts.
describe('buildConversionBasePrompt — server code is TypeScript', () => {
    for (const target of ['mobile', 'web'] as const) {
        it(`states the rule for a ${target} target`, () => {
            const prompt = buildConversionBasePrompt(
                makeSpec(
                    target === 'web'
                        ? { direction: 'app-to-web', sourcePlatform: 'mobile', targetPlatform: 'web', targetScaffold: 'web' }
                        : {},
                ),
            );
            expect(prompt).toContain('## Language');
            expect(prompt).toMatch(/runs on a server.*must be a typed `\.ts` file/s);
            expect(prompt).toMatch(/regardless of what the source product was written in/);
            // Not read as absolute — build/tool configs stay JavaScript.
            expect(prompt).toContain('*.config.js');
        });
    }
});

describe('resolveConversionGeneration', () => {
    it('maps a web-to-app spec to the mobile engine + scaffold', () => {
        const out = resolveConversionGeneration(makeSpec({}));
        expect(out.platform).toBe('mobile');
        expect(out.scaffold).toBe('mobile');
        expect(out.prompt).toContain('React Native (Expo) mobile app');
    });

    it('maps an app-to-web data-driven spec to web + web-db', () => {
        const out = resolveConversionGeneration(
            makeSpec({ direction: 'app-to-web', sourcePlatform: 'mobile', targetPlatform: 'web', targetScaffold: 'web-db', needsData: true }),
        );
        expect(out.platform).toBe('web');
        expect(out.scaffold).toBe('web-db');
    });
});

// FIX-H2 (b) — the bounded digest can carry WHICH rows exist but never their
// bodies, so run-003 reproduced all 10 source meal titles and then re-imagined
// every one (wrong durations, zero ingredient/step matches, imageUrl '' on all
// 10). The pipeline now stages the source's own data files into `.source/`; this
// section is what tells the agent they are there and what to do with them.
describe('source data files staged in the workspace', () => {
    const FILES: ConversionSpec['sourceDataFiles'] = [
        { path: 'data/dummy-data.js', content: 'export const MEALS = []' },
        { path: 'src/models/meal.js', content: 'class Meal {}' },
    ];

    it('names every staged file at its .source/ path', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ sourceDataFiles: FILES }));
        expect(prompt).toContain("## The source's own data files (in this workspace)");
        expect(prompt).toContain('- .source/data/dummy-data.js');
        expect(prompt).toContain('- .source/src/models/meal.js');
    });

    it('demands a VERBATIM transform — every field, every image URL', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ sourceDataFiles: FILES }));
        expect(prompt).toMatch(/transform their contents into this build's seed\/data layer VERBATIM/);
        expect(prompt).toMatch(/every item, every field, every image URL/);
        expect(prompt).toMatch(/real remote image URLs \(never a placeholder/);
        expect(prompt).toMatch(/if a row has 9 ingredients, yours has the SAME 9/);
        expect(prompt).toMatch(/Invent nothing and summarize nothing/);
    });

    it('marks .source as read-only reference excluded from the delivered build', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ sourceDataFiles: FILES }));
        expect(prompt).toMatch(/READ-ONLY REFERENCE MATERIAL and is excluded from the delivered build/);
        expect(prompt).toMatch(/never import from it at runtime, never ship it, and never edit it/);
    });

    it('omits the section entirely when nothing was staged', () => {
        const prompt = buildConversionBasePrompt(makeSpec({}));
        expect(prompt).not.toContain("## The source's own data files");
        expect(prompt).not.toContain('.source/');
    });

    // Same replay hazard as sourceData: a spec persisted before this field exists
    // must omit the section, never abort the generation on `undefined.length`.
    it('tolerates a persisted spec with no sourceDataFiles key at all', () => {
        const legacy = makeSpec({});
        delete (legacy as { sourceDataFiles?: unknown }).sourceDataFiles;
        expect(buildConversionBasePrompt(legacy)).toContain('## Product purpose');
        expect(resolveConversionGeneration(legacy).sourceDataFiles).toEqual([]);
    });

    it('resolveConversionGeneration hands the files to the pipeline for staging', () => {
        const out = resolveConversionGeneration(makeSpec({ sourceDataFiles: FILES }));
        expect(out.sourceDataFiles).toEqual(FILES);
    });

    // Emitted for EVERY conversion ⇒ same DB-word-free bar as the other sections.
    it('does not flip a non-data-driven conversion onto the DB scaffold', () => {
        const spec = makeSpec({
            direction: 'app-to-web',
            sourcePlatform: 'mobile',
            targetPlatform: 'web',
            targetScaffold: 'web',
            sourceStack: 'Expo (React Native)',
            needsData: false,
            sourceDataFiles: FILES,
        });
        expect(buildConversionBasePrompt(spec)).toContain('- .source/data/dummy-data.js');
        expect(promptNeedsDatabase(buildConversionBasePrompt(spec))).toBe(false);
    });
});

// run-008 B1 (the dominant run-007 finding) — the app-seed step ran in 71ms and
// left every collection at 0 rows (workshops/venues/sponsors/schedule) because
// the source's real catalogue lives behind a dead/remote API the analyzer could
// never reach, so `sourceData` came back empty even though the app IS
// data-driven (`needsData: true`). The prior "SEED the database with the
// source's complete dataset" instruction was correct but silent about WHAT to
// seed when there is no dataset to point at — this is the explicit fallback.
describe('seed-synthesis instruction when needsData but no sourceData was extracted (run-008 B1)', () => {
    const dataDrivenNoRows = (): ConversionSpec =>
        makeSpec({
            direction: 'app-to-web',
            sourcePlatform: 'mobile',
            targetPlatform: 'web',
            targetScaffold: 'web-db',
            sourceStack: 'Expo (React Native)',
            needsData: true,
            sourceData: [],
        });

    it('demands a synthesized seed when the digest is empty', () => {
        const prompt = buildConversionBasePrompt(dataDrivenNoRows());
        expect(prompt).toContain('## Data & accounts');
        expect(prompt).toMatch(/NO static catalogue could be extracted from the source/);
        expect(prompt).toMatch(/live\/remote API that could not be read during analysis/);
        expect(prompt).toMatch(/you MUST still write `app\/seed\/route\.ts`/);
        expect(prompt).toMatch(/never fewer than 3-5 rows per collection, never a\s*literal 0/);
        expect(prompt).toMatch(/A seed that runs, returns 200, and leaves every table at 0 rows is a\s*FAILED conversion/);
        expect(prompt).toMatch(/do not ship a\s*"coming soon" \/ "no items to show yet" empty state/);
    });

    it('omits the synthesis clause when the spec already carries real source data', () => {
        const withRows: ConversionSpec = { ...dataDrivenNoRows(), sourceData: MEALS_SOURCE_DATA };
        const prompt = buildConversionBasePrompt(withRows);
        expect(prompt).toContain('## Data & accounts');
        expect(prompt).not.toMatch(/NO static catalogue could be extracted/);
    });

    it('omits the synthesis clause entirely when the conversion does not need data', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ needsData: false, sourceData: [] }));
        expect(prompt).not.toContain('## Data & accounts');
        expect(prompt).not.toMatch(/NO static catalogue could be extracted/);
    });

    // The whole prompt still has to read as DB-word-free for the sections that
    // are emitted for every conversion — this clause lives INSIDE the already
    // DB-flagging "Data & accounts" section, so it does not need to duplicate
    // that discipline, but it must not appear when needsData is false.
    it('tolerates a persisted spec with no sourceData key at all (treated as empty)', () => {
        const legacy = dataDrivenNoRows();
        delete (legacy as { sourceData?: unknown }).sourceData;
        const prompt = buildConversionBasePrompt(legacy);
        expect(prompt).toMatch(/NO static catalogue could be extracted from the source/);
    });
});

// Fix 3 — persistent, always-rendered UI copy (a live banner, an empty-state
// message, a footer disclaimer) must be carried into the prompt as an explicit
// MUST-render list. A production app→web conversion dropped the source's
// ClosedBanner entirely — it read as "chrome to clean up" rather than
// load-bearing, always-visible copy the brief demanded.
describe('notable copy to render verbatim (Fix 3)', () => {
    const NOTABLE_COPY: ConversionSpec['notableCopy'] = [
        {
            label: 'ClosedBanner',
            text: 'Hey, this app is not being used in 2024; go to ChainReactConf.com to get all the details!',
            sourcePath: 'app/i18n/en.ts',
        },
        { label: 'Footer credit', text: 'Built with Ignite by Infinite Red', sourcePath: null },
    ];

    // Regression (Train #24): a production conversion carried the notable-copy
    // text into a plain `- Label: "text"` line, and — separately from the
    // extraction bug that produced wrong text in the first place — an inline
    // quoted string is easy to read as a description to restate rather than a
    // byte sequence to reproduce. Each item is now a fenced literal block.
    it('renders every item as a fenced, MUST-render, verbatim instruction', () => {
        const prompt = buildConversionBasePrompt(makeSpec({ notableCopy: NOTABLE_COPY }));
        expect(prompt).toContain('## Notable copy to render verbatim');
        expect(prompt).toContain('### ClosedBanner');
        expect(prompt).toContain(
            '```\nHey, this app is not being used in 2024; go to ChainReactConf.com to get all the details!\n```',
        );
        expect(prompt).toContain('### Footer credit');
        expect(prompt).toContain('```\nBuilt with Ignite by Infinite Red\n```');
        expect(prompt).toMatch(/persistent, ALWAYS-rendered UI copy in the source/);
        expect(prompt).toMatch(/render it EXACTLY, character for character/);
        expect(prompt).toMatch(/do NOT soften, shorten, translate, paraphrase, or drop it/);
        expect(prompt).toMatch(/that judgment isn't yours to make/);
        expect(prompt).toMatch(/byte sequence to copy, not a\s+description to restate/);
        // sourcePath is traceability metadata on the spec, not prompt content.
        expect(prompt).not.toContain('app/i18n/en.ts');
    });

    it('omits the section entirely when the spec carries no notable copy', () => {
        const prompt = buildConversionBasePrompt(makeSpec({}));
        expect(prompt).not.toContain('## Notable copy to render verbatim');
    });

    // Same replay hazard as sourceData/sourceDataFiles: a spec persisted before
    // this field existed must omit the section, never abort on `undefined.length`.
    it('tolerates a persisted spec with no notableCopy key at all', () => {
        const legacy = makeSpec({});
        delete (legacy as { notableCopy?: unknown }).notableCopy;
        const prompt = buildConversionBasePrompt(legacy);
        expect(prompt).toContain('## Product purpose');
        expect(prompt).not.toContain('## Notable copy to render verbatim');
    });
});
