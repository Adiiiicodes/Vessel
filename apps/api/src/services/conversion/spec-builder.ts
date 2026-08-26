// Source summarization — the conversion's core capability. Turns a static
// AnalysisResult + a bounded set of sampled files into a ConversionSpec: the
// product's PURPOSE, key screens/flows, notable features, component inventory,
// and DESIGN PHILOSOPHY (exact hex palette, typography, tone, spacing). One
// small LLM call, ALWAYS degraded-safe: any failure (no key, network, bad JSON)
// falls back to a minimal brief derived from static analysis alone, so the
// conversion never blocks on the LLM.
//
// Follows the same LLM-with-deterministic-fallback pattern as the partial-gen
// question planner (generation/partial/planner.ts).

import { chatCompletions, type UsageLogger } from '../generation/openrouter.client.js';
import type { AnalysisResult } from '../ingestion/types.js';
import { describeStack, looksDataDriven } from '../ingestion/stack-summary.js';
import { detectConversionRouting, type ConversionRouting } from './stack-detect.js';
import type {
    BuildConversionSpecInput,
    CardStyleContract,
    ChipStyleContract,
    ComponentStyleContract,
    ConversionLlmDeps,
    ConversionScaffold,
    ConversionSpec,
    DesignPhilosophy,
    ItemColor,
    NotableCopyItem,
    SampledFile,
    ScreenSpec,
    ShadowStyleContract,
    SourceDataCollection,
    SourceDataFile,
    SourceDataItem,
    StyleAlign,
    SubtitleStyleContract,
    TypographyStyleContract,
} from './types.js';

// Raised from 6000 (Train #19) — generation c2dd2738 correctly extracted a full
// 13-screen IA but hit the hard cap mid-`screens` array (completion_tokens
// 6000/6000), the JSON parse threw, and extractBrief's catch silently discarded
// the whole extraction for the static fallback (keyScreens: ["Home"]). 12000 is
// the new baseline; TRUNCATED_RETRY_MAX_TOKENS below is the safety net for
// repos that still don't fit (a two-call split is future work, not this train).
export const MAX_TOKENS = 12000;
export const TRUNCATED_RETRY_MAX_TOKENS = MAX_TOKENS * 2;
const TEMPERATURE = 0.2;
const USER_PROMPT_MAX = 2000;

/** The LLM-extracted subset of a ConversionSpec (everything derived from source). */
export interface SourceBrief {
    purpose: string;
    audience: string | null;
    keyScreens: string[];
    screens: ScreenSpec[];
    componentInventory: string[];
    notableFeatures: string[];
    designPhilosophy: DesignPhilosophy;
    /** Bounded digest of the source's own catalogue (see coerceSourceData). */
    sourceData: SourceDataCollection[];
    /** Persistent, always-rendered UI copy carried verbatim (see coerceNotableCopy). */
    notableCopy: NotableCopyItem[];
    /** Model's opinion on whether the product is data-backed (folded into needsData). */
    needsDataHint: boolean;
    notes: string | null;
}

