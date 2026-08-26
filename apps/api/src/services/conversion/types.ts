// Conversion domain types — the structured "ConversionSpec" that drives a
// web↔app regeneration, plus the LLM deps + generation-input shapes.
//
// A ConversionSpec is a stack-agnostic BRIEF of a source product (its purpose +
// design philosophy + screens + features) together with the resolved conversion
// direction and target platform. It is injected into a generation system prompt
// so Astra rebuilds the same product natively in the OTHER stack (a website →
// React Native/Expo app, or an app → website), preserving purpose + design.

import type { RecordedUsage, UsageLogger } from '../generation/openrouter.client.js';
import type { SampledFile } from '../ingestion/design-sampler.js';
import type { AnalysisResult } from '../ingestion/types.js';

/** Which way the conversion runs. */
export type ConversionDirection = 'web-to-app' | 'app-to-web';

/** The Astra platform of the source / target (mirrors controller AstraPlatform). */
export type ConversionPlatform = 'web' | 'mobile';

/** Which starter scaffold the target regeneration should stage. */
export type ConversionScaffold = 'web' | 'web-db' | 'mobile';

/** One key screen with a description of its actual layout / sections / content. */
export interface ScreenSpec {
    /** Screen name, e.g. "Home", "Recipe detail". */
    name: string;
    /** The screen's sections top-to-bottom, key components, and representative
     *  content — enough for the target to rebuild the layout faithfully. */
    layout: string;
}

/**
 * One named entity in the source that carries its OWN color — a category tile, a
 * tag, a status chip. A global palette cannot express these: the meals app that
 * regressed defines 10 distinct category hexes in a data file, and a conversion
 * that only carried the palette rendered all 10 tiles the same brown.
 */
export interface ItemColor {
    /** The item / category / tag name exactly as the source labels it. */
    name: string;
    /** That item's own color, as a hex/rgb/hsl token. */
    color: string;
    /**
     * The label / text color the source paints ON that item, or null when the
     * source sets none. The meals app drew BLACK labels on every coloured
     * category tile; carrying only the tile hue let the conversion fall back to
     * the global text color and lose that contrast pairing.
     */
    textColor: string | null;
}

/**
 * One row of the source's OWN catalogue, carried verbatim into the brief.
 *
 * A conversion is a greenfield rebuild: the model never sees the source repo, only
 * this spec. The first production conversion of a recipe site therefore INVENTED
 * its whole catalogue — 18 fabricated recipes, and only 2 of the source's 10 titles
 * matched — because the spec described the screens that render the data but never
 * carried the data itself. `itemColors` proved a digest DOES survive the round trip;
 * this is the same trick applied to the entity rows.
 */
export interface SourceDataItem {
    /** The item's title / name spelled EXACTLY as the source data file spells it. */
    name: string;
    /**
     * A few identifying fields per item (category, price, duration, the ids that
     * link it to its categories …), stringified so the digest stays flat and
     * JSONB-safe regardless of the source's own value types.
     */
    fields: Record<string, string>;
}

/** One collection / entity from the source's data files, e.g. "meals", "categories". */
export interface SourceDataCollection {
    /** The collection / entity name as the source names it. */
    name: string;
    items: SourceDataItem[];
}

/**
 * One of the source's own DATA files, carried VERBATIM into the workspace.
 *
 * The `sourceData` digest above is bounded on both item count and bytes because
 * it shares the generation prompt with everything else, so it can only ever carry
 * a row's name and a handful of fields. Run-003 proved that is not enough: it
 * reproduced all 10 source meal titles and then re-imagined every BODY — wrong
 * durations, zero matching ingredients or steps — and shipped an empty imageUrl
 * on every row. Full bodies cannot fit a prompt digest, so the files themselves
 * are staged into the workspace at `.source/<original path>` and the agent is
 * told to transform them. Bounded (≤5 files, ≤64 KiB total) and persisted inside
 * `conversion_spec`, which is the only thing that survives analyze → generate.
 */
export interface SourceDataFile {
    /** Repo-relative POSIX path in the SOURCE repo (no leading slash). */
    path: string;
    /** UTF-8 contents, truncated to the per-file byte cap. */
    content: string;
}

/** Horizontal alignment as read off a source component. */
export type StyleAlign = 'left' | 'center' | 'right';

/**
 * Literal style facts for the source's primary list-item/CARD component (a
 * product, post, meal, or list-row card). Two consecutive production
 * conversions (run-004, run-005) shipped a plausible-looking but non-compliant
 * card — dark background instead of white, left-aligned title instead of
 * centered, non-uppercased meta row, and a horizontal-list layout instead of
 * the source's vertical stacked card — despite the palette already existing:
 * a global palette pins COLORS, not what one specific component looks like.
 */
