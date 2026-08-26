// Conversion prompt builder — turns a ConversionSpec into the base generation
// prompt fed to `buildAstraPrompt(prompt, { scaffold })`. This is the
// system-prompt-driven heart of the conversion: it tells Astra to rebuild the
// SAME product natively in the target stack, preserving purpose + design, and
// carries the direction-specific adaptation guidance (web→native, app→web).
//
// The stack scaffold directives (SCAFFOLD_PREAMBLE) and the always-on UI/UX
// design skill are injected by the pipeline automatically — this prompt owns the
// WHAT (product + design) and the cross-stack HOW.

import type {
    ConversionGenerationInput,
    ConversionSpec,
    SourceDataCollection,
    SourceDataFile,
} from './types.js';

/** Where the pipeline stages the source's own data files inside the workspace. */
export const SOURCE_DATA_STAGE_DIR = '.source';

function targetLabel(platform: 'web' | 'mobile'): string {
    return platform === 'mobile' ? 'a React Native (Expo) mobile app' : 'a website';
}

function sourceLabel(platform: 'web' | 'mobile'): string {
    return platform === 'mobile' ? 'a mobile app' : 'a website';
}

function bulletList(items: string[]): string {
    return items.map((i) => `- ${i}`).join('\n');
}

function designSection(spec: ConversionSpec): string {
    const d = spec.designPhilosophy;
    const lines: string[] = [];
    lines.push(
        d.palette.length > 0
            ? `- Color palette — use these EXACT values: ${d.palette.join(', ')}`
            : `- Color palette: reproduce the source's colors faithfully (match its hues, contrast, and light/dark treatment)`,
    );
    lines.push(`- Typography: ${d.typography ?? "match the source's font families, weights, and type hierarchy"}`);
    if (d.styleKeywords.length > 0) lines.push(`- Visual style: ${d.styleKeywords.join(', ')}`);
    if (d.spacing) lines.push(`- Spacing / density: ${d.spacing}`);
    if (d.tone) lines.push(`- Copy tone: ${d.tone}`);
    const roles: string[] = [];
    if (d.primaryColor) roles.push(`primary / accent / CTA = ${d.primaryColor} (buttons, links, active tabs, highlights)`);
    if (d.textColor) roles.push(`text = ${d.textColor}`);
    if (d.backgroundColor) roles.push(`background = ${d.backgroundColor}`);
    if (d.headerColor) {
        roles.push(
            `header/nav chrome = ${d.headerColor} (a SEPARATE surface color from the background — ` +
                'never collapse the two into one shared token like `bg-background` for both)',
        );
    }
    if (roles.length > 0) {
        lines.push(
            `- Color roles (apply each to its role; do NOT collapse the accent into the text color): ${roles.join('; ')}`,
        );
    }
    // `?? []` for the same reason as sourceData below: a spec replayed from the
    // conversion_spec JSONB column can predate the field.
    const itemColors = d.itemColors ?? [];
    if (itemColors.length > 0) {
        // A global palette cannot express a per-category hue. Without this the
        // model renders every tile in one colour (10 distinct category colours
        // collapsed into a uniform brown on the first production conversion).
        //
        // The label clause is conditional so a source with no per-item label colour
        // emits byte-identical text to before: the source that needed it painted
        // BLACK labels on its coloured tiles, which the global text color loses.
        const labelled = itemColors.some((c) => c.textColor);
        lines.push(
            `- Per-item colors — use these EXACT colors, one per named item, and bind each to ITS OWN item ` +
                `(do NOT substitute a palette color or reuse one color across items)` +
                (labelled
                    ? `, and where a label text color is given paint that item's own label in it: `
                    : `: `) +
                `${itemColors
                    .map((c) => (c.textColor ? `${c.name} = ${c.color} (label text ${c.textColor})` : `${c.name} = ${c.color}`))
                    .join('; ')}`,
        );
    }
    if (itemColors.length > 0 || d.itemLabelColor) {
        // A generator with no source value to copy will otherwise write a
        // WCAG-luminance `readableTextColor()` helper and pick white/dark by
        // contrast against the tile — an INVENTED value, not a reproduced one.
        // The source's own default (often a flat black on every tile) is a
        // fact to copy, not a decision to make.
        lines.push(
            '- NEVER compute a label/text color from contrast, luminance, or a WCAG-style ' +
                "`readableTextColor()`-style helper — a captured color is a value to COPY, never a " +
                'hint to derive one from. ' +
                (d.itemLabelColor
                    ? `Where an item above has no label color of its own, paint its label in the ` +
                      `source's own default instead: ${d.itemLabelColor}.`
                    : 'Where an item above has no label color of its own, use the source default ' +
                      '(plain black) rather than inventing one.'),
        );
    }
    if (d.chipColor) {
        lines.push(
            '- Chip / tag / badge / pill color — use these EXACT values for any small tag, chip, badge ' +
                `or pill UI element (ingredient tags, status pills, a category label on a card): ` +
                `background ${d.chipColor}` +
                (d.chipTextColor ? `, text ${d.chipTextColor}` : '') +
                '. Do not substitute a palette color, a computed shade, or the primary/accent color instead.',
        );
    }
    if (spec.sourceHasNoUi) {
        lines.push(
            "- The source has no existing UI to copy — design a clean, modern, purposeful interface that fits the product's purpose and the target platform's conventions",
        );
    }
    return lines.join('\n');
}