export const SOURCE_SUMMARY_SYSTEM_PROMPT =
    'You are a senior product designer + engineer. You are given a static analysis ' +
    'and a set of representative source files from ONE product (a website or a mobile ' +
    'app). Extract a stack-agnostic brief so the SAME product can be rebuilt natively ' +
    'in a different stack while preserving its purpose and design. Capture: (1) the ' +
    "product's PURPOSE in 1–3 plain sentences (what it is for, who uses it); (2) the " +
    'KEY SCREENS a user moves through, and for EACH screen its LAYOUT — the sections ' +
    'top-to-bottom, the key components, and representative content, in 1-3 sentences, so ' +
    'the screen can be rebuilt faithfully instead of invented. Enumerate EVERY screen or ' +
    'route registered in ANY navigator or router — stack, drawer, bottom-tab, top-tab, ' +
    'modal group, or a file-based router — by reading the navigation/router config files, ' +
    'not just the entry screen. A screen reachable only from a drawer, a side menu, an ' +
    'overflow menu or a header button STILL COUNTS and must be listed; omitting one is a ' +
    'failure. (3) NOTABLE FEATURES / capabilities. Include every feature backed by a ' +
    'state store — Redux slices/reducers/actions, Zustand/MobX stores, or React Context ' +
    'providers — because that is where cross-screen features live. If the source has a ' +
    'favorites / bookmarks / saved / wishlist / cart store or toggle, say so explicitly ' +
    'and list its screen among the screens; (4) a COMPONENT INVENTORY of recurring UI ' +
    'patterns (nav, cards, forms, lists, modals, etc.); (5) the DESIGN PHILOSOPHY — the exact color palette ' +
    'as HEX values (read them from theme/tailwind/CSS-variable files), typography ' +
    '(font families + hierarchy), spacing/density feel, and copy tone. Also identify the ' +
    'semantic color ROLES as single HEX values: primary_color = the accent / CTA / ' +
    'active-state color for buttons, links, selected tabs and highlights (this is often ' +
    'DIFFERENT from the text color, do not conflate them); text_color = the main text ' +
    'color; background_color = the app/page background; header_color = the color of the ' +
    'top navigation/header/toolbar chrome, captured ONLY when it is a DIFFERENT color from ' +
    'the page background (many apps deliberately use two distinct chrome tones — null if the ' +
    "header simply matches the background); item_label_color = the ONE label/text color the " +
    'source paints on colored tiles/items when that color does NOT vary per item (e.g. every ' +
    'category tile draws its title in plain black regardless of the tile hue) — null when ' +
    'there is no such shared default or when the per-item text colors already vary. Read the ' +
    'LITERAL rendered value for item_label_color — pure black (#000000) and pure white ' +
    '(#ffffff) are extremely common answers; do NOT substitute a nearby brand, chrome or ' +
    'header color that only looks similarly dark or light — those are different tokens even ' +
    'when visually close; ' +
    'chip_color / chip_text_color = the fill and label color the source uses for small tag, ' +
    'chip, badge or pill UI elements (ingredient tags, status pills, a category label on a ' +
    'card) — a small accent distinct from the primary CTA color; null if the source has none. ' +
    'ALSO capture PER-ITEM COLORS: ' +
    'when the source assigns its own color to individual items, categories, tags or ' +
    'statuses (typically a hex per entry in a data/constants/model file), list EVERY ' +
    'one as item_colors [{name, color, text_color}] using the exact source label and the ' +
    'exact hex; text_color is the label / text colour the source paints ON that item ' +
    '(black labels on coloured tiles, say), or null when the source sets none. ' +
    'These are not interchangeable with the palette — omitting them flattens a colourful ' +
    'category grid into one uniform colour. Leave item_colors empty ONLY if the source ' +
    'truly has no per-item colors. ALSO pin the literal style of up to four RECURRING ' +
    'component roles as component_style, read directly off their rendered appearance (not ' +
    'the global palette — a plausible-looking but non-compliant card has shipped twice in ' +
    'production despite the palette already being correct): the primary list-item/CARD ' +
    'component (a product, post, meal or list-row card) — its background color, its title ' +
    'text color, its title alignment (left/center/right), whether the title is bold, whether ' +
    'a meta/subtitle row is UPPERCASED, and whether the card stacks its image ABOVE the ' +
    'content (a vertical tile) or BESIDE it (a horizontal row); the primary CHIP/tag/badge/pill ' +
    'component — its background color, its text color, and its corner radius in pixels; ' +
    'and a SUBTITLE/section-label component (e.g. a card section heading like "Ingredients") ' +
    '— its color, its alignment, and whether the source draws an underline rule beneath it. ' +
    'Also capture the SHADOW/elevation the source applies to its tiles and cards: read whether ' +
    'it is a HARD, solid, NON-BLURRED offset shadow (a flat rectangle offset behind the element ' +
    'with near-zero blur — a "neubrutalist" / "duotone stacked card" look) versus an ordinary ' +
    'soft/blurred elevation shadow, and report its offset_x / offset_y (px), blur_px, and color ' +
    'as read off the rendered element, plus the literal CSS box-shadow value when you can read ' +
    'one, as shadow:{"offset_x":number|null,"offset_y":number|null,"blur_px":number|null,' +
    '"color":string|null,"hard":boolean,"raw":string|null}. Set hard:true ONLY for a solid block ' +
    'with ~0 blur — an ordinary drop shadow, even a small one, is hard:false. Also capture the ' +
    'TYPOGRAPHY pairing actually used for headings vs body text, as typography:' +
    '{"heading_family":string|null,"body_family":string|null,"weight_pattern":string|null,' +
    '"substitute":string|null}: classify each family by name or by a generic description (e.g. ' +
    '"condensed bold sans", "rounded geometric sans", "serif"), the weight/case pattern actually ' +
    'used (e.g. "condensed bold uppercase headings"), and when the exact family is a commercial ' +
    'or unavailable font (Gotham, Proxima Nova, Circular, …) name a free, OS-INSTALLED WEBSAFE ' +
    'substitute in the SAME family category — Georgia, Verdana, Trebuchet MS, "Arial Narrow", ' +
    'Impact, Courier New, or an equivalent system font (e.g. Gotham → "Trebuchet MS"; a condensed ' +
    'bold sans → "Arial Narrow"). Do NOT name a Google Fonts family (Montserrat, Poppins, Oswald, ' +
    'Barlow Condensed, …): the build this brief feeds has no network access to fetch one, so a ' +
    'name that can only be loaded from a CDN is worse than no substitute at all. Never leave a ' +
    'source with a distinctive custom pairing to fall back to a system-ui/default stack unnamed. ' +
    'Leave any role, or any field within shadow/typography, null when the source has no such ' +
    'component or the fact cannot be read — never guess. Reply as component_style: ' +
    '{"card":{"background_color":string|null,"title_color":string|null,' +
    '"title_align":"left"|"center"|"right"|null,"title_bold":boolean,"meta_uppercase":boolean,' +
    '"vertical_layout":boolean|null}|null,"chip":{"background_color":string|null,' +
    '"text_color":string|null,"radius_px":number|null}|null,"subtitle":{"color":string|null,' +
    '"align":"left"|"center"|"right"|null,"underline":boolean}|null,' +
    '"shadow":{"offset_x":number|null,"offset_y":number|null,"blur_px":number|null,' +
    '"color":string|null,"hard":boolean,"raw":string|null}|null,' +
    '"typography":{"heading_family":string|null,"body_family":string|null,' +
    '"weight_pattern":string|null,"substitute":string|null}|null}. ' +
    '(6) the SOURCE DATA — the product\'s actual content. ' +
    'When the source ships its own catalogue in data / constants / seed / model files ' +
    '(meals, products, categories, posts, lessons), list EVERY collection as source_data ' +
    '[{name, items:[{name, fields}]}]: the collection name the source uses, then each ' +
    "row's title spelled EXACTLY as the source spells it plus its identifying fields. " +
    'ALWAYS include the row\'s IMAGE / photo URL when it has one (imageUrl, image, photo, ' +
    'thumbnail, uri, src …) copied VERBATIM — a missing URL is not re-derived, it becomes ' +
    'an empty image box in the rebuild. Then the scalars a card or detail screen actually ' +
    'displays (duration, time, price, affordability, complexity/difficulty, rating, ' +
    'servings, category, tags, author) and any id list that links a row to its categories ' +
    'or a category to its rows — carry those links, they are how the source joins its ' +
    'data. Copy each value EXACTLY as the source file writes it; never round, re-unit or ' +
    'estimate a number. Every field value is a string; join a list with commas. This is not ' +
    'decoration: the target is rebuilt from this brief ALONE, so a catalogue missing here ' +
    'gets invented — one production conversion fabricated 18 recipes and matched only 2 of ' +
    "the source's 10 titles. Prefer covering every collection over depth per row, and cap " +
    'the digest at ~60 rows in total. Leave source_data empty ONLY if the source ships no ' +
    'data files. ALSO identify DEAD FIELDS: for each collection, list any field key present ' +
    'in its items above whose value is NEVER actually displayed by ANY source screen — check ' +
    'against the screens you catalogued above, not just against the data file. A field can ' +
    'vary true/false per item and STILL be dead: a data model may define a flag that no ' +
    'screen renders as a badge, label, icon or filter anywhere in the app. Rendering UI for ' +
    'such a field is a fabrication, not a reproduction, even though the field itself is ' +
    'real. Report this as source_data_never_rendered: {"<collection name>":[fieldKey, ...]}, ' +
    'using the exact collection name and field keys from source_data above. Leave a ' +
    "collection's list empty when every field it carries IS rendered somewhere. (7) whether the " +
    'product is backed by real data/persistence/auth. (8) NOTABLE PERSISTENT COPY: identify ' +
    "persistent, always-rendered UI copy that is NOT a screen's primary content but IS " +
    'unconditionally shown regardless of state — a banner, a disclaimer, an empty-state ' +
    'message, a footer legal/credit line. Copy it VERBATIM, CHARACTER FOR CHARACTER, including ' +
    'any embedded link text and domain/URL, as notable_copy:[{"label":string,"text":string,' +
    '"source_path":string|null}] using a short label for what it is (e.g. "ClosedBanner", ' +
    '"Footer credit"), the exact wording, and source_path = the repo-relative path of the file ' +
    'you actually read this text from (e.g. "app/i18n/en.ts"), or null if you cannot identify one. ' +
    'If the copy is composed from translation/i18n keys (`translate("common.foo")`, ' +
    't("footer.credit")) rather than a literal string in the component itself, you MUST locate and ' +
    'read the i18n/locale/strings file that defines those keys and copy the RESOLVED literal text ' +
    'from there — never invent, paraphrase, or guess a plausible-sounding wording, a domain, or a ' +
    'URL from the key name or the component alone; a key you cannot resolve to an actual source ' +
    'string is not usable copy and must be omitted, not guessed. Do NOT soften, shorten, ' +
    'summarize or omit real, resolved copy because it reads as a disclaimer or an offer to leave ' +
    'the app; that judgment belongs to scoring, not to this extraction. Leave notable_copy empty ' +
    'ONLY when the source truly has no such fixed, unconditional copy. Ground every field in the ' +
    'provided files — do NOT invent brands or features that are not there. ' +
    'Reply with ONLY a JSON object, no markdown, of exactly this shape: ' +
    '{"purpose":string,"audience":string|null,' +
    '"screens":[{"name":string,"layout":string}],' +
    '"notable_features":string[],"component_inventory":string[],' +
    '"design":{"palette":string[],"typography":string|null,"style_keywords":string[],' +
    '"spacing":string|null,"tone":string|null,"primary_color":string|null,' +
    '"text_color":string|null,"background_color":string|null,"header_color":string|null,' +
    '"item_label_color":string|null,"chip_color":string|null,"chip_text_color":string|null,' +
    '"item_colors":[{"name":string,"color":string,"text_color":string|null}],' +
    '"component_style":{"card":{"background_color":string|null,"title_color":string|null,' +
    '"title_align":"left"|"center"|"right"|null,"title_bold":boolean,"meta_uppercase":boolean,' +
    '"vertical_layout":boolean|null}|null,"chip":{"background_color":string|null,' +
    '"text_color":string|null,"radius_px":number|null}|null,"subtitle":{"color":string|null,' +
    '"align":"left"|"center"|"right"|null,"underline":boolean}|null,' +
    '"shadow":{"offset_x":number|null,"offset_y":number|null,"blur_px":number|null,' +
    '"color":string|null,"hard":boolean,"raw":string|null}|null,' +
    '"typography":{"heading_family":string|null,"body_family":string|null,' +
    '"weight_pattern":string|null,"substitute":string|null}|null}},' +
    '"source_data":[{"name":string,"items":[{"name":string,"fields":{"key":string}}]}],' +
    '"source_data_never_rendered":{"<collection name>":string[]},' +
    '"notable_copy":[{"label":string,"text":string,"source_path":string|null}],' +
    '"needs_data":boolean,"notes":string|null}';