export interface CardStyleContract {
    /** The card's own background color, or null when it matches the page background. */
    backgroundColor: string | null;
    /** Text color the card paints its title in, or null. */
    titleColor: string | null;
    /** How the card's title is aligned, or null when undetectable. */
    titleAlign: StyleAlign | null;
    /** True when the source renders the title in a bold weight. */
    titleBold: boolean;
    /** True when the source UPPERCASES a meta/subtitle row (e.g. "20m · SIMPLE · AFFORDABLE"). */
    metaUppercase: boolean;
    /**
     * True when the card stacks its image above its content (a vertical tile);
     * false when the image sits beside the content (a horizontal list row).
     * Null when undetectable.
     */
    verticalLayout: boolean | null;
}

/** Literal style facts for the source's primary chip/tag/badge/pill component. */
export interface ChipStyleContract {
    backgroundColor: string | null;
    textColor: string | null;
    /** Corner radius in pixels, or null when undetectable. */
    radiusPx: number | null;
}

/** Literal style facts for a secondary heading / section label (e.g. "Ingredients"). */
export interface SubtitleStyleContract {
    color: string | null;
    align: StyleAlign | null;
    /** True when the source draws a rule/underline beneath the label. */
    underline: boolean;
}

/**
 * Literal elevation facts for the source's tile/card shadow — STYLE, not just
 * presence. Two consecutive production app→web conversions of the same subject
 * (a source with a signature solid, non-blurred "hard offset" shadow behind its
 * cards/buttons — a neubrutalist "duotone stacked card" look) both shipped
 * `box-shadow: none` or, at best, a generic soft/blurred elevation shadow: a
 * free-text CSS string was read as a style to approximate, not a spec to copy.
 * `hard` is the one fact that most changes what gets rendered: true means a
 * solid offset block with ~0 blur (render it as a hard box-shadow or an
 * equivalent offset pseudo-element), false means an ordinary blurred drop
 * shadow. Any numeric field the summarizer could not read stays null.
 */
export interface ShadowStyleContract {
    /** Horizontal offset in px, or null when undetectable. */
    offsetX: number | null;
    /** Vertical offset in px, or null when undetectable. */
    offsetY: number | null;
    /** Blur radius in px — at/near 0 for a hard/neubrutalist shadow, or null. */
    blurPx: number | null;
    /** Shadow color, as a hex/rgb/hsl token, or null. */
    color: string | null;
    /**
     * True when the source renders a solid, NON-BLURRED "hard offset" shadow
     * (a flat block offset behind the element) rather than a soft/blurred
     * elevation shadow. Defaults to false — most sources use an ordinary
     * shadow, and a false positive here would wrongly forbid blur.
     */
    hard: boolean;
    /** The literal CSS `box-shadow` value as read off the source, when available. */
    raw: string | null;
}

/**
 * Literal typography facts for the source's heading/body pairing — WHICH font
 * families are actually used and how, not just "match the font families" left
 * as prose. A source with a distinctive custom pairing (e.g. two different
 * commercial font families, one for headings and one for body/labels) had both
 * collapse to the Tailwind default `ui-sans-serif, system-ui` stack in two
 * consecutive production conversions despite `designPhilosophy.typography`
 * already carrying a free-text description — the model read it as a hint, not
 * an instruction to load an actual webfont.
 */
export interface TypographyStyleContract {
    /** Heading font family / classification (e.g. "Gotham Rounded", "condensed bold sans"), or null. */
    headingFamily: string | null;
    /** Body font family / classification, or null. */
    bodyFamily: string | null;
    /** The weight/case pattern actually used (e.g. "condensed bold uppercase headings"), or null. */
    weightPattern: string | null;
    /**
     * A free, OS-installed WEBSAFE substitute to approximate the exact family
     * when it is commercial/unavailable (e.g. a condensed bold sans → "Arial
     * Narrow"), or null when the source's own family is already websafe. NOT a
     * Google Fonts name: the build sandbox this feeds has no network access to
     * fetch one (see prompt-builder's typographyContractLine), so a name that
     * can only be loaded from a CDN is worse than no substitute at all.
     */
    substitute: string | null;
}

/**
 * Per-component-role style facts, read directly off the source's rendered UI —
 * not inferred from the global palette. Emitted as an explicit MUST-copy
 * contract in the generation prompt (see prompt-builder's componentContractSection)
 * rather than folded into prose guidance, because prose guidance alone was
 * proven insufficient: two consecutive runs interpreted the existing palette
 * fields as taste, not as a copy instruction. Any role the summarizer could not
 * pin stays null and the prompt falls back to the existing color-role guidance.
 */