/**
 * The literal per-component-role contract (card/chip/subtitle/shadow), stated
 * as MUST-copy values rather than folded into the prose design guidance above.
 *
 * Prose guidance alone was proven insufficient: two consecutive production
 * conversions (run-004, run-005) shipped a plausible-looking but non-compliant
 * card and chip pair despite the palette/color-role fields already being
 * correct — the model reads "design philosophy" as taste to interpret, not a
 * spec to copy. This section exists to remove that interpretation gap for the
 * handful of components a source reuses everywhere (its card, its chips, its
 * section subtitles). Returns null when the spec carries no component-style
 * facts at all (nothing to say), so the caller can omit the section entirely.
 *
 * `?? null` on the read: a spec replayed from the conversion_spec JSONB column
 * can predate this field, same reasoning as `sourceData ?? []` below.
 */
function componentContractSection(spec: ConversionSpec): string | null {
    const cs = spec.designPhilosophy.componentStyle ?? null;
    if (!cs) return null;
    const lines: string[] = [];

    if (cs.card) {
        const c = cs.card;
        const facts: string[] = [];
        if (c.backgroundColor) facts.push(`background ${c.backgroundColor}`);
        if (c.titleColor) facts.push(`title text color ${c.titleColor}`);
        if (c.titleAlign) facts.push(`title ${c.titleAlign}-aligned`);
        if (c.titleBold) facts.push('title bold');
        if (c.metaUppercase) {
            facts.push(
                'the meta/subtitle row rendered UPPERCASE IN CODE (e.g. via `.toUpperCase()` or a ' +
                    'text-transform), not merely styled to look that way',
            );
        }
        if (c.verticalLayout === true) {
            facts.push('the image stacked ABOVE the content as a vertical card — never a horizontal list row');
        } else if (c.verticalLayout === false) {
            facts.push('the image placed BESIDE the content as a horizontal row — never a stacked vertical card');
        }
        if (facts.length > 0) {
            lines.push(
                `- Card component (the recurring list-item/product/post/entry card) — copy exactly, ` +
                    `this is a fixed spec, not a starting point: ${facts.join('; ')}.`,
            );
        }
    }

    if (cs.chip) {
        const c = cs.chip;
        const facts: string[] = [];
        if (c.backgroundColor) facts.push(`background ${c.backgroundColor}`);
        if (c.textColor) facts.push(`text ${c.textColor}`);
        if (c.radiusPx !== null) facts.push(`${c.radiusPx}px corner radius`);
        if (facts.length > 0) {
            lines.push(
                `- Chip / tag / badge / pill component — copy exactly: ${facts.join('; ')}. NEVER invert ` +
                    'this background/text pair (a dark fill with light text when the spec says the opposite ' +
                    'is the exact inverse of the source, not a stylistic choice).',
            );
        }
    }

    if (cs.subtitle) {
        const s = cs.subtitle;
        const facts: string[] = [];
        if (s.color) facts.push(`color ${s.color}`);
        if (s.align) facts.push(`${s.align}-aligned`);
        if (s.underline) facts.push('a ~2px underline rule drawn beneath it');
        if (facts.length > 0) {
            lines.push(
                `- Subtitle / section-label component (e.g. a card section heading like "Ingredients" or ` +
                    `"Steps") — copy exactly: ${facts.join('; ')}.`,
            );
        }
    }

    if (cs.shadow) {
        const s = cs.shadow;
        const facts: string[] = [];
        if (s.offsetX !== null || s.offsetY !== null) facts.push(`offset ${s.offsetX ?? 0}px/${s.offsetY ?? 0}px`);
        if (s.blurPx !== null) facts.push(`blur ${s.blurPx}px`);
        if (s.color) facts.push(`color ${s.color}`);
        const cssValue =
            s.raw ??
            (s.offsetX !== null && s.offsetY !== null
                ? `${s.offsetX}px ${s.offsetY}px ${s.blurPx ?? 0}px ${s.color ?? 'rgba(0,0,0,0.4)'}`
                : null);
        if (s.hard) {
            // The signature "neubrutalist" / hard-offset-shadow signal proved the
            // highest-value visual-identity check for a subject that has one, and
            // proved the easiest to lose: two consecutive conversions of the same
            // subject shipped `box-shadow: none` or, at best, a generic soft/blurred
            // shadow, despite the free-text `shadow` field already existing.
            lines.push(
                `- Elevation — the source uses a HARD, solid, NON-BLURRED offset shadow (a flat block ` +
                    `offset behind the element, NOT a blurred CSS elevation shadow)` +
                    (facts.length > 0 ? `: ${facts.join(', ')}` : '.') +
                    (cssValue ? ` Render it as \`box-shadow: ${cssValue}\`` : ' Render it as a solid box-shadow') +
                    ' (or an equivalent solid offset block/pseudo-element) on every tile AND card — a ' +
                    'soft/blurred shadow, or `box-shadow: none`, is the exact miss to avoid.',
            );
        } else if (cssValue) {
            lines.push(
                `- Elevation — apply this exact shadow to every tile AND card: \`box-shadow: ${cssValue}\`. ` +
                    'Do not drop it or substitute a smaller/larger default.',
            );
        }
    }

    if (cs.typography) {
        const t = cs.typography;
        const facts: string[] = [];
        if (t.headingFamily) facts.push(`headings in ${t.headingFamily}`);
        if (t.bodyFamily) facts.push(`body text in ${t.bodyFamily}`);
        if (t.weightPattern) facts.push(t.weightPattern);
        if (facts.length > 0) {
            lines.push(typographyContractLine(spec.targetPlatform, facts, t.substitute));
        }
    }

    return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * The typography line, escalated to NON-NEGOTIABLE + a concrete wiring instruction.
 *
 * A production conversion carried this exact contract (headingFamily/bodyFamily/
 * substitute all populated) all the way to the prompt and still shipped Tailwind's
 * default `ui-sans-serif, system-ui` stack: naming a substitute in prose ("load
 * Montserrat instead") gave the model nothing MECHANICAL to do, so it did nothing.
 * Two more failure modes made the old wording actively wrong to follow literally:
 * this build sandbox has NO network access, so `next/font/google` — the obvious
 * reading of "load a Google Fonts substitute" — hangs the build/page forever with
 * no error (the same offline constraint the web-experience template's 3D rules
 * already forbid `next/font/google` for); and the target may be mobile, where
 * `tailwind.config.ts` does not exist at all. This now: (1) names the forbidden
 * APIs explicitly so the model can't reach for the obvious-but-broken one; (2)
 * gives a copy-pasteable, platform-correct wiring step instead of a vague verb;
 * (3) demands the class/style is actually APPLIED sitewide, not just declared.
 */
function typographyContractLine(
    targetPlatform: ConversionSpec['targetPlatform'],
    facts: string[],
    substitute: string | null,
): string {
    if (!substitute) {
        return (
            `- Typography pairing (NON-NEGOTIABLE) — do not fall back to a system-ui/Tailwind ` +
            `default stack: ${facts.join('; ')}.`
        );
    }
    const wiring =
        targetPlatform === 'mobile'
            ? `add the family to the shared theme/typography tokens file (the ONE place every screen ` +
              `already reads its text styles from) and apply it there — never leave it named only in a ` +
              `comment, and never reach for \`expo-font\`/\`@expo-google-fonts/*\` to fetch it: this ` +
              `build sandbox has NO network access, so a font load that requires a download will hang ` +
              `forever with no error`
            : `add \`fontFamily: { heading: [...], body: [...] }\` to \`tailwind.config.ts\` naming that ` +
              `stack, then apply \`font-heading\`/\`font-body\` to the actual heading and body elements ` +
              `SITEWIDE, not just the hero — and never reach for \`next/font/google\`, a ` +
              `\`<link>\` to fonts.googleapis.com, or any remote \`@font-face\` URL: this build sandbox ` +
              `has NO network access, so a font fetch hangs the build/page forever with no error`;
    return (
        `- Typography pairing (NON-NEGOTIABLE) — do not fall back to a system-ui/Tailwind default ` +
        `stack: ${facts.join('; ')}. The exact family is very likely unavailable offline here — ` +
        `approximate it with ${substitute} or an equivalent OS-installed WEBSAFE font (Georgia, ` +
        `Verdana, Trebuchet MS, "Arial Narrow", Impact, Courier New, …), and ${wiring}. Naming a font ` +
        'in prose without wiring it into a real, rendered style is the exact miss to avoid.'
    );
}

/**
 * The source's own catalogue, rendered for 1:1 reproduction.
 *
 * The generating model never sees the source repo — only this prompt — so content
 * that is absent here gets INVENTED: the first production conversion of a recipe
 * site shipped 18 fabricated recipes and matched only 2 of the 10 source titles.
 * Deliberately DB-word-free (no "persist"/"database"/"store … db"): this section is
 * emitted for every conversion, and pipeline.service's promptNeedsDatabase heuristic
 * reads the whole prompt to pick the scaffold.
 */
function sourceDataSection(collections: SourceDataCollection[]): string {
    const blocks = collections
        .map((c) => {
            const items = c.items
                .map((i) => {
                    const fields = Object.entries(i.fields)
                        .map(([k, v]) => `${k}: ${v}`)
                        .join('; ');
                    return fields ? `- ${i.name} — ${fields}` : `- ${i.name}`;
                })
                .join('\n');
            return `### ${c.name} (${c.items.length})\n${items}`;
        })
        .join('\n\n');
    return (
        'Seed the build with EXACTLY the content below — it is the real product data, ' +
        'not sample copy. Reproduce every name/title character-for-character as written ' +
        'here, with its listed fields, in this order. Invent nothing, rename nothing, ' +
        'translate nothing, add no extra entries, and drop none: the count per collection ' +
        'in the build MUST equal the count shown here. Where a field lists ids or ' +
        'categories, wire that link up too — an item that belongs to several categories ' +
        'appears under EVERY one of them, and a category lists EVERY item that names it. ' +
        'These are ALSO the only fields allowed to become UI: never invent a badge, pill, ' +
        'label, icon or filter for a field the source data model has that is not listed ' +
        "above for that item — an omitted field was deliberately left out because no source " +
        'screen ever displays it, so rendering it would be a fabrication, not a ' +
        'reproduction.\n\n' +
        blocks
    );
}

/**
 * Persistent, always-rendered UI copy (banners, empty states, footers) that is
 * NOT a screen's main content but is unconditionally visible — rendered as an
 * explicit MUST-render list, the same treatment sourceDataSection gives entity
 * rows. A production app→web conversion dropped a source's live "this app is
 * not being used in $YEAR, go to X.com" banner entirely: it read as chrome
 * worth cleaning up rather than real, load-bearing UI copy the brief demands.
 *
 * Each item is fenced as a literal block (not an inline quoted string) — a
 * production run carried this exact copy into a plain `- Label: "text"` line
 * and the generator still rendered a plausible-sounding PARAPHRASE with the
 * WRONG domain (the text was itself already wrong at extraction, but the
 * render side is hardened too: an inline quoted string reads as a description
 * to restate in your own words, not a byte sequence to reproduce). The fence
 * plus "character for character" removes that reading.
 */
function notableCopySection(items: ConversionSpec['notableCopy']): string {
    const blocks = items
        .map((i) => `### ${i.label}\n\`\`\`\n${i.text}\n\`\`\``)
        .join('\n\n');
    return (
        'The following is persistent, ALWAYS-rendered UI copy in the source — not decoration, ' +
        'not a placeholder, and not optional chrome to clean up. Each item below is fenced as a ' +
        'LITERAL block: render it EXACTLY, character for character, including every URL/domain, ' +
        'on the corresponding screen — do NOT soften, shorten, translate, paraphrase, or drop it, ' +
        "even if it reads as a disclaimer, an offer to leave the app, or otherwise doesn't fit a " +
        "polished redesign — that judgment isn't yours to make; the source ships it unconditionally " +
        'and the rebuild must too. Treat the fenced text as a byte sequence to copy, not a ' +
        'description to restate in your own words.\n\n' +
        blocks
    );
}

/**
 * Point the agent at the source data files staged in the workspace.
 *
 * The digest above is bounded — a row's name and a handful of fields — so it can
 * carry WHICH items exist but never their bodies. Run-003 proved the gap: all 10
 * source meal titles came back exactly right, and every body was re-imagined
 * (durations wrong, ingredients and steps matching nothing) with an empty image
 * URL on all 10. The files themselves are the only thing that closes that, so the
 * pipeline stages them verbatim and this tells the agent they are there.
 *
 * Deliberately DB-word-free, for the same reason as sourceDataSection: this whole
 * prompt feeds pipeline.service's promptNeedsDatabase scaffold heuristic.
 */
function sourceDataFilesSection(files: SourceDataFile[]): string {
    const list = files.map((f) => `- ${SOURCE_DATA_STAGE_DIR}/${f.path}`).join('\n');
    return (
        `The original app's own data files have been copied into \`${SOURCE_DATA_STAGE_DIR}/\` in ` +
        'this workspace, at their original paths:\n' +
        `${list}\n\n` +
        'READ THEM, then transform their contents into this build\'s seed/data layer ' +
        'VERBATIM — every item, every field, every image URL, exactly as written there. ' +
        'Copy the real values: the real titles, the real descriptions, the real durations ' +
        'and prices and ratings, the real ingredient and step lists, the real ids and the ' +
        'links between collections, and the real remote image URLs (never a placeholder, ' +
        'never a substitute stock photo, never an empty string). Invent nothing and ' +
        'summarize nothing: if a row has 9 ingredients, yours has the SAME 9. Translate the ' +
        "shape into the target stack's idiom — rename the module, change the export style, " +
        'add the types — but never the CONTENT.\n' +
        `\`${SOURCE_DATA_STAGE_DIR}/\` is READ-ONLY REFERENCE MATERIAL and is excluded from ` +
        'the delivered build: never import from it at runtime, never ship it, and never edit ' +
        "it. Everything you take from it must end up in the app's own files."
    );
}

function adaptationSection(spec: ConversionSpec): string {
    if (spec.targetPlatform === 'mobile') {
        return (
            'Adapt the website to a native mobile experience: use bottom-tab + stack navigation ' +
            '(expo-router), touch-friendly hit targets, ScrollView/FlatList instead of scrolling ' +
            'divs, native TextInput / Pressable controls, and safe-area insets. There are NO hover ' +
            'states or page URLs on mobile — translate hover/click affordances into press states and ' +
            'navigation. Reproduce the palette and typography exactly using StyleSheet/theme tokens. ' +
            'If the product stores user data (accounts, saved items, progress), persist it on-device ' +
            '(AsyncStorage) so it survives app restarts, and make any sign in / sign up actually work. ' +
            'The app MUST open directly into the tab navigator: replace the starter template home ' +
            'screen so no "Welcome" scaffold placeholder remains, and build every listed screen fully. ' +
            'Wrap the tab bar and screens in SafeAreaView so tab labels and content are never clipped ' +
            'by the notch or home indicator. Screens pushed over the tabs (detail, cart, create, ' +
            'account, auth) get a header with a working Back control. Sign in / Sign up are branded: ' +
            'an elevated card with the app wordmark, labeled inputs with leading icons, and a ' +
            'primary-color CTA. Give the bottom tab bar real vector icons (lucide-react-native or ' +
            '@expo/vector-icons), NOT text or emoji glyphs, with enough height plus bottom ' +
            'safe-area padding that icons and labels are never clipped. In every list or grid card ' +
            '(recipes, products, etc.) render the item photo at the top of the card using the SAME ' +
            'Image binding the detail screen uses, so cards are never empty image boxes. Never put ' +
            'literal escaped text (a backslash-n, stray quotes) into rendered JSX; use real line ' +
            'breaks or separate Text elements.'
        );
    }
    // app → web. Deliberately as prescriptive as the mobile branch above: the
    // first production app→web conversion scored Design 48 / UX 42 because the
    // model invented a marketing landing page, shipped a subset of the source's
    // categories, and left the drawer-only screens with no way to reach them.
    return (
        'Adapt the app to the web: a responsive layout that works from mobile widths up to desktop, ' +
        'real routes/pages, keyboard and mouse affordances, and accessible, SEO-friendly pages. ' +
        'Reproduce the palette and typography exactly.\n' +
        '- Map pages 1:1 onto the source screens listed above. This is the SAME product on a new ' +
        'platform, NOT a promo site for it: do NOT invent a marketing or landing page, a hero with a ' +
        'tagline, testimonials, pricing, "features"/"how it works" strips, a newsletter box or a ' +
        'footer CTA that the source does not have. Add a home route only if the source has no entry ' +
        "screen, and then make it the source's own first screen.\n" +
        "- Keep the source's screen chrome and structure: the same section order, titles, labels and " +
        'copy each source screen uses. Translate a mobile header / back affordance into a web header ' +
        'plus breadcrumb or browser navigation — do not redesign the screen.\n' +
        // NB: avoid the word "persistent" here — pipeline.service's
        // promptNeedsDatabase heuristic matches /persist(ent)?/ and would swap a
        // non-data-driven conversion onto the DB scaffold.
        '- A site header present on EVERY page navigates to EVERY screen listed above, including ones ' +
        'the source reaches only from a drawer, side menu or overflow menu (favorites, saved, filters, ' +
        'settings). No listed screen may be unreachable from the UI.\n' +
        '- Every header/nav link MUST show a visible custom focus ring on keyboard focus — add ' +
        '`focus-visible:ring-2` (plus an offset, using the primary/accent color or the project\'s own ' +
        'ring token) to each header nav Link\'s className. Do not rely on the browser\'s default outline: ' +
        'a dark or brand-colored header often renders the default outline nearly invisible, and the ' +
        "header is the ONE component this regularly ships without a ring even when tiles and cards " +
        'already have one — check it specifically, by tabbing through the header, before considering ' +
        'the build done.\n' +
        '- Carry the COMPLETE source dataset. Every category, item, product or entry present in the ' +
        "source's data files must exist in the build — count them and name them exactly as the source " +
        'does. Never ship a representative subset, a placeholder row or renamed stand-ins. Where ' +
        'per-item colors are listed above, bind each to ITS OWN item.\n' +
        '- Give every interactive element visible hover, focus-visible and active states (plus disabled ' +
        'where it applies). Never remove focus outlines — keyboard focus must always be visible.'
    );
}

/**
 * Build the base conversion prompt. Deterministic; safe to snapshot in tests.
 * For a web target that needs data, embeds explicit persistence/auth directives
 * so the pipeline's `promptNeedsDatabase` heuristic selects the DB-backed
 * scaffold and the model wires a real database.
 */
export function buildConversionBasePrompt(spec: ConversionSpec): string {
    const parts: string[] = [];
    // A spec REPLAYED from the conversion_spec JSONB column can predate this field
    // (resume / re-generate reads the stored spec verbatim), and `undefined.length`
    // would abort the generation rather than merely omit a section.
    const sourceData = spec.sourceData ?? [];

    parts.push(
        `Recreate this product as ${targetLabel(spec.targetPlatform)}. It is currently ` +
            `${spec.sourceStack} — ${sourceLabel(spec.sourcePlatform)}. Preserve its PURPOSE and ` +
            `DESIGN PHILOSOPHY, but rebuild the experience NATIVELY for the target stack. Do NOT port or ` +
            `copy the source code (the stacks differ) and do NOT ship a thin wrapper or a placeholder — ` +
            `build a real, polished, fully working ${spec.targetPlatform === 'mobile' ? 'app' : 'website'}.`,
    );

    // LANGUAGE. Stated even though a conversion always lands on one of our own
    // all-TypeScript templates: the source repo is right there in the workspace
    // (`.source/`), it can be a JavaScript project, and "recreate this product"
    // is exactly the instruction under which a model copies its file extensions
    // across. Server-side code we emit is TypeScript on every path — see
    // sandbox/ts-only-gate.ts.
    //
    // Held to the same DB-word-free bar as the guardrails in adaptationSection:
    // this whole prompt flows through pipeline.service's `promptNeedsDatabase`
    // heuristic, so no "persist"/"database"/"sign in" phrasing may appear here or
    // a non-data-driven conversion silently lands on the web-crud-db scaffold.
    parts.push(
        '## Language\n' +
            'Write TypeScript. Every file you create that runs on a server — API route handlers, ' +
            'data-access modules, schema, seed routes, server-side utilities — must be a typed `.ts` ' +
            'file, never `.js`/`.jsx`/`.cjs`/`.mjs`, regardless of what the source product was ' +
            'written in. The only JavaScript files allowed are build/tool configs that must stay ' +
            'JavaScript by convention (`*.config.js`, `*.config.mjs`).',
    );

    const purpose = spec.audience ? `${spec.purpose} Primary audience: ${spec.audience}.` : spec.purpose;
    parts.push(`## Product purpose\n${purpose}`);

    if (spec.screens.length > 0) {
        const blocks = spec.screens
            .map((s) => (s.layout ? `### ${s.name}\n${s.layout}` : `### ${s.name}`))
            .join('\n\n');
        parts.push(`## Screens to recreate (build each faithfully — match its layout)\n${blocks}`);
    } else if (spec.keyScreens.length > 0) {
        parts.push(`## Screens / flows to recreate\n${bulletList(spec.keyScreens)}`);
    }
    if (spec.notableFeatures.length > 0) {
        parts.push(`## Key features to preserve\n${bulletList(spec.notableFeatures)}`);
    }
    if (spec.componentInventory.length > 0) {
        parts.push(`## UI components / patterns to carry over\n${bulletList(spec.componentInventory)}`);
    }
    if (sourceData.length > 0) {
        parts.push(`## Source data to reproduce EXACTLY\n${sourceDataSection(sourceData)}`);
    }
    // Same `?? []` reason as sourceData: a spec replayed from the conversion_spec
    // JSONB column can predate this field, and `undefined.length` would abort the
    // generation rather than merely omit a section.
    const sourceDataFiles = spec.sourceDataFiles ?? [];
    if (sourceDataFiles.length > 0) {
        parts.push(`## The source's own data files (in this workspace)\n${sourceDataFilesSection(sourceDataFiles)}`);
    }

    // Same replay-safety reason as sourceData/sourceDataFiles above.
    const notableCopy = spec.notableCopy ?? [];
    if (notableCopy.length > 0) {
        parts.push(`## Notable copy to render verbatim\n${notableCopySection(notableCopy)}`);
    }

    parts.push(`## Design philosophy to preserve\n${designSection(spec)}`);
    const componentContract = componentContractSection(spec);
    if (componentContract) {
        parts.push(
            '## Component contract — copy these EXACT values (a fixed spec, not a style ' +
                `suggestion)\n${componentContract}`,
        );
    }
    parts.push(`## Target adaptation\n${adaptationSection(spec)}`);

    if (spec.needsData) {
        parts.push(
            '## Data & accounts\n' +
                'This product is data-driven: persist all application data in the database (Postgres) ' +
                'through the provided data layer, and if it has sign in / sign up implement real ' +
                'authentication — never mock data, in-memory arrays, or fake success.\n' +
                "- SEED the database with the source's complete dataset (every category and item, with " +
                'their exact names and colors) so every page is populated on first load — an empty table ' +
                'is a failed conversion.\n' +
                '- Read through the data layer at REQUEST time exactly the way the starter scaffold does ' +
                "(`export const dynamic = 'force-dynamic'`, call the db getter inside the request-time " +
                'function, never at module top level or during the build).\n' +
                '- Wrap each read in try/catch and degrade to an empty/skeleton state rather than a 500 ' +
                'or a crash, so a preview that boots before the database is ready still renders. The ' +
                'database is the source of truth — a fallback is for the moment before it is reachable, ' +
                'never a substitute for wiring it up.' +
                (sourceData.length === 0
                    ? '\n- NO static catalogue could be extracted from the source for this build (most ' +
                      'likely because it fetches its content from a live/remote API that could not be ' +
                      'read during analysis, or ships no local data files at all). This does NOT excuse ' +
                      'an empty seed: you MUST still write `app/seed/route.ts` to insert a plausible, ' +
                      "structurally faithful catalogue for every data-backed screen listed above — " +
                      'synthesize realistic-looking rows (real-sounding names, dates, times, locations, ' +
                      'descriptions that fit the product\'s purpose) shaped exactly like what that ' +
                      'screen\'s own layout describes it showing, in a quantity that actually populates ' +
                      'a list/grid/detail view (never fewer than 3-5 rows per collection, never a ' +
                      'literal 0). A seed that runs, returns 200, and leaves every table at 0 rows is a ' +
                      'FAILED conversion even when every route renders without crashing — do not ship a ' +
                      '"coming soon" / "no items to show yet" empty state as a substitute for content a ' +
                      "screen's own description says it displays."
                    : ''),
        );
    }

    if (spec.targetPlatform === 'mobile' && !spec.needsData) {
        parts.push(
            '## Sample content (no backend in this build)\n' +
                'Seed rich, REALISTIC in-app sample data in a dedicated seed/store module and render ' +
                'it on EVERY screen — never an empty state or a placeholder-only screen. Populate the ' +
                'lists, the detail screens, the cart (2-3 items with a real order summary + total), ' +
                'favorites, and the profile with representative content. Every item that has a photo ' +
                'MUST render a real remote image via a working https URL (no grey placeholders). Wire ' +
                'the interactive controls (search, filters, tab switches, add-to-cart, favorite ' +
                'toggles, quantity steppers) to the seeded in-memory state so they visibly respond. ' +
                'Render seeded content IMMEDIATELY — never leave a screen stuck in a loading skeleton ' +
                'or spinner. Any content the original fetches from a data source (hero carousels, ' +
                '"trending"/"popular"/"featured" rows, dashboards, feeds) must be seeded locally and ' +
                'resolved SYNCHRONOUSLY from the seed (loading state starts false) — never await a ' +
                'network request that cannot complete without a backend.' +
                // "Seed rich, REALISTIC sample data" reads as licence to invent a
                // catalogue, which is exactly the failure the source-data section
                // exists to stop. Point the seed module at that data when we have it.
                (sourceData.length > 0
                    ? ' The seed module\'s content IS the source data listed above — copy those entries ' +
                      'verbatim and invent extra content only for what the source has no data for (a ' +
                      'demo cart, the signed-in demo user).'
                    : ''),
        );
    }

    if (spec.targetPlatform === 'web') {
        // Run-003 (app→web, 70/78) shipped the exact hexes into a `getGradient`
        // helper and painted every category tile with a two-stop gradient, left
        // every tile label white even though itemColors carried a black
        // textColor, and wrote `sm:grid-cols-2` — which is ONE column at the
        // 390px phone width the source lays out 2-up at. Each line below is that
        // regression stated as a prohibition.
        //
        // Held to the same DB-word-free bar as the guardrails in
        // adaptationSection: this whole prompt flows through pipeline.service's
        // promptNeedsDatabase heuristic, so no "persist"/"store … db"/"sign in"
        // phrasing may appear here or a non-data-driven conversion silently
        // lands on the web-crud-db scaffold.
        parts.push(
            '## Web UI rules\n' +
                '- Paint every color listed above as a FLAT, SOLID value, exactly as given. Do NOT ' +
                'derive a gradient, tint, shade, darker/lighter variant or translucent overlay from a ' +
                'hex, and do NOT write a helper that turns one color into a gradient pair. Use ' +
                '`background-color: <the exact hex>` — never `linear-gradient(...)`, never a ' +
                '`bg-gradient-to-*` / `from-* via-* to-*` utility. The exact hex must be what actually ' +
                'renders.\n' +
                "- Where a per-item label text color is listed above, that item's label MUST render in " +
                'it. Set the tile background and its label color TOGETHER from the same item record, so ' +
                'the pair travels as one — a global text color, an inherited theme default, or a ' +
                '`text-white` / `text-black` utility must never override it. A label that is invisible ' +
                'against its own tile is a failed conversion.\n' +
                '- Grid density is set at the BASE (mobile-first) breakpoint. If the source shows N ' +
                'columns at phone width (~390px), write the N-column class UNPREFIXED — `grid-cols-2`, ' +
                'NOT `sm:grid-cols-2` or `md:grid-cols-2` — and use responsive prefixes only to ADD ' +
                'columns on wider screens. A source grid that is 2-up on a phone and renders 1-up at ' +
                '390px is wrong.\n' +
                '- Every page/route sets a real, specific <title> (and a matching meta description) ' +
                "naming that page and the product — never the starter scaffold's placeholder title.\n" +
                '- Any client-side state kept in browser storage (favorites, cart, theme, filters) must ' +
                'read that storage inside a `useEffect` AFTER mount, never inside a `useState` ' +
                'initializer or during the first render — the server always renders the empty/default ' +
                'value, so reading storage synchronously on the client produces a hydration mismatch ' +
                'and can leave a toggle control showing the wrong state. Start state empty/default, ' +
                'load it in an effect, and gate any UI whose content depends on it behind a `mounted` ' +
                'flag so the first client render matches the server exactly.\n' +
                '- Where a component contract is given above (card/chip/subtitle/shadow), those values ' +
                'are literal — copy them into the actual rendered className/style, not into a comment or ' +
                'an unused token. A component still using the theme default after the contract names an ' +
                "exact value for its role is a failed conversion.\n" +
                '- Keyboard focus must always be visible on EVERY interactive element, the header/nav ' +
                'links most of all — verify by tabbing through the page, not just by adding a ' +
                '`focus-visible` class and assuming it renders.',
        );
    }

    if (spec.targetPlatform === 'mobile') {
        parts.push(
            '## Mobile UI rules\n' +
                '- Filter / category / sort chips are COMPACT pills: a fixed height (~36-40px) and ' +
                'content-sized width, in a horizontal wrapping row or a horizontal ScrollView. NEVER ' +
                'give a chip flex:1 or let it stretch to the container height (no tall vertical bars).\n' +
                // The source rendered its category grid 2-up at 390px; the conversion
                // stacked it 1-up, which halves the content visible on first screen and
                // reads as a different product. Phone width is the SOURCE's width here —
                // a website's own mobile breakpoint is the layout to match, not desktop.
                '- MATCH THE GRID DENSITY the source shows at phone width (~390px): if the source ' +
                'lays out N columns there, render N columns — do NOT collapse a 2-up grid of ' +
                'category/product/recipe cards into a single column, and do not widen a 1-up list ' +
                'into a grid.\n' +
                '- Bind EVERY card / list / thumbnail image (home "featured", recipe cards, product ' +
                'cards) with the same working <Image source={{ uri }} /> pattern the detail screen ' +
                'uses — never a grey placeholder box, and keep any title overlay inside the image bounds.\n' +
                '- Seed a SIGNED-IN demo user so account / profile screens show the real profile ' +
                'dashboard (name, email, member-since, stats, Sign Out) — not a logged-out gate.\n' +
                '- The bottom tab bar respects the safe-area inset (extra bottom padding) so icons and ' +
                'labels are never clipped by the home indicator.\n' +
                '- Give each item its OWN distinct, subject-appropriate image (e.g. a single vertical ' +
                'poster per movie) — never reuse one generic collage / stock photo across many items.\n' +
                '- Every card in a list or grid renders its image and text even far down a long or ' +
                'virtualized list — give cards a fixed size / aspect-ratio so later rows never collapse ' +
                'into empty boxes.\n' +
                '- Format numbers for display (round + add units) and clamp text so a value never ' +
                'overflows its card — show a rounded value like 35h, not 2114.7000001.',
        );
    }

    if (spec.userPrompt) {
        parts.push(`## Additional user instructions (follow these)\n${spec.userPrompt}`);
    }

    return parts.join('\n\n');
}

/**
 * Resolve everything the generation pipeline needs to run this conversion: the
 * target platform (drives the Anton/Dax engine), the scaffold to stage, and the
 * base prompt. Pass `platform` + `prompt` to `runGenerationInWarmContainer`; the
 * pipeline stages `scaffold` and prepends its preamble via `buildAstraPrompt`.
 */
export function resolveConversionGeneration(spec: ConversionSpec): ConversionGenerationInput {
    return {
        platform: spec.targetPlatform,
        scaffold: spec.targetScaffold,
        prompt: buildConversionBasePrompt(spec),
        // `?? []` — a spec replayed from the conversion_spec JSONB column can
        // predate this field; the caller must still get a list to stage.
        sourceDataFiles: spec.sourceDataFiles ?? [],
    };
}