function stripFences(text: string): string {
    return text
        .replace(/^\s*```(?:json)?\s*/i, '')
        .replace(/\s*```\s*$/i, '')
        .trim();
}

/**
 * Best-effort recovery for a response cut off mid-JSON by a hard `max_tokens`
 * ceiling — the text has no valid closing brace at all (or only a stray one
 * from an earlier, unrelated nested object), so neither a direct parse nor the
 * `{`…`}` substring parse succeeds.
 *
 * Scans the text once, tracking open `{`/`[` brackets and string/escape state,
 * and records a "safe cut point" every time content parsed so far is
 * structurally complete: right after a bracket that closes a still-open one
 * (a finished array/object element), or right before a comma at non-zero
 * depth (a finished primitive value). Starting from the LATEST such point and
 * working backwards, it cuts there, appends the closing brackets needed to
 * balance whatever remains open, and tries to parse. This keeps every
 * complete element of an array (a full screen/source_data/component entry)
 * and drops only the last, incomplete one — 12-of-13 screens beats the static
 * fallback's `["Home"]`. Returns null when nothing recoverable is found.
 */
function salvageTruncatedJson(text: string): unknown {
    const start = text.indexOf('{');
    if (start < 0) return null;
    const body = text.slice(start);

    const stack: Array<'{' | '['> = [];
    let inString = false;
    let escape = false;
    const safePoints: Array<{ index: number; stack: Array<'{' | '['> }> = [];

    for (let i = 0; i < body.length; i++) {
        const ch = body[i]!;
        if (inString) {
            if (escape) escape = false;
            else if (ch === '\\') escape = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            continue;
        }
        if (ch === '{' || ch === '[') {
            stack.push(ch);
            continue;
        }
        if (ch === '}' || ch === ']') {
            const open = ch === '}' ? '{' : '[';
            if (stack.length > 0 && stack[stack.length - 1] === open) {
                stack.pop();
                safePoints.push({ index: i + 1, stack: [...stack] });
            }
            continue;
        }
        if (ch === ',' && stack.length > 0) {
            safePoints.push({ index: i, stack: [...stack] });
        }
    }

    // Latest safe point first — maximizes retained content. Falls back to
    // earlier points only if the reconstructed candidate still fails to parse
    // (e.g. a stray bracket confused the scan).
    for (let p = safePoints.length - 1; p >= 0; p--) {
        const point = safePoints[p]!;
        let candidate = body.slice(0, point.index).replace(/,\s*$/, '');
        for (let s = point.stack.length - 1; s >= 0; s--) {
            candidate += point.stack[s] === '{' ? '}' : ']';
        }
        try {
            return JSON.parse(candidate);
        } catch {
            // try the next earlier safe point
        }
    }
    return null;
}

/**
 * Parse the model's reply into JSON, tolerating prose or markdown around the
 * object and — as a last resort — a completion truncated mid-array by a hard
 * `max_tokens` ceiling. Order: (1) direct parse; (2) the substring from the
 * first `{` to the last `}` (tolerates surrounding prose); (3) the truncated-
 * array salvage above (tolerates a cutoff with no valid closing brace at all).
 * Throws only if none of the three yields valid JSON.
 */
function parseJsonLoose(text: string): unknown {
    const stripped = stripFences(text);
    try {
        return JSON.parse(stripped);
    } catch {
        const start = stripped.indexOf('{');
        const end = stripped.lastIndexOf('}');
        if (start >= 0 && end > start) {
            try {
                return JSON.parse(stripped.slice(start, end + 1));
            } catch {
                // fall through to the truncated-JSON salvage below
            }
        }
        const salvaged = salvageTruncatedJson(stripped);
        if (salvaged !== null) return salvaged;
        throw new Error('no JSON object found in response');
    }
}

function coerceString(v: unknown): string | null {
    if (typeof v !== 'string') return null;
    const t = v.trim();
    return t.length > 0 ? t : null;
}

function coerceStringArray(v: unknown, cap: number): string[] {
    if (!Array.isArray(v)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of v) {
        if (typeof item !== 'string') continue;
        const t = item.trim();
        if (!t) continue;
        const key = t.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t.length > 200 ? t.slice(0, 200) : t);
        if (out.length >= cap) break;
    }
    return out;
}

const COLOR_TOKEN_RE = /^(#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([^)]*\)|[a-z][a-z-]{1,20})$/i;

function sanitizePalette(v: unknown): string[] {
    const raw = coerceStringArray(v, 32);
    const out: string[] = [];
    for (const c of raw) {
        if (c.length <= 32 && COLOR_TOKEN_RE.test(c)) out.push(c);
        if (out.length >= 18) break;
    }
    return out;
}

/** Coerce a single color-role value into a valid color token, or null. */
function coerceColor(v: unknown): string | null {
    const s = coerceString(v);
    if (!s) return null;
    return s.length <= 32 && COLOR_TOKEN_RE.test(s) ? s : null;
}

/** Max per-item colors carried into the prompt — enough for a category grid, small
 *  enough that a big catalogue can't dominate the generation prompt. */
const MAX_ITEM_COLORS = 24;

/**
 * Coerce the LLM's item_colors array into {name, color} entries, deduped by name.
 * Entries without a real color token are dropped — a named item with no usable
 * color would only mislead the generation prompt.
 */
function coerceItemColors(v: unknown): ItemColor[] {
    if (!Array.isArray(v)) return [];
    const out: ItemColor[] = [];
    const seen = new Set<string>();
    for (const item of v) {
        if (typeof item !== 'object' || item === null) continue;
        const o = item as Record<string, unknown>;
        const name = coerceString(o.name);
        const color = coerceColor(o.color);
        if (!name || !color) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            name: name.length > 60 ? name.slice(0, 60) : name,
            color,
            // Unlike `color`, a missing/unusable label colour is NOT a reason to drop
            // the entry — the tile hue alone is still worth carrying.
            textColor: coerceColor(o.text_color),
        });
        if (out.length >= MAX_ITEM_COLORS) break;
    }
    return out;
}