export interface ComponentStyleContract {
    /** The primary list-item/card component, or null. */
    card: CardStyleContract | null;
    /** The primary chip/tag/badge/pill component, or null. */
    chip: ChipStyleContract | null;
    /** A secondary heading/section-label component, or null. */
    subtitle: SubtitleStyleContract | null;
    /** Elevation the source applies to its tiles/cards, or null. */
    shadow: ShadowStyleContract | null;
    /** The source's heading/body typography pairing, or null. */
    typography: TypographyStyleContract | null;
}

/** One item of persistent, always-rendered UI copy carried VERBATIM (a banner,
 *  an empty-state message, a footer disclaimer) — see ConversionSpec.notableCopy. */
export interface NotableCopyItem {
    /** Short label for what this is, e.g. "ClosedBanner", "Footer credit". */
    label: string;
    /** The exact copy, spelled out verbatim including any embedded link text. */
    text: string;
    /**
     * Repo-relative path of the source file this copy was actually read from
     * (e.g. `app/i18n/en.ts`), or null when the summarizer could not point at
     * one. Traceability only — never rendered into the generation prompt (an
     * internal source-repo path would be noise to the generator). Without it,
     * diagnosing a wrong extraction means re-cloning the source repo by hand;
     * a production run's paraphrased-and-wrong-domain banner text would have
     * been traceable to `app/i18n/en.ts` in one query instead of a manual clone.
     */
    sourcePath: string | null;
}

/** The design language to preserve across the conversion. */
export interface DesignPhilosophy {
    /** Exact color values pulled from theme/tailwind/CSS vars (hex/rgb/hsl). */
    palette: string[];
    /** Font families / type-scale notes, or null when undetectable. */
    typography: string | null;
    /** Visual adjectives, e.g. "minimal", "rounded", "dark", "editorial". */
    styleKeywords: string[];
    /** Layout density / spacing feel, or null. */
    spacing: string | null;
    /** Copy voice / tone, or null. */
    tone: string | null;
    /** Accent / CTA / active-state color (the brand's primary action hue), or null.
     *  Kept distinct from text so the target doesn't flatten every color into one. */
    primaryColor: string | null;
    /** Primary body/heading text color, or null. */
    textColor: string | null;
    /** App/page background color, or null. */
    backgroundColor: string | null;
    /**
     * Header / nav / toolbar chrome color, or null. Captured SEPARATELY from
     * `backgroundColor`: a source that deliberately uses two distinct chrome
     * tones (a dark header over a lighter body, say) had them collapse into one
     * shared `bg-background` token in the first production run that shipped
     * without this field — the header simply inherited the page background.
     */
    headerColor: string | null;
    /**
     * The DEFAULT label/text color the source paints on a colored item (a
     * category tile, a status chip) when that color does NOT vary per item —
     * e.g. every tile draws its title in plain black regardless of the tile's
     * own hue. Distinct from `ItemColor.textColor` (which is PER-item): this is
     * the single fallback to use when no per-item value is given. Without it,
     * a generator with no source value to copy will compute one from contrast
     * (a WCAG-luminance `readableTextColor()` helper), which is an invented
     * value, not a reproduced one, and the SCORING contract forbids it.
     */
    itemLabelColor: string | null;
    /**
     * Fill color the source uses for small tag/chip/badge/pill UI (ingredient
     * tags, status pills, category labels on a card), or null. A category
     * grid's `itemColors` cannot express this — it is a per-ROLE color, not a
     * per-entity one, and a global `primaryColor` is usually a different hue
     * reserved for CTAs. Carried separately so this small accent survives the
     * conversion instead of silently reverting to the primary/text color.
     */
    chipColor: string | null;
    /** Label/text color painted ON `chipColor`, or null. */
    chipTextColor: string | null;
    /**
     * Per-item / per-category colors declared in the source's data or constants
     * files, in source order. Empty when the source has none (the common case).
     * Bounded — the summarizer caps the list so a big catalogue can't flood the
     * generation prompt.
     */
    itemColors: ItemColor[];
    /**
     * Per-component-role style facts (card/chip/subtitle/shadow) read off the
     * source's actual rendered UI. Distinct from the color-role fields above:
     * those are single hex values, this is a small typed contract per UI role
     * so layout facts (alignment, case, corner radius, vertical vs horizontal)
     * travel too, not just color.
     */
    componentStyle: ComponentStyleContract;
}