const ALIGN_VALUES: readonly StyleAlign[] = ['left', 'center', 'right'];

/** Coerce a value into a StyleAlign, or null. */
function coerceAlign(v: unknown): StyleAlign | null {
    return typeof v === 'string' && (ALIGN_VALUES as readonly string[]).includes(v) ? (v as StyleAlign) : null;
}

/** Coerce a value into a boolean, defaulting to false — these are all "did the source do X?" flags. */
function coerceBool(v: unknown): boolean {
    return v === true;
}

/** Corner radius in px: a small non-negative integer, or null when unusable. */
function coerceRadiusPx(v: unknown): number | null {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
    return Math.round(Math.min(v, 64));
}

/** A CSS box-shadow-like value — free text, but bounded and never empty. */
function coerceShadow(v: unknown): string | null {
    const s = coerceString(v);
    return s && s.length <= 120 ? s : null;
}

/** An offset in px: a small signed integer clamped to a sane range, or null when unusable. */
function coerceOffsetPx(v: unknown): number | null {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    return Math.round(Math.max(-64, Math.min(64, v)));
}

/** A short, bounded free-text label/classification — trimmed and length-capped, or null. */
function coerceShortText(v: unknown, maxLen: number): string | null {
    const s = coerceString(v);
    if (!s) return null;
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}

/**
 * Coerce the LLM's shadow field into a ShadowStyleContract. Accepts the new
 * object shape from the LLM, and — for a spec persisted before this migration —
 * a bare legacy string (the old `shadow: string | null` shape), wrapped as
 * `raw` with `hard` defaulting to false (unknown, not disproven).
 */
function coerceShadowStyle(v: unknown): ShadowStyleContract | null {
    if (typeof v === 'string') {
        const raw = coerceShadow(v);
        return raw ? { offsetX: null, offsetY: null, blurPx: null, color: null, hard: false, raw } : null;
    }
    if (typeof v !== 'object' || v === null) return null;
    const o = v as Record<string, unknown>;
    const offsetX = coerceOffsetPx(o.offset_x);
    const offsetY = coerceOffsetPx(o.offset_y);
    const blurPx = coerceRadiusPx(o.blur_px);
    const color = coerceColor(o.color);
    const hard = coerceBool(o.hard);
    const raw = coerceShadow(o.raw);
    if (offsetX === null && offsetY === null && blurPx === null && !color && !hard && !raw) return null;
    return { offsetX, offsetY, blurPx, color, hard, raw };
}

/** Coerce the LLM's typography field into a TypographyStyleContract, or null. */
function coerceTypographyStyle(v: unknown): TypographyStyleContract | null {
    if (typeof v !== 'object' || v === null) return null;
    const o = v as Record<string, unknown>;
    const headingFamily = coerceShortText(o.heading_family, 80);
    const bodyFamily = coerceShortText(o.body_family, 80);
    const weightPattern = coerceShortText(o.weight_pattern, 120);
    const substitute = coerceShortText(o.substitute, 80);
    if (!headingFamily && !bodyFamily && !weightPattern && !substitute) return null;
    return { headingFamily, bodyFamily, weightPattern, substitute };
}

function coerceCardStyle(v: unknown): CardStyleContract | null {
    if (typeof v !== 'object' || v === null) return null;
    const o = v as Record<string, unknown>;
    const backgroundColor = coerceColor(o.background_color);
    const titleColor = coerceColor(o.title_color);
    const titleAlign = coerceAlign(o.title_align);
    const titleBold = coerceBool(o.title_bold);
    const metaUppercase = coerceBool(o.meta_uppercase);
    const verticalLayout = typeof o.vertical_layout === 'boolean' ? o.vertical_layout : null;
    // An entry with nothing usable is the same as no card contract at all.
    if (!backgroundColor && !titleColor && !titleAlign && !titleBold && !metaUppercase && verticalLayout === null) {
        return null;
    }
    return { backgroundColor, titleColor, titleAlign, titleBold, metaUppercase, verticalLayout };
}

function coerceChipStyle(v: unknown): ChipStyleContract | null {
    if (typeof v !== 'object' || v === null) return null;
    const o = v as Record<string, unknown>;
    const backgroundColor = coerceColor(o.background_color);
    const textColor = coerceColor(o.text_color);
    const radiusPx = coerceRadiusPx(o.radius_px);
    if (!backgroundColor && !textColor && radiusPx === null) return null;
    return { backgroundColor, textColor, radiusPx };
}

function coerceSubtitleStyle(v: unknown): SubtitleStyleContract | null {
    if (typeof v !== 'object' || v === null) return null;
    const o = v as Record<string, unknown>;
    const color = coerceColor(o.color);
    const align = coerceAlign(o.align);
    const underline = coerceBool(o.underline);
    if (!color && !align && !underline) return null;
    return { color, align, underline };
}

/**
 * Coerce the LLM's component_style into a ComponentStyleContract. Every role
 * defaults to null (no contract for that role) rather than a half-filled
 * object — prompt-builder's componentContractSection treats null as "fall back
 * to the existing color-role guidance", so a partially-unusable role must not
 * masquerade as a real one.
 */
function coerceComponentStyle(v: unknown): ComponentStyleContract {
    if (typeof v !== 'object' || v === null) {
        return { card: null, chip: null, subtitle: null, shadow: null, typography: null };
    }
    const o = v as Record<string, unknown>;
    return {
        card: coerceCardStyle(o.card),
        chip: coerceChipStyle(o.chip),
        subtitle: coerceSubtitleStyle(o.subtitle),
        shadow: coerceShadowStyle(o.shadow),
        typography: coerceTypographyStyle(o.typography),
    };
}

/** Max notable-copy items carried into the prompt — a handful of banners/footers, not a CMS dump. */
const MAX_NOTABLE_COPY = 12;

/** A repo-relative path, sanitized: trimmed, capped, and never an absolute/`..` path
 *  (this is provenance metadata, never staged into a workspace, but a hostile value
 *  should not persist unbounded either). */
function coerceSourcePath(v: unknown): string | null {
    const s = coerceString(v);
    if (!s) return null;
    const trimmed = s.replace(/^\/+/, '');
    if (trimmed.split('/').includes('..')) return null;
    return trimmed.length > 200 ? trimmed.slice(0, 200) : trimmed;
}

/**
 * Coerce the LLM's notable_copy into {label, text, sourcePath} entries, deduped
 * by label. Unlike sourceData, this is prose (a banner, a disclaimer) rather
 * than a catalogue row, so no field-splitting/dead-field logic applies — just a
 * bounded, deduped list of verbatim strings plus where each was read from.
 */
function coerceNotableCopy(v: unknown): NotableCopyItem[] {
    if (!Array.isArray(v)) return [];
    const out: NotableCopyItem[] = [];
    const seen = new Set<string>();
    for (const item of v) {
        if (typeof item !== 'object' || item === null) continue;
        const o = item as Record<string, unknown>;
        const label = coerceString(o.label);
        const text = coerceString(o.text);
        if (!label || !text) continue;
        const key = label.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            label: label.length > 60 ? label.slice(0, 60) : label,
            text: text.length > 600 ? text.slice(0, 600) : text,
            sourcePath: coerceSourcePath(o.source_path),
        });
        if (out.length >= MAX_NOTABLE_COPY) break;
    }
    return out;
}

/**
 * Total items carried across ALL source-data collections. A conversion is rebuilt
 * from the spec alone, so the catalogue has to travel — but the digest shares the
 * generation prompt with the screens, the design and the adaptation rules, so it is
 * bounded on BOTH axes: item count here, serialized size below.
 */
export const MAX_SOURCE_DATA_ITEMS = 60;
/**
 * JSON byte budget for the whole source-data digest.
 *
 * Raised from 8 KiB with the image-field rule below (FIX-H2). Run-003 reproduced
 * all 10 source meal titles but shipped `imageUrl: ''` on every one of them —
 * no photo anywhere in the converted site, its single biggest defect. Carrying a
 * URL per row costs ~60-100 bytes, which at 60 rows is most of the old budget,
 * so keeping 8 KiB would simply have traded the images back for dropped items.
 */
export const MAX_SOURCE_DATA_BYTES = 16 * 1024;
/**
 * Per-item field cap. Was 4 ("2-3 identifying fields plus an id list"), which in
 * practice spent itself on ids and left no room for the scalars a card actually
 * renders. 6 fits an id list, an image URL, and the two or three display scalars
 * (duration, complexity/difficulty, price, affordability) run-003 got wrong.
 */
const MAX_SOURCE_DATA_FIELDS = 6;

/**
 * Field keys that carry an image or a link. These are ALWAYS kept: they are the
 * cheapest field on the row and the most expensive to lose, because the target is
 * rebuilt from this brief alone — an absent URL is not re-derived, it becomes an
 * empty image box. Matched loosely (imageUrl / image / photo / thumbnail / uri /
 * src / …) because every source names them differently.
 */
// Substring match on the lower-cased key, deliberately: sources write these keys
// in every casing and compounding there is (imageUrl, image_url, coverImage,
// poster_url, thumbnailUri), and an anchored/word-boundary pattern misses the
// camelCase forms — `imageUrl` is exactly the key run-003's source used. A false
// positive costs nothing: it only hoists a field's position and widens its value
// cap, never changes or drops a value.
const IMAGE_OR_URL_FIELD_RE =
    /(image|img|photo|picture|thumb|avatar|banner|cover|poster|icon|logo|url|uri|src|href|link)/;

function isImageOrUrlField(key: string): boolean {
    return IMAGE_OR_URL_FIELD_RE.test(key.toLowerCase());
}

/** URLs routinely exceed the ordinary 200-char value cap; give them room. */
const MAX_URL_VALUE_CHARS = 400;
const MAX_FIELD_VALUE_CHARS = 200;

/** Coerce one source_data row into {name, fields}; null when it carries no name. */
function coerceSourceDataItem(v: unknown): SourceDataItem | null {
    if (typeof v !== 'object' || v === null) return null;
    const o = v as Record<string, unknown>;
    const name = coerceString(o.name) ?? coerceString(o.title);
    if (!name) return null;
    const fields: Record<string, string> = {};
    const rawFields = typeof o.fields === 'object' && o.fields !== null ? (o.fields as Record<string, unknown>) : {};
    // Image/URL fields FIRST, then the rest in source order. The cap then bites
    // the tail — an id list or a fifth scalar — instead of silently eating the
    // one field the rendered card cannot do without. Source order is otherwise
    // preserved, so a row with no image field serializes exactly as before.
    const entries = Object.entries(rawFields);
    const ordered = [
        ...entries.filter(([k]) => isImageOrUrlField(k)),
        ...entries.filter(([k]) => !isImageOrUrlField(k)),
    ];
    for (const [key, raw] of ordered) {
        if (Object.keys(fields).length >= MAX_SOURCE_DATA_FIELDS) break;
        const k = key.trim();
        if (!k) continue;
        // Numbers/booleans/arrays are common in a source data file (price: 12.5,
        // categoryIds: ['c1','c2']). Stringify them rather than dropping the field —
        // the value is the point, its JSON type is not.
        const value = Array.isArray(raw)
            ? raw.filter((x) => x !== null && typeof x !== 'object').join(', ')
            : typeof raw === 'string'
              ? raw.trim()
              : typeof raw === 'number' || typeof raw === 'boolean'
                ? String(raw)
                : '';
        if (!value) continue;
        const maxChars = isImageOrUrlField(k) ? MAX_URL_VALUE_CHARS : MAX_FIELD_VALUE_CHARS;
        fields[k.length > 40 ? k.slice(0, 40) : k] = value.length > maxChars ? value.slice(0, maxChars) : value;
    }
    return { name: name.length > 120 ? name.slice(0, 120) : name, fields };
}

function jsonBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** A field value that reads as "off" — a constant-false/empty boolean-ish flag. */
const DEAD_FIELD_VALUE_RE = /^(false|0|no|none|null|undefined)$/i;

/**
 * Drop fields that are DEAD across an entire collection — every item's value for
 * that key is falsy/empty, so the source app never actually differentiates on it
 * (a boolean that reads false on every single row, e.g. an unused dietary flag).
 *
 * A field the digest never carries cannot be rendered: run-004 painted
 * "Vegan · Vegetarian · Lactose free" badges on every meal detail page because
 * the source's 4 dietary booleans were false on all 10 rows — dead code the
 * source app itself never surfaces — yet they rode into the prompt anyway and
 * were faithfully turned into UI. A field that is truthy on AT LEAST ONE item is
 * left untouched (including the false rows), because that variance IS the
 * signal a card/detail screen renders.
 *
 * Mutates `items` in place (called once per collection, before the byte-budget
 * trim, so it never fights that pass for space).
 */
function dropDeadFields(items: SourceDataItem[]): void {
    if (items.length === 0) return;
    const keys = new Set<string>();
    for (const item of items) {
        for (const key of Object.keys(item.fields)) keys.add(key);
    }
    for (const key of keys) {
        const everSet = items.some((item) => {
            const v = item.fields[key];
            return v !== undefined && !DEAD_FIELD_VALUE_RE.test(v.trim());
        });
        if (!everSet) {
            for (const item of items) delete item.fields[key];
        }
    }
}

/**
 * Field keys the summarizer says NO source screen ever displays, per collection
 * name (case-insensitive). Parsed from the LLM's source_data_never_rendered.
 */