/**
 * The structured conversion brief. Everything below `userPrompt` is DERIVED from
 * the source repo (static analysis + an LLM summarization of sampled files);
 * `userPrompt` is the optional extra intent the user typed. Serializable — safe
 * to persist as JSONB and replay.
 */
export interface ConversionSpec {
    direction: ConversionDirection;
    sourcePlatform: ConversionPlatform;
    targetPlatform: ConversionPlatform;
    /** Starter scaffold to stage for the target build. */
    targetScaffold: ConversionScaffold;
    /** Human-readable source stack, e.g. "Next.js + Tailwind CSS (TypeScript)". */
    sourceStack: string;
    /** What the product is for, 1–3 sentences. */
    purpose: string;
    /** Who it's for, or null. */
    audience: string | null;
    /** Primary screens / pages / flows to recreate in the target (names). */
    keyScreens: string[];
    /** Per-screen layout detail (sections/components/content) so the target
     *  rebuilds each screen faithfully instead of inventing it. May be empty
     *  when the LLM summary is unavailable (falls back to keyScreens names). */
    screens: ScreenSpec[];
    /** Notable UI components / patterns to carry over. */
    componentInventory: string[];
    /** Key features / capabilities the product offers. */
    notableFeatures: string[];
    /** The design language to preserve. */
    designPhilosophy: DesignPhilosophy;
    /**
     * A bounded digest of the source's own catalogue (collections of named items
     * with a few key fields each), in source order. Empty when the source ships no
     * data files. Bounded by MAX_SOURCE_DATA_ITEMS / MAX_SOURCE_DATA_BYTES in the
     * spec builder so a big catalogue can't dominate the generation prompt.
     */
    sourceData: SourceDataCollection[];
    /**
     * The source's own data files, VERBATIM, for staging into the target
     * workspace at `.source/<path>`. Empty when the source ships none. Bounded by
     * the sampler (≤5 files / ≤64 KiB total) so a persisted spec stays small.
     */
    sourceDataFiles: SourceDataFile[];
    /**
     * Persistent, always-rendered UI copy the source ships VERBATIM — a banner,
     * an empty-state message, a footer disclaimer — that is not a screen's main
     * content but is unconditionally visible. A production conversion dropped a
     * source's live "this app is not being used in $YEAR" banner entirely; this
     * is the explicit MUST-render carrier for that class of copy, distinct from
     * `screens[].layout` (which describes structure, not exact wording) and
     * `sourceData` (which is entity rows, not chrome copy). Empty when the
     * source has none.
     */
    notableCopy: NotableCopyItem[];
    /** True when the target should be backed by a real database (drives web-db). */
    needsData: boolean;
    /** True when the source has no UI to preserve (backend-only) — caller warns. */
    sourceHasNoUi: boolean;
    /** Optional extra user instructions layered onto the conversion. */
    userPrompt: string | null;
    /** Free-form provenance/caveat note (e.g. degraded summarization). */
    notes: string | null;
}

/** LLM configuration for the source summarization call (mirrors LlmPhraserDeps). */
export interface ConversionLlmDeps {
    apiKey: string;
    model: string;
    /** Sent as HTTP-Referer to OpenRouter (use the app/frontend URL). */
    appUrl: string;
    timeoutMs: number;
    log?: UsageLogger | undefined;
    /**
     * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
     * ⇒ unreported, the pre-existing behaviour, under which the conversion
     * brief's spend — the single LLM call the whole conversion pays for — was
     * invisible to every per-generation cost the product displayed.
     */
    onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

/** Input to the spec builder: the static analysis + sampled files + user intent. */
export interface BuildConversionSpecInput {
    analysis: AnalysisResult;
    sampledFiles: SampledFile[];
    /** The source's DATA files read at full fidelity (sampleSourceDataFiles), for
     *  verbatim staging. Optional — omitted callers get an empty list. */
    sourceDataFiles?: SampledFile[] | undefined;
    userPrompt?: string | null | undefined;
}

/**
 * What the generation pipeline needs to run a conversion: the platform + scaffold
 * + the base prompt to feed `buildAstraPrompt(prompt, { scaffold })`.
 */
export interface ConversionGenerationInput {
    platform: ConversionPlatform;
    scaffold: ConversionScaffold;
    /** Base prompt (pre scaffold-preamble). Pass to runGenerationInWarmContainer. */
    prompt: string;
    /** Source data files to stage read-only at `/app/.source/<path>` before the
     *  agent runs. Pass as `conversionSourceFiles` to runGenerationInWarmContainer. */
    sourceDataFiles: SourceDataFile[];
}

export type { SampledFile };