function coerceNeverRenderedMap(v: unknown): Record<string, string[]> {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return {};
    const out: Record<string, string[]> = {};
    for (const [name, fields] of Object.entries(v as Record<string, unknown>)) {
        const key = coerceString(name);
        if (!key) continue;
        const list = coerceStringArray(fields, 20).map((f) => (f.length > 40 ? f.slice(0, 40) : f));
        if (list.length > 0) out[key.toLowerCase()] = list;
    }
    return out;
}

/**
 * Drop fields the summarizer says NO source screen ever displays anywhere in
 * the app — dead data the source's own UI never surfaces as a badge, label,
 * icon or filter. Unlike `dropDeadFields` (which infers "dead" from an
 * all-false/empty VALUE), this catches a field that genuinely varies per item
 * but is still never rendered: run-004 AND run-005 both painted "Vegan ·
 * Vegetarian · Lactose Free" badges from dietary booleans that are true on
 * some rows — real, varying data — because no source screen actually shows
 * them and nothing in the digest said so. Applied per-collection, keyed
 * case-insensitively on the collection name; a collection with no entry in the
 * map is left untouched. Mutates `items` in place, alongside `dropDeadFields`.
 */
function dropNeverRenderedFields(items: SourceDataItem[], neverRendered: string[]): void {
    if (items.length === 0 || neverRendered.length === 0) return;
    const keys = new Set(neverRendered.map((k) => k.toLowerCase()));
    for (const item of items) {
        for (const key of Object.keys(item.fields)) {
            if (keys.has(key.toLowerCase())) delete item.fields[key];
        }
    }
}

/**
 * Coerce the LLM's source_data into collections of named items, then enforce the
 * caps DETERMINISTICALLY here rather than trusting the model to have honoured the
 * "~60 rows" instruction: take items in source order up to MAX_SOURCE_DATA_ITEMS,
 * then drop trailing items (and then whole collections) until the serialized digest
 * fits MAX_SOURCE_DATA_BYTES. Trailing-first because the summarizer is told to list
 * the primary collections first, so the tail is the least load-bearing content.
 * Never throws — anything unparseable degrades to [].
 *
 * `neverRenderedRaw` is the LLM's source_data_never_rendered map (see
 * `dropNeverRenderedFields`); omit it to skip that pass (e.g. from callers that
 * pre-date the field).
 */
function coerceSourceData(v: unknown, neverRenderedRaw?: unknown): SourceDataCollection[] {
    if (!Array.isArray(v)) return [];
    const neverRendered = coerceNeverRenderedMap(neverRenderedRaw);
    const out: SourceDataCollection[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const entry of v) {
        if (total >= MAX_SOURCE_DATA_ITEMS) break;
        if (typeof entry !== 'object' || entry === null) continue;
        const o = entry as Record<string, unknown>;
        const name = coerceString(o.name);
        if (!name) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const items: SourceDataItem[] = [];
        if (Array.isArray(o.items)) {
            for (const rawItem of o.items) {
                if (total >= MAX_SOURCE_DATA_ITEMS) break;
                const item = coerceSourceDataItem(rawItem);
                if (!item) continue;
                items.push(item);
                total += 1;
            }
        }
        if (items.length === 0) continue;
        dropDeadFields(items);
        dropNeverRenderedFields(items, neverRendered[key] ?? []);
        out.push({ name: name.length > 60 ? name.slice(0, 60) : name, items });
    }

    while (out.length > 0 && jsonBytes(out) > MAX_SOURCE_DATA_BYTES) {
        const last = out[out.length - 1]!;
        if (last.items.length > 1) last.items.pop();
        else out.pop();
    }
    return out;
}

/** Coerce the LLM's screen array into {name, layout} entries, deduped by name. */
function coerceScreens(v: unknown, cap: number): ScreenSpec[] {
    if (!Array.isArray(v)) return [];
    const out: ScreenSpec[] = [];
    const seen = new Set<string>();
    for (const item of v) {
        if (typeof item !== 'object' || item === null) continue;
        const o = item as Record<string, unknown>;
        const name = coerceString(o.name);
        if (!name) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const layout = coerceString(o.layout) ?? '';
        out.push({
            name: name.length > 80 ? name.slice(0, 80) : name,
            layout: layout.length > 800 ? layout.slice(0, 800) : layout,
        });
        if (out.length >= cap) break;
    }
    return out;
}

/**
 * Parse the LLM JSON into a SourceBrief. Throws on a missing/empty purpose or
 * unparseable JSON so the caller falls back to the static brief.
 */
export function parseSourceBrief(text: string): SourceBrief {
    const raw: unknown = parseJsonLoose(text);
    if (typeof raw !== 'object' || raw === null) {
        throw new Error('conversion brief: response was not a JSON object');
    }
    const o = raw as Record<string, unknown>;
    const purpose = coerceString(o.purpose);
    if (!purpose) throw new Error('conversion brief: missing purpose');

    const designObj =
        typeof o.design === 'object' && o.design !== null ? (o.design as Record<string, unknown>) : {};
    const screens = coerceScreens(o.screens, 16);

    return {
        purpose,
        audience: coerceString(o.audience),
        keyScreens: screens.length > 0 ? screens.map((s) => s.name) : coerceStringArray(o.key_screens, 16),
        screens,
        componentInventory: coerceStringArray(o.component_inventory, 24),
        notableFeatures: coerceStringArray(o.notable_features, 16),
        designPhilosophy: {
            palette: sanitizePalette(designObj.palette),
            typography: coerceString(designObj.typography),
            styleKeywords: coerceStringArray(designObj.style_keywords, 10),
            spacing: coerceString(designObj.spacing),
            tone: coerceString(designObj.tone),
            primaryColor: coerceColor(designObj.primary_color),
            textColor: coerceColor(designObj.text_color),
            backgroundColor: coerceColor(designObj.background_color),
            headerColor: coerceColor(designObj.header_color),
            itemLabelColor: coerceColor(designObj.item_label_color),
            chipColor: coerceColor(designObj.chip_color),
            chipTextColor: coerceColor(designObj.chip_text_color),
            itemColors: coerceItemColors(designObj.item_colors),
            componentStyle: coerceComponentStyle(designObj.component_style),
        },
        sourceData: coerceSourceData(o.source_data, o.source_data_never_rendered),
        notableCopy: coerceNotableCopy(o.notable_copy),
        needsDataHint: typeof o.needs_data === 'boolean' ? o.needs_data : false,
        notes: coerceString(o.notes),
    };
}

const STYLING_KEYWORD: Record<string, string> = {
    tailwind: 'utility-first (Tailwind)',
    styled_components: 'component-scoped styling',
    css_modules: 'CSS-module styling',
    emotion: 'CSS-in-JS (Emotion)',
};

function screensFromAnalysis(analysis: AnalysisResult): string[] {
    const screens: string[] = [];
    if (analysis.present.auth) screens.push('Sign in / Sign up');
    for (const m of analysis.present.modules.slice(0, 10)) {
        const label = m.charAt(0).toUpperCase() + m.slice(1);
        screens.push(`${label} screen`);
    }
    if (screens.length === 0) screens.push('Home');
    return screens;
}

function featuresFromAnalysis(analysis: AnalysisResult): string[] {
    const features: string[] = [];
    if (analysis.present.auth) features.push('User authentication');
    if (analysis.stack.database || analysis.present.db_schema.length > 0) {
        features.push('Persistent data storage');
    }
    for (const m of analysis.present.modules.slice(0, 8)) features.push(`${m} management`);
    return features;
}

/** Minimal brief derived from static analysis alone — the LLM fallback. */
export function fallbackBrief(analysis: AnalysisResult): SourceBrief {
    const stack = describeStack(analysis);
    const styleKeywords = analysis.stack.styling
        ? [STYLING_KEYWORD[analysis.stack.styling] ?? analysis.stack.styling]
        : [];
    const typeLabel = analysis.project_type === 'unknown' ? 'application' : `${analysis.project_type} application`;
    return {
        purpose: `A ${stack} ${typeLabel}.`,
        audience: null,
        keyScreens: screensFromAnalysis(analysis),
        screens: [],
        componentInventory: [],
        notableFeatures: featuresFromAnalysis(analysis),
        designPhilosophy: {
            palette: [],
            typography: null,
            styleKeywords,
            spacing: null,
            tone: null,
            primaryColor: null,
            textColor: null,
            backgroundColor: null,
            headerColor: null,
            itemLabelColor: null,
            chipColor: null,
            chipTextColor: null,
            itemColors: [],
            componentStyle: { card: null, chip: null, subtitle: null, shadow: null, typography: null },
        },
        sourceData: [],
        notableCopy: [],
        needsDataHint: looksDataDriven(analysis),
        notes: 'Design details unavailable (LLM summarization unavailable); brief derived from static analysis only.',
    };
}

/** Build the user message: analysis facts + the sampled source files. */
export function buildSummaryUserMessage(analysis: AnalysisResult, sampledFiles: SampledFile[]): string {
    const facts = {
        detected_stack: describeStack(analysis),
        project_type: analysis.project_type,
        frameworks: analysis.stack.frameworks,
        styling: analysis.stack.styling,
        database: analysis.stack.database,
        modules: analysis.present.modules.slice(0, 20),
        routes: analysis.present.routes.slice(0, 20).map((r) => `${r.method} ${r.path}`),
        tables: analysis.present.db_schema.slice(0, 20).map((t) => t.table),
        has_auth: analysis.present.auth !== null,
    };
    const fileBlocks = sampledFiles
        .map((f) => `----- FILE: ${f.path} -----\n${f.content}`)
        .join('\n\n');
    return (
        `Detected facts:\n${JSON.stringify(facts, null, 0)}\n\n` +
        `Representative source files (truncated):\n\n${fileBlocks || '(no readable design files were sampled)'}`
    );
}

/** A `FooScreen` / `FooPage` / `FooView` component reference inside navigator/router source. */
const SCREEN_NAME_HINT_RE = /\b([A-Z][A-Za-z0-9]{2,40}(?:Screen|Page|View))\b/g;
/** Same navigator/router path shape design-sampler ranks at 1 — always in the sample. */
const NAVIGATOR_PATH_HINT_RE = /(^|\/)[\w-]*(navigator|navigation|routes|router)\.[jt]sx?$/i;

/**
 * Best-effort screen-COUNT signal used only to judge whether a degraded
 * (fallback-derived) brief looks suspiciously thin for the repo's real size —
 * it never feeds the spec itself. Combines the static analysis's module count
 * with a scan of any sampled navigator/router file for distinct screen-shaped
 * component references, so a large app whose screens live only in a drawer/
 * route table (invisible to `present.modules`) still trips the warning below
 * even when the brief itself comes back thin.
 */
function estimateScreenSignal(analysis: AnalysisResult, sampledFiles: SampledFile[]): number {
    const analysisCount = screensFromAnalysis(analysis).length;
    let navigatorCount = 0;
    for (const f of sampledFiles) {
        if (!NAVIGATOR_PATH_HINT_RE.test(f.path)) continue;
        const names = new Set<string>();
        for (const m of f.content.matchAll(SCREEN_NAME_HINT_RE)) names.add(m[1]!);
        navigatorCount = Math.max(navigatorCount, names.size);
    }
    return Math.max(analysisCount, navigatorCount);
}

/** Log at warn when available; every real caller (pino, `request.log`) has it. */
function logWarn(log: UsageLogger | undefined, fields: Record<string, unknown>, msg: string): void {
    if (!log) return;
    if (log.warn) log.warn(fields, msg);
    else log.info(fields, msg);
}

async function extractBrief(
    deps: ConversionLlmDeps,
    input: BuildConversionSpecInput,
): Promise<SourceBrief> {
    const fallback = fallbackBrief(input.analysis);
    let rawText: string | null = null;
    let brief: SourceBrief;
    try {
        const call = (maxTokens: number): ReturnType<typeof chatCompletions> =>
            chatCompletions({
                systemPrompt: SOURCE_SUMMARY_SYSTEM_PROMPT,
                userPrompt: buildSummaryUserMessage(input.analysis, input.sampledFiles),
                apiKey: deps.apiKey,
                model: deps.model,
                maxTokens,
                temperature: TEMPERATURE,
                timeoutMs: deps.timeoutMs,
                appUrl: deps.appUrl,
                caller: 'conversion_brief',
                log: deps.log,
                onUsage: deps.onUsage,
                // Pure JSON extraction — thinking tokens would only starve the
                // completion budget and truncate the JSON (see the 550-char cutoff).
                disableReasoning: true,
            });

        let res = await call(MAX_TOKENS);
        // finish_reason "length" means the completion was CUT OFF by max_tokens,
        // not that the model produced bad JSON — a truncated 13-screen array
        // used to be indistinguishable from a malformed response and silently
        // discarded. Retry once with double the budget before falling back.
        if (res.finishReason === 'length') {
            deps.log?.info(
                { caller: 'conversion_brief', max_tokens: MAX_TOKENS, retry_max_tokens: TRUNCATED_RETRY_MAX_TOKENS },
                'conversion_brief_truncated_retry',
            );
            res = await call(TRUNCATED_RETRY_MAX_TOKENS);
        }
        rawText = res.text;
        brief = parseSourceBrief(res.text);
        // Backfill thin fields from the static analysis so the brief is never
        // emptier than what we already knew for free.
        if (brief.keyScreens.length === 0) brief.keyScreens = fallback.keyScreens;
        if (brief.notableFeatures.length === 0) brief.notableFeatures = fallback.notableFeatures;
        if (brief.designPhilosophy.styleKeywords.length === 0) {
            brief.designPhilosophy.styleKeywords = fallback.designPhilosophy.styleKeywords;
        }
    } catch (err) {
        deps.log?.info(
            {
                caller: 'conversion_brief',
                reason: (err as Error).message,
                raw_len: rawText?.length ?? 0,
                raw_snippet: rawText ? rawText.slice(0, 1500) : null,
            },
            'conversion_brief_failed',
        );
        brief = fallback;
    }

    // Even with the retry + salvage above, a brief can still come back thin
    // (LLM unavailable, both calls truncated and unrecoverable, …). When the
    // static analysis or a sampled navigator's own content says this repo has
    // more than a handful of screens, a 3-or-fewer-screen brief is a silent
    // near-empty-spec regression in the making — log it loudly instead.
    const screenSignal = estimateScreenSignal(input.analysis, input.sampledFiles);
    if (brief.keyScreens.length <= 3 && screenSignal > 3) {
        logWarn(
            deps.log,
            {
                caller: 'conversion_brief',
                key_screens_count: brief.keyScreens.length,
                screen_signal: screenSignal,
            },
            'conversion_brief_degraded_large_repo',
        );
    }

    return brief;
}

function normalizeUserPrompt(userPrompt: string | null | undefined): string | null {
    if (typeof userPrompt !== 'string') return null;
    const t = userPrompt.trim();
    if (!t) return null;
    return t.length > USER_PROMPT_MAX ? t.slice(0, USER_PROMPT_MAX) : t;
}

function resolveScaffold(targetPlatform: 'web' | 'mobile', needsData: boolean): ConversionScaffold {
    if (targetPlatform === 'mobile') return 'mobile';
    return needsData ? 'web-db' : 'web';
}

/** Max verbatim data files persisted on the spec / staged into the workspace. */
export const MAX_SOURCE_DATA_FILES = 5;
/** Total byte budget for those files. They live in a JSONB column and are written
 *  into the container, so both ends need a hard ceiling. */
export const MAX_SOURCE_DATA_FILE_BYTES = 64 * 1024;

/**
 * Re-apply the sampler's caps at the spec boundary. The sampler already bounds
 * its own output, but `buildConversionSpec` is a public entry point and the
 * result is PERSISTED — a caller passing an unbounded list must not be able to
 * write a multi-megabyte row or blow up the container write below.
 * Path-sanitized: anything absolute or containing `..` is dropped, because these
 * paths are joined onto `/app/.source/` inside the sandbox.
 */
export function boundSourceDataFiles(files: SampledFile[]): SourceDataFile[] {
    const out: SourceDataFile[] = [];
    let used = 0;
    for (const f of files) {
        if (out.length >= MAX_SOURCE_DATA_FILES) break;
        if (used >= MAX_SOURCE_DATA_FILE_BYTES) break;
        const path = typeof f?.path === 'string' ? f.path.trim().replace(/^\/+/, '') : '';
        const content = typeof f?.content === 'string' ? f.content : '';
        if (!path || !content) continue;
        if (path.split('/').includes('..')) continue;
        const cap = MAX_SOURCE_DATA_FILE_BYTES - used;
        const clipped = content.length > cap ? content.slice(0, cap) : content;
        out.push({ path, content: clipped });
        used += clipped.length;
    }
    return out;
}

/**
 * Build the full ConversionSpec: resolve routing (source/target platform),
 * summarize the source into a brief (LLM + fallback), and fold in the optional
 * user prompt. Never throws.
 */
export async function buildConversionSpec(
    deps: ConversionLlmDeps,
    input: BuildConversionSpecInput,
): Promise<ConversionSpec> {
    const routing: ConversionRouting = detectConversionRouting(input.analysis);
    const brief = await extractBrief(deps, input);

    const needsData = routing.targetPlatform === 'web' && (routing.needsData || brief.needsDataHint);
    const targetScaffold = resolveScaffold(routing.targetPlatform, needsData);

    return {
        direction: routing.direction,
        sourcePlatform: routing.sourcePlatform,
        targetPlatform: routing.targetPlatform,
        targetScaffold,
        sourceStack: describeStack(input.analysis),
        purpose: brief.purpose,
        audience: brief.audience,
        keyScreens: brief.keyScreens,
        screens: brief.screens,
        componentInventory: brief.componentInventory,
        notableFeatures: brief.notableFeatures,
        designPhilosophy: brief.designPhilosophy,
        sourceData: brief.sourceData,
        // Carried through untouched from the sampler — this is the VERBATIM half
        // of the source data (see SourceDataFile). Bounded here as well as at the
        // sampler because the spec is persisted as JSONB and replayed.
        sourceDataFiles: boundSourceDataFiles(input.sourceDataFiles ?? []),
        notableCopy: brief.notableCopy,
        needsData,
        sourceHasNoUi: routing.sourceHasNoUi,
        userPrompt: normalizeUserPrompt(input.userPrompt),
        notes: brief.notes,
    };
}

/**
 * Fill in fields a spec persisted by an EARLIER build cannot have.
 *
 * `conversion_spec` is stored as JSONB verbatim, so a row written before
 * `sourceData` / `itemColors` / `ItemColor.textColor` existed is missing them —
 * while the TypeBox mirror (ConversionSpecSchema) marks them required. Fastify
 * serializes the session response with fast-json-stringify, and a required key
 * missing from an `anyOf` branch is a HARD serialization error ("does not match
 * schema definition"), so re-reading a historical convert session would 500
 * instead of rendering. Run a persisted spec through this before it crosses the
 * HTTP boundary or is replayed into the prompt builder; a spec built by
 * buildConversionSpec is already complete and passes through unchanged.
 */
export function withPersistedSpecDefaults(spec: ConversionSpec | null): ConversionSpec | null {
    if (spec === null || typeof spec !== 'object') return null;
    const design: Partial<DesignPhilosophy> = spec.designPhilosophy ?? {};
    const itemColors = Array.isArray(design.itemColors) ? design.itemColors : [];
    // A row persisted before this migration has `componentStyle.shadow` as a bare
    // string (the old shape) rather than a ShadowStyleContract object; run it
    // through the same coercer the LLM path uses so both shapes normalize the
    // same way instead of the old string leaking through untouched.
    const legacyComponentStyle = design.componentStyle as
        | (Partial<ComponentStyleContract> & { shadow?: unknown; typography?: unknown })
        | null
        | undefined;
    const componentStyle: ComponentStyleContract = legacyComponentStyle
        ? {
              card: legacyComponentStyle.card ?? null,
              chip: legacyComponentStyle.chip ?? null,
              subtitle: legacyComponentStyle.subtitle ?? null,
              shadow: coerceShadowStyle(legacyComponentStyle.shadow),
              typography: coerceTypographyStyle(legacyComponentStyle.typography),
          }
        : { card: null, chip: null, subtitle: null, shadow: null, typography: null };
    return {
        ...spec,
        designPhilosophy: {
            ...(design as DesignPhilosophy),
            headerColor: design.headerColor ?? null,
            itemLabelColor: design.itemLabelColor ?? null,
            chipColor: design.chipColor ?? null,
            chipTextColor: design.chipTextColor ?? null,
            itemColors: itemColors.map((c) => ({ ...c, textColor: c.textColor ?? null })),
            componentStyle,
        },
        sourceData: Array.isArray(spec.sourceData) ? spec.sourceData : [],
        sourceDataFiles: Array.isArray(spec.sourceDataFiles) ? spec.sourceDataFiles : [],
        // A row persisted before `sourcePath` existed has items with no such key at
        // all; the TypeBox mirror marks it required, so backfill null the same way
        // componentStyle.typography is backfilled above.
        notableCopy: Array.isArray(spec.notableCopy)
            ? spec.notableCopy.map((c) => ({ ...c, sourcePath: c.sourcePath ?? null }))
            : [],
    };
}
