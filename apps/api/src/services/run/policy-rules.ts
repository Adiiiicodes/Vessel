// Prompt POLICY, part 1 of 3: the rule constants.
//
// Every one of these was a module-private const in `sandbox/pipeline.service.ts`,
// interleaved with container plumbing, and the ONE defect T106 fixed came from
// exactly that: a rule sitting 1,400 lines away from the block that contradicted
// it, with nothing in between that a reader would think to compare. They are
// exported now — not because anything else should reach for a single rule, but
// because `policy.test.ts` reads EVERY block's text and asserts that no two of
// them argue.
//
// Split across three files only to keep each one readable; `policy.ts` is the
// module, and it re-exports all of this.

import { VERIFY_BUILD_INSTRUCTION } from '../sandbox/verify-build.js';

/**
 * Motion level from the composer's standard/animated/3D selector. Web-only:
 * 'animated' and '3d' both stage the `web-experience` template (pre-built
 * motion + 3D component library) and inject MOTION_RULE; '3d' additionally
 * injects THREE_D_RULE. 'standard' is the unchanged default.
 */
export type MotionLevel = 'standard' | 'animated' | '3d';

/**
 * Fold the old Anton-specific structured request fields (Figma design
 * reference, staged image attachments, partial/extend-mode context) into the
 * plain-text prompt Astra (opencode) receives. `AstraRunSpec` has no
 * structured equivalents — opencode is a general filesystem-aware coding
 * agent driven purely by `prompt` + `directory`, so pointing it at what's
 * already staged in the workspace is sufficient for it to pick them up.
 * Exported for unit testing.
 */
/**
 * Sharp scaffold directives prepended to the prompt. opencode DOES auto-load the
 * template's AGENTS.md, but DeepSeek followed it only loosely and wrote a raw
 * static `app/*.html` instead of editing the Next.js page. The user message is
 * the strongest signal, so restate the non-negotiables here.
 */
/**
 * Prepended (as the last bullet) to every scaffold preamble. Kills the AI-hype
 * marketing voice in generated copy — the #1 tell that a site/app was written by
 * an AI. The copywriting skill already bans this, but it is NOT reliably injected
 * (only the ui-ux-design skill is), so restate it in the prompt where it always
 * lands.
 */
export const NO_HYPE_COPY_RULE =
  '- Write ALL user-facing copy (headlines, subheads, buttons, feature blurbs, empty ' +
  'states, toasts, seed data) the way a real person writes for a real product: plain, ' +
  'specific, concrete. Do NOT use marketing hype or AI-buzzword adjectives — banned ' +
  'outright: "revolutionary", "cutting-edge", "world-class", "game-changing", "seamless", ' +
  '"unleash", "elevate", "empower", "supercharge", "unlock", "transform your", "next-level", ' +
  '"effortless", "one-stop", "seamlessly", "harness the power", plus gratuitous exclamation ' +
  'marks. Hype reads as AI-generated — state the concrete benefit plainly instead.\n' +
  // THE TRUTH BOUNDARY. Demonstration data is design material and should be authored
  // at full fidelity; a commercial CLAIM is not, and a fabricated one is a trust
  // problem for whoever ships this site, not a style problem.
  '- NEVER invent commercial or factual claims — prices, customer or partner names, logos, ' +
  'benchmarks, certifications, review counts, awards, or capabilities the product does not have. ' +
  'Sample and demo data may be authored at full fidelity; a claim about the real world may not.\n';

// DESIGN + PRODUCT SKILL ROUTING. opencode shows the model only each skill's `name`
// and `description` and loads the body ON DEMAND, so a skill the prompt never names
// is a skill the model never reads. `ui-ux-design` is the one exception — it is
// force-injected into every session — which is exactly why everything below has to
// be called for by name.
/**
 * TYPOGRAPHY. Applies to EVERY web tier, not just motion builds.
 *
 * The web templates shipped with NO font setup at all — no `next/font`, no
 * `fontFamily` in the Tailwind config, no `font-family` in globals.css — so
 * every generated site fell back to the OS default sans stack and read as
 * unstyled however good the layout was. That was not an oversight so much as a
 * dead end: `next/font/google` fetches at BUILD time and the sandbox is offline,
 * so the obvious approach hangs forever with no error (the same trap as drei's
 * `<Environment preset>`), and whoever hit it evidently backed out and shipped
 * nothing.
 *
 * The templates now ship the `geist` package, whose .woff2 files live inside
 * node_modules — zero network — wired through `--font-geist-sans` /
 * `--font-geist-mono` onto `font-sans` / `font-mono`. So the baseline is already
 * a real typeface; this rule is about USING type well on top of that, which is
 * the part no package can do.
 */
export const TYPOGRAPHY_RULE =
  '- TYPOGRAPHY IS A DESIGN DECISION, NOT A DEFAULT. The template already loads a real typeface ' +
  '(Geist, via `next/font` from the `geist` package — already wired in app/layout.tsx and ' +
  'tailwind.config.ts). NEVER import from `next/font/google`: the sandbox is offline, that fetch ' +
  'hangs forever, and the page never renders with a green build and a clean console. If a brief ' +
  'genuinely needs a different voice, use a family that ships its own files in node_modules.\n' +
  '- Type is most of what makes a page look designed, so treat it deliberately: set a real scale ' +
  '(a display size that is genuinely large — `text-6xl`/`text-7xl`/`text-8xl` on a hero, not ' +
  '`text-3xl`), tighten display tracking (`tracking-tight`/`tracking-tighter`) and loosen small ' +
  'caps labels (`tracking-[0.2em] uppercase text-xs`), and keep body copy at a readable measure ' +
  '(`max-w-prose` or `max-w-2xl`, `leading-relaxed`). Contrast the weights hard — a 600/700 ' +
  'display against a 400 body reads as art direction; everything at one weight reads as a draft.\n' +
  '- Never leave headings at browser defaults, never centre long body copy, and never set body ' +
  'text below 16px.\n';

export const VISUAL_DIRECTION_RULE =
  '- VISUAL DIRECTION: before writing any styling, load the `art-direction` skill, pick ONE named ' +
  'visual world, and set its three dials (density / variance / motion). Record the choice as a ' +
  'short comment at the top of app/layout.tsx and hold to it for every section — do not blend two ' +
  'worlds. For a data or admin tool the answer is usually the restrained utility-console world, ' +
  'not spectacle. Do NOT land on cream + serif + terracotta, purple glow on slate-900, or an ' +
  'indigo-to-purple gradient hero unless the brief actually asks for it — those are the three ' +
  'most over-trained looks there are. Load `design-and-style` for the token ladders, the audited ' +
  'palettes and the layout archetypes.\n';

// A BUILD-FAILURE class, not a taste one: shadcn is in the model's weights, so it
// imports `@/components/ui/dialog` from memory and the build dies on a module that
// was never vendored. Only button.tsx + card.tsx ship everywhere (plus table.tsx in
// the dashboard tier and input/label/textarea in the CRUD tier), and there is no Radix.
export const MISSING_PRIMITIVES_RULE =
  '- The template vendors ONLY the files actually present in components/ui/ — LIST THAT ' +
  'DIRECTORY before you import from it. Button and Card are everywhere; there is NO Skeleton, ' +
  'Dialog, Badge, Sheet, Tabs, Select, Toast, Popover or Tooltip, and no Radix at all, so ' +
  'importing one fails the build. Build what you need from Tailwind + native elements — the ' +
  "`design-and-style` skill's references/component-recipes.md carries copy-ready recipes " +
  'including the focus-trap, roving-tabindex and aria-live behaviour Radix would have given you. ' +
  'There is also no --destructive and no --popover token, so `bg-destructive` will not compile.\n';

// The most visible miss in the shipped product: `BRAND = 'App'` in lib/seo.ts means
// every generated site keeps "App" in its <title>. The opengraph clause is a real
// offline build failure — next/og bundles a Latin font, and one emoji makes it try
// to fetch another.
export const IDENTITY_RULE =
  '- IDENTITY: set the real product name in BOTH app/metadata.ts (SITE_NAME) and lib/seo.ts ' +
  '(BRAND) — shipping the placeholder "App" in the <title> is a defect. Replace app/icon.svg ' +
  "with the product's own mark, and put the real headline in app/opengraph-image.tsx using " +
  'ASCII/Latin characters ONLY: an emoji or a non-Latin glyph makes next/og try to fetch a font ' +
  'and the offline build FAILS. Load the `brand-identity` skill for wordmark and SVG-mark ' +
  'construction.\n';

export const PRODUCT_SKILLS_RULE =
  '- SKILLS: before building any view that fetches data or submits a form, load ' +
  '`ui-states-and-feedback` (loading / empty / error / optimistic states) and ' +
  '`forms-and-validation` — those two are what turn "it renders" into "it works". If the app ' +
  'shows metrics or charts, load `charts-and-dataviz` FIRST: this workspace may already vendor a ' +
  'chart component, and you cannot install another. AGENTS.md lists the rest of the skills that ' +
  'matter for this template, including the ones to load when the app embeds an AI feature.\n';

// FUNCTIONALITY IS THE #1 REQUIREMENT (testing-team + founder feedback): generated
// apps repeatedly shipped with dead UI — buttons/forms/switches that look right but
// do nothing, forcing the user to re-prompt just to make basic interactions work.
// This rule is injected into every scaffold so the model wires every interactive
// element the first time. It is prompt-level so it applies from the next deploy with
// no sandbox image rebuild; the post-generation functionality audit is the backstop.
export const FUNCTIONALITY_RULE =
  '- FUNCTIONALITY IS THE #1 REQUIREMENT: every interactive element MUST actually work — ' +
  'no dead UI. Wire every button, link, tab, switch/toggle, dropdown/select, checkbox, ' +
  'radio, slider, modal/dialog, drawer, accordion, form, search, filter, sort and ' +
  'pagination to a real handler that updates state, navigates, or persists data. A ' +
  'control with no handler, a form that does not submit, an href="#", or a modal/menu ' +
  'that never opens is a BUG — fix it before you finish.\n' +
  '- Forms use controlled inputs with real validation, a working submit that does ' +
  'something concrete (save, navigate, or call a Server Action/handler), and visible ' +
  'success/error feedback. Navigation (navbar, tabs, links, back buttons) must route to ' +
  'real, existing pages — every route you link to must exist.\n' +
  '- Before you stop, click through every screen in your head and confirm NOTHING is ' +
  'inert — the user must never have to re-prompt just to make a basic interaction work.\n';

// Post-generation FUNCTIONALITY AUDIT prompt (founder's #1 backstop). After the
// MAIN build succeeds, ONE extra Astra turn re-checks every interactive element
// over the SAME container and fixes any that are dead/no-op BEFORE the workspace
// is dehydrated — so generated apps are functional by default without the user
// re-prompting. Complements the prompt-level FUNCTIONALITY_RULE (which steers the
// first build); this VERIFIES it. Best-effort + gated by VESSEL_AGENT_FUNCTIONALITY_AUDIT
// (default on); naturally bounded by the Astra spend/no-progress/wall-clock watchdog.
export const FUNCTIONALITY_AUDIT_PROMPT =
  'Audit EVERY interactive element (buttons, links, forms + submit + validation, ' +
  'switches/toggles, tabs, dropdowns, modals/dialogs, nav) in this app. For each, ' +
  'confirm it has a real working handler and performs a real action (state update, ' +
  "navigation, or data persistence). FIX any that are dead / no-op / href='#' so they " +
  'work. Do NOT change working code, copy, or the visual design.\n' +
  // SCOPE FENCE, added 2026-08-15 after run 82b88e90 (88 minutes).
  //
  // This turn's brief and FUNCTIONALITY_RULE both say "performs a real action …
  // or data persistence", and on a tier with no database the model reads that as
  // permission to BUILD one. The main build had already produced lib/auth.ts,
  // lib/session.ts, middleware.ts and a data/*.json store off the same wording;
  // an audit turn that repeats it unqualified is a second invitation to do it
  // again, on top of a page that already works.
  //
  // The fence is stated as "this is already correct" rather than "do not do X",
  // because the failure mode is the model deciding a working front-end form is
  // INCOMPLETE. It has to be told the bar it is auditing against, not just the
  // thing to avoid.
  'SCOPE: you are fixing what is DEAD, not adding what is missing. A form that validates, ' +
  'shows a success or error state and keeps its values in component state is ALREADY CORRECT — ' +
  'do not "upgrade" it. Add NO new dependencies, auth, sessions, cookies, middleware, API routes, ' +
  'database or filesystem/JSON persistence, and no new pages or sections. If something genuinely ' +
  'cannot work without a server, leave the interface honest and move on.\n' +
  `Then verify: ${VERIFY_BUILD_INSTRUCTION}. Fix any errors, and stop.`;

// Real, DB-backed auth (user decision): a generated login/signup must create/verify a
// real account, never a no-op button or a fake success. web-db only — any auth-shaped
// prompt already routes to the DB scaffold via promptNeedsDatabase.
export const AUTH_RULE =
  '- If the product has sign-up / sign-in / accounts, implement REAL authentication ' +
  'backed by the database — never a mock, a fake success, or a button that does nothing. ' +
  'Add a users table to lib/db/schema.ts (unique email + a HASHED password using ' +
  "Node's built-in crypto scrypt/pbkdf2 — do NOT add npm dependencies), Server Actions or " +
  'Route Handlers that register (insert) and log in (verify) against the DB, a signed ' +
  'httpOnly session cookie that keeps the user logged in across refreshes, route ' +
  'protection that redirects unauthenticated users, and a working sign-out. Create ' +
  'Account and Log In MUST create/verify a real DB row and establish a session, then ' +
  'navigate — verify the whole flow works end to end.\n';

/**
 * BUILD ISOLATION — a prohibition, not a finishing instruction.
 *
 * The existing rule reads "when finished, run `npm run build:verify`", and the
 * model on web run-4 obeyed something else entirely: partway through, on its own
 * initiative ("run the build to verify"), it ran a plain `next build`. That
 * writes into `.next` — the SAME directory the live preview's `next dev` is
 * serving from — so the production chunk graph replaced the dev one underneath a
 * running server. Every `/_next/static` request 404'd from then on, and it never
 * self-healed: Next read the manifests once at startup.
 *
 * Phrased as an unconditional rule about the COMMAND rather than about the end
 * of the turn, because the failure happened in the middle of one. The sandbox
 * also defaults `NEXT_DIST_DIR` to the throwaway dir so a model that ignores
 * this anyway cannot take the preview down (sandbox-base/Dockerfile) — this rule
 * is the half that keeps the model's mental model correct, not the half that
 * makes it safe.
 */
export const BUILD_ISOLATION_RULE =
  '\nBUILDING (applies at ANY point in the turn, not just at the end): a dev server ' +
  'is ALREADY running against this workspace and serving the live preview. ' +
  `Whenever you want to check that the project compiles, ${VERIFY_BUILD_INSTRUCTION}. ` +
  'This is not a finishing step — it is the ONLY build command that is ever ' +
  'correct here, including mid-task "let me just verify" builds.\n';

/**
 * ASKING THE USER, mid-build.
 *
 * The counterpart to `mid-build-questions.ts` — that module reads the file,
 * this is what tells the model the file exists. Without both halves the feature
 * is inert.
 *
 * Deliberately narrow. The model is told to KEEP BUILDING and to ask only about
 * something it genuinely cannot choose well, because the failure mode the user
 * named is a product that interrogates instead of building. A question that
 * merely confirms a sensible default costs the user a five-minute decision and
 * buys nothing.
 */
/**
 * Warm refinement: this turn continues the very session that built the app, so
 * the entire build conversation — every file written and why — is already in
 * context.
 *
 * The rule exists because the standing build directives further down the prompt
 * are written as if for a fresh brief, and without something saying otherwise a
 * model reads them as "orient yourself first" and re-surveys a project it
 * already knows. That survey is the single most expensive thing a refinement
 * can do, and it buys nothing here.
 */
export const WARM_REFINE_RULE =
  '\n\n--- Continuing your own session ---\n' +
  'This is a follow-up on the app you just built in this same conversation. You ' +
  'already know its structure, its files and the decisions behind them.\n' +
  '- Do NOT re-explore. No directory listings, no reading files "to check", no ' +
  'subagent survey of the project. Go straight to the change.\n' +
  '- Open only the specific files this change touches, and only if you need to ' +
  'see their current contents to edit them correctly.\n' +
  '- Change the smallest surface that satisfies the request. Everything else in ' +
  'the app is already approved — leave it exactly as it is.\n' +
  '- If the request is ambiguous, apply the reading most consistent with the app ' +
  'you have already built rather than starting a new direction.\n';

export const ASK_THE_USER_RULE =
  '\n\n--- If something is genuinely unclear, you may ask ---\n' +
  '- Write `.vessel/questions.json` with 1-3 multiple-choice questions and CARRY ON ' +
  'BUILDING your best guess. Do NOT wait for an answer and do NOT stop working — ' +
  'the answers arrive before your next turn, and you will revise then.\n' +
  '- Format: {"questions":[{"id":"q1","text":"...","multiSelect":false,' +
  '"options":[{"id":"a","label":"...","description":"...","recommended":true},' +
  '{"id":"b","label":"..."}]}]}. Exactly one option per question is "recommended" — ' +
  'that is the guess you are building, so a silent user still gets a coherent site.\n' +
  '- ONLY ask when the answer would visibly change what you build and the brief ' +
  'genuinely does not say. Plain language, never technical (no frameworks, ' +
  'libraries, file layout — those are yours to choose).\n' +
  '- ONE EXCEPTION, and it matters: if you are building a form, sign-up, booking ' +
  'or anything else a visitor submits, and the brief never said where that ' +
  'information should GO, ask. Not "should I use a database" — ask what should ' +
  'happen to what people send: stored so the owner can read every one, or just a ' +
  'thank-you message and nothing kept. That is a product decision only the user ' +
  'can make, and getting it wrong silently throws away real enquiries.\n' +
  '- Do NOT ask to confirm a reasonable default, do not ask more than once, and if ' +
  'nothing is genuinely open, write no file at all. That is the normal outcome.\n';

// ADMIN PANEL (composer toggle). The hosted panel does not read the user's JSX —
// it reads `content/site.json` and writes values back into it. So a string that
// stays hardcoded in a component is a string the owner can NEVER edit, and the
// panel renders a near-empty form. The template's AGENTS.md already states this
// contract; repeating it in the build prompt is what makes the model actually
// externalize the copy instead of treating site.json as a nice-to-have.
export const ADMIN_PANEL_RULE =
  '\n\n--- Admin panel (the owner will EDIT this site through a hosted panel) ---\n' +
  '- `content/site.json` IS the admin panel. Whatever is not in it cannot be edited.\n' +
  '- EVERY user-facing string must be a field in `content/site.json` and read from there ' +
  '— headings, subheadings, body copy, button/CTA labels, nav labels, form labels and ' +
  'helper text, empty/error states, footer text, SEO title + description. No hardcoded ' +
  'user-facing copy anywhere in the components.\n' +
  '- Structure it as `{ content_version: 1, pages: [{ route, label, sections: [{ id, label, ' +
  'fields: [{ key, label, type, value }] }] }] }`. One entry per ROUTE you actually build, ' +
  'sections that match the visible sections of that page, and a `value` holding the real ' +
  'copy you wrote (never a placeholder like "Lorem ipsum" or "TODO").\n' +
  '- COVERAGE IS THE POINT: be generous. A section the owner can see on the page but cannot ' +
  'find in the panel is a bug. Give every field a human `label` the owner will understand ' +
  '("Hero headline", not "h1_txt"), and a `help` line wherever the purpose is not obvious.\n' +
  // WRITING site.json is only half the contract, and on its own it is worthless:
  // the panel then edits copy that the site does not render. The restaurant build
  // of 2026-08-05 did exactly this — 79 fields extracted, md_admin seeded, publish
  // returned a new version, and the page still rendered its hardcoded literals,
  // because nothing ever told the model about the READ side. State it inline; the
  // template AGENTS.md cannot be relied on (only web-crud-db ever carried it).
  '- READ SIDE — this is what makes an edit actually appear on the site, and it is NOT ' +
  'optional. `lib/content.ts` already exists (do not edit it). In EVERY page that renders ' +
  'content:\n' +
  "    export const dynamic = 'force-dynamic';\n" +
  "    import { getPageContent } from '@/lib/content';\n" +
  "    const t = await getPageContent('/your-route');   // then use t('sectionId', 'fieldKey')\n" +
  '  The route string passed to `getPageContent` MUST equal the `route` you used in ' +
  '`content/site.json`, and the section/field ids MUST match too — that pairing is the ' +
  'whole mechanism. A page that hardcodes its copy, or that omits `force-dynamic`, can ' +
  'NEVER show a published edit: without `force-dynamic` Next prerenders the page once at ' +
  'build time and the owner\'s changes are invisible forever.\n' +
  '- IMAGES ARE CONTENT. Every image the site renders — hero/banner background, section ' +
  'imagery, gallery items, avatars, logos, card thumbnails, og image — must be a field ' +
  "with `\"type\": \"image\"` whose `value` is the image URL, plus a sibling `_alt` text " +
  'field. Render them via `t(...)` exactly like strings (`<img src={t("hero","image")} ' +
  'alt={t("hero","image_alt")} />`). A gallery of N images means N image fields (or one ' +
  'field per slot) — the owner must be able to swap ANY picture on the site from the ' +
  'panel. Hardcoding an image URL in JSX is the same bug as hardcoding a headline.\n' +
  '- Links that belong to the content (CTA href, contact email, phone, social URLs) are ' +
  'fields too — `"type": "text"`.\n' +
  '- Field `type` is one of `text`, `textarea`, `richtext`, `image`. Anything else renders ' +
  'read-only in the panel.\n' +
  '- Because the panel also manages DATA, the database schema you write must be real ' +
  'Drizzle tables (the web-crud-db scaffold) — not in-memory or mock stores.\n';

/**
 * The template that OWNS the read side of the admin content contract. Every web
 * template ships `lib/content.ts` + `content/site.json`, but this one is the
 * reference copy we fall back to.
 */
export const CONTENT_LAYER_TEMPLATE = '/opt/resources/templates/web-crud-db';

/**
 * Guarantee the read side of the content contract exists in the workspace.
 *
 * WHY THIS IS NOT JUST "pick the right template": template choice is made by
 * motion level FIRST (`animated`/`3d` → web-experience) and only then by database
 * need, so an admin-panel build with any motion at all used to land on a template
 * that had no `lib/content.ts` and no `content/site.json` at all. The model then
 * did the half of the contract it was told about — it wrote `content/site.json`,
 * provisioning seeded `md_admin`, the panel listed all 79 fields and publish
 * returned a new version — while every page still rendered hardcoded literals. A
 * publish could not possibly show up on the site, and nothing in the pipeline
 * noticed. Making the content layer a property of "this build has an admin panel"
 * rather than of "this build happened to pick web-crud-db" is what closes that.
 *
 * Runs on resume/iterative runs too (it is outside the greenfield branch), so a
 * workspace staged before this existed gains the helper on its next turn. Both
 * copies are `if [ ! -f ... ]` guarded, so a model-edited site.json is never
 * clobbered.
 */
export function buildContentLayerStageCmd(
  outputDir: string,
  layerSrc: string = CONTENT_LAYER_TEMPLATE,
): string {
  return (
    `if [ ! -f "${outputDir}/lib/content.ts" ] && [ -f "${layerSrc}/lib/content.ts" ]; then ` +
    `mkdir -p "${outputDir}/lib" && cp -a "${layerSrc}/lib/content.ts" "${outputDir}/lib/content.ts" && ` +
    `echo STAGED_CONTENT_HELPER; fi; ` +
    `if [ ! -f "${outputDir}/content/site.json" ] && [ -f "${layerSrc}/content/site.json" ]; then ` +
    `mkdir -p "${outputDir}/content" && cp -a "${layerSrc}/content/site.json" "${outputDir}/content/site.json" && ` +
    `echo STAGED_CONTENT_SEED; fi; `
  );
}

// STRUCTURE COMES FROM THE USER (founder feedback, 2026-07-29): "we do not always
// want that four step on scroll three element section, there should be no strict
// sections, we will get all the info from the user only, by asking him questions."
//
// Every other block in a build prompt — the motion/3D directives below, the
// template's AGENTS.md, the skills, the example page being edited — is written as
// an imperative, because each one exists to stop a specific defect. Read together
// they land as a REQUIRED page formula, and every site comes out with the same
// section list in the same order whatever the brief said. This rule is the
// precedence statement that turns all of them back into defaults, and it sits
// directly under the brief (and the clarifying answers appended to it) so the
// user's own words are what it points at.
//
// Deliberately NOT softened here: the budgets and taste rules. We are removing
// rigidity, not craft — an unbudgeted page is a worse page, not a freer one.
export const STRUCTURE_FROM_BRIEF_RULE =
  '\n\n--- Page structure comes from the USER, not from a formula ---\n' +
  '- The brief above — including any "USER PREFERENCES (from clarifying questions)" block in it ' +
  '— IS the specification for which sections this site has, how many there are, and what order ' +
  'they come in. Read it clause by clause and build the sections it asks for. If the user named ' +
  'sections, build exactly those. If the user said the page should NOT have something, do not ' +
  'add it back.\n' +
  '- Everything after this point (the directives below, AGENTS.md, the skills, the example page ' +
  'you are editing) is a DEFAULT for whatever the brief leaves open — never a required shape. ' +
  'There is no mandatory section list, no mandatory section order, no mandatory number of steps ' +
  'in a scroll sequence, and no mandatory alternation of section styles. Where a default and the ' +
  "user's brief disagree, THE BRIEF WINS.\n" +
  '- Do NOT pad. A page gets the sections its content justifies and no more — inventing a ' +
  'process, a stat band, a testimonial wall or a pricing table the user never mentioned is a ' +
  'defect, not thoroughness. An honest four-section page beats a padded ten-section one.\n' +
  '- Budgets and taste rules are NOT structure, and they still apply in full: one signature hero ' +
  'moment, at most one pinned scroll section, restraint everywhere else, transform and opacity ' +
  'only, prefers-reduced-motion respected, real specific copy with no hype, and no dead UI.\n';

// MOTION (composer 'animated' + '3d'): the web-experience template ships a
// hand-built, reduced-motion-safe motion library. Left to itself the model
// hand-rolls raw motion/gsap/requestAnimationFrame (and the occasional <canvas>)
// with invented durations, which reads as jitter and ignores prefers-reduced-motion.
// Force composition from the pre-built components + the shared presets/theme.
export const MOTION_RULE =
  // SKILL ROUTING. opencode shows the model only each skill's name + description and
  // loads the body ON DEMAND, so a skill nobody names is a skill nobody reads. One
  // sentence buys the whole component catalog, the timing tokens and the anti-slop
  // checklist for free.
  '- MOTION: load the `motion-and-3d` skill BEFORE you write any section — it is the contract ' +
  "for this template's frozen component library (every prop, the timing tokens, and the " +
  'anti-slop checklist you will be audited against).\n' +
  // PRE-EMPTING THE COMPOSE GATE. checkComposeEnforcement (motion-gates.ts) runs on
  // every non-standard build and each finding buys a repair turn. Stating its rules
  // up front is strictly cheaper than paying for them afterwards. The canvas clause
  // is deliberately narrower than it used to be: the gate allows a 2D chart canvas,
  // and the old blanket ban talked legitimate sparklines out of existence.
  '- COMPOSE ONLY. Build every animation out of the pre-built components in components/motion/* ' +
  '(Reveal, RevealGroup, KineticHeading, Marquee, MagneticButton, ParallaxLayer, ' +
  'CustomCursor, ScrollProgress, AnimatedCounter, StickyScrollSection). OUTSIDE ' +
  'components/motion/, components/three/, components/media/ and lib/motion/ you may NOT import ' +
  '`motion/react`, `motion/react-m`, `framer-motion`, `gsap`, `@gsap/react`, `three` or ' +
  '`@react-three/*`, may NOT call requestAnimationFrame, may NOT hand-write a <canvas> for 3D ' +
  'or for a scroll-scrubbed frame sequence (an ordinary 2D chart canvas is fine), and may NOT ' +
  "drive a video's .currentTime from scroll. A post-build gate scans for exactly these and " +
  'every hit costs a repair turn.\n' +
  '- For in-page interactive UI (modals, menus, tabs, accordions, tooltips) use the ' +
  'tailwindcss-animate classes (`animate-in fade-in zoom-in-95 duration-200`), not ' +
  'AnimatePresence.\n' +
  '- Pick ONE art direction from lib/motion/presets.ts and stay consistent with it across ' +
  'the whole site — do not mix directions section by section.\n' +
  '- Always use a semantic transition from lib/motion/theme.ts (snap / ui / gentle / lively / ' +
  'ambient) plus a stagger; never invent your own durations or easings.\n' +
  '- Choreograph sections with RevealGroup (ordered, staggered entrances) instead of giving ' +
  'every element the same fade.\n' +
  '- Every animation MUST respect prefers-reduced-motion — the pre-built components already ' +
  'do, which is exactly why you must use them instead of rolling your own.\n' +
  '- Animate ONLY transform and opacity, and do not over-animate: motion should support the ' +
  'content, not fight it. Read AGENTS.md.\n' +
  // Two defects that ship GREEN — nothing in tsc, next build or the gates catches
  // either. `animate-pulse` on a status dot is the single most recognisable AI tell;
  // `layout`/`layoutId`/`drag` need the domMax bundle and MotionProvider loads
  // domAnimation, so they compile and then silently do nothing.
  '- NO looped attention-seeking motion: no pulsing or glowing status dots, no breathing CTAs, ' +
  'no `animate-pulse` on a badge or an indicator (skeleton loaders are the one exception). And ' +
  'NEVER use `layout`, `layoutId` or `drag` — MotionProvider loads the `domAnimation` bundle, ' +
  'so they compile and then silently do nothing; build a sliding indicator with a CSS transform ' +
  'instead.\n' +
  '- Exits are ~75% the duration of their enter and travel less: entrances decelerate, exits ' +
  'accelerate. Give every button an `active:scale-[0.97]` and every interactive element a ' +
  'visible hover/focus response.\n' +
  // The thresholds checkCinematicQuality (cinematic-gate.ts) already scores the page
  // on, which the model was never told. Numbers it can self-audit against are worth
  // far more than "do not over-animate".
  '- CINEMATIC BUDGET (a post-build quality gate measures these): keep the whole page under ' +
  '~500 words of body copy and no single section past ~250 — captions, not essays. Size a ' +
  'pinned scroll track 150-400vh; a stepped story is (steps+1)*100vh and must stay under 700vh. ' +
  'Use at most 3 motion components in one section. Never give two adjacent sections the same ' +
  'heading treatment AND the same reveal props.\n' +
  // What the staged app/page.tsx ACTUALLY contains. This used to assert it
  // "renders ONE <Hero3D>", which the template stopped doing — <Hero3D> now
  // appears only inside a JSX comment explaining when to reach for it, while the
  // page really ships two other 3D elements. Naming a component that is not
  // there sends the model hunting for it and leaves the real ones in place
  // because nothing pointed at them.
  //
  // Worded by DIRECTORY rather than by component on purpose: this is the 2D
  // tier, and naming the 3d tier's scroll-driven story here would read as an
  // instruction to build one (motion-routing.test.ts pins that boundary).
  '- app/page.tsx ships a DEMO PAGE for a fictional product, with pre-built 3D elements imported ' +
  'from components/three/. None of it belongs in your build. Delete every one you do not ' +
  'deliberately want, COMPLETELY — the element AND its import — because a dangling import fails ' +
  'the build. This is the 2D tier, so keep AT MOST ONE, and only if the brief genuinely calls ' +
  'for it. Never add another.\n' +
  // web-experience has no Drizzle/Neon layer, and its preamble forbids new deps.
  // Without this the model fakes a signup in React state: green build, and the
  // user's account silently vanishes on refresh.
  '- This tier has NO database. Persist anything the user enters with client-side state plus ' +
  'localStorage, and keep the UI honest about it (no fake "account created" that cannot survive a ' +
  'refresh). Never claim server-side accounts you cannot back.\n' +
  // MEASURED, 2026-08-15 (run 82b88e90, 88 minutes): asked for "a reservation
  // form" and "a serial-number lookup", this tier produced lib/auth.ts,
  // lib/session.ts, middleware.ts, lib/reservations.ts, data/reservations.json
  // and two vendored shadcn primitives — an entire invisible backend on a
  // scaffold with no database, while the visible page it was hired to build got
  // a stock-photo hero.
  //
  // The cause is a CONFLICT between two rules, not a missing one. The bullet
  // above already said "no database", but FUNCTIONALITY_RULE says a submit must
  // "persist data" and calls itself "the #1 REQUIREMENT" — so the model
  // reasonably concluded it had to invent a store, and a JSON file was the only
  // one available. Stating which rule wins, and naming the exact artefacts, is
  // what stops it; a general "keep it simple" would not have.
  // A "Sign in" appeared in the header of a brand site that had asked for no
  // such thing and had no route behind it. Chrome the model adds by reflex —
  // because marketing sites usually have one — and it is worse than useless: it
  // is a visible promise the site cannot keep.
  '- NO ACCOUNT CHROME THE BRIEF DID NOT ASK FOR. Do not add a "Sign in", "Log in", "Sign up", ' +
  '"My account" or cart affordance unless the brief actually asks for one. On a brand or ' +
  'portfolio site it is a dead end that goes nowhere, and every nav item must route to a page ' +
  'you have actually built.\n' +
  '- A FORM ON THIS TIER IS A FRONT-END FORM, and that is the WHOLE job: validate the fields, ' +
  'show a real success or error state, keep the values in component state (localStorage if it ' +
  'should survive a refresh). That fully satisfies the functionality requirement here — do NOT ' +
  'build auth, sessions, cookies, middleware.ts, API routes, a `data/*.json` store or any ' +
  'filesystem write to back it. The container filesystem is ephemeral, so a JSON store is a lie ' +
  'that also costs you the time you needed for the page itself. If the brief asks for something ' +
  'that genuinely needs a server (real accounts, real orders, a real lookup), build the ' +
  'INTERFACE for it honestly and say in the UI that it is not yet connected.\n';

/**
 * Injected when the user turned "Interactive 3D" OFF — almost always because the
 * scroll film is switched on and the film is meant to be the whole picture.
 *
 * SUPPRESSING THREE_D_RULE WAS NOT ENOUGH, and the reason is the template. The
 * starter `app/page.tsx` is a 513-line demo page that already contains a
 * `<Hero3D scene="ShaderGradient">`, a `<Product3D>` stage and a
 * `<Scene3DStory>`. The model EDITS that page rather than replacing it, so with
 * no rule saying otherwise the 3D simply survives — and MOTION_RULE, which fires
 * on this tier too, actively said "keep AT MOST ONE of them", which reads as
 * permission to keep exactly one.
 *
 * So "no 3D" has to be stated positively rather than merely not-ordered. Absence
 * of an instruction is not an instruction: what is already on the page wins by
 * default, every time.
 *
 * Measured three times (2026-08-15/16): film-only builds shipped with an
 * interactive 3D object in the middle of the page, and asking for its removal in
 * a refinement worked immediately — nothing wanted it there.
 */
export const NO_INTERACTIVE_3D_RULE =
  '- NO 3D ON THIS PAGE. The user explicitly switched interactive 3D OFF for this build. Delete ' +
  'EVERY 3D element the starter page ships with — <Hero3D>, <Product3D>, <Scene3DStory>, ' +
  '<Scene3DBackdrop> — along with their imports, and add none of your own. Do not keep one ' +
  '"because it fits", do not swap one for another, and do not write a <Canvas> or import from ' +
  '`three` / `@react-three/*`. A 3D object sitting in the middle of this page is the single most ' +
  'reported defect in these builds, and it is always a leftover from the demo page rather than a ' +
  'decision anyone made.\n' +
  '- The scroll film is what carries this page. If the brief asks for something the film cannot ' +
  'show, use photography or type — never 3D.\n';

// 3D (composer '3d' only): the sandbox is OFFLINE, so any drei helper that fetches
// an HDRI/font/model/texture hangs forever and the page never renders. Constrain
// 3D to the single pre-built, poster-fallback Hero3D loader.
export const THREE_D_RULE =
  // TIER DECLARATION, first line. The `motion-and-3d` skill gates its own 3D
  // guidance on "the site's tier is 3d" — but nothing ever TOLD the model what
  // tier it was in, so that condition was unfalsifiable and the skill's own
  // advice biased it away from 3D even with three.js sitting in node_modules.
  // One sentence makes the rest of the skill usable.
  '- THIS SITE IS THE 3D TIER. three.js, @react-three/fiber, @react-three/drei and the full ' +
  '`components/three/` library are installed and available. Where a skill says "only in the 3d ' +
  'tier", that condition is met here.\n' +
  // MEASURED, 2026-08-15: a 3D build shipped a hero that was a plain <img>, a
  // second section that was another plain <img>, and the 3D scene buried
  // mid-page where it read as an ornament rotating for no reason. Nothing in
  // this rule said where the 3D goes, only which component to use — so the model
  // put the images first (they are easier) and the scene wherever it landed.
  // MEASURED, 2026-08-15 (run 10:28-11:14): asked for a workshop, the model
  // WROTE ITS OWN SCENE — components/three/scenes/VantageWorkshop.tsx, six
  // edits — and then edited two FROZEN library files (scene-params.ts and
  // Hero3DLoader.tsx) to register it. The result was a hand-authored three.js
  // scene that looked exactly as good as an LLM writing raw WebGL by hand, in
  // place of the film that was supposed to show that workshop.
  //
  // Nothing forbade it. The rule said "pick a scene that DEPICTS the product",
  // the 28-scene catalogue has no workshop, and "read a file when you are about
  // to EDIT it" is not a prohibition on editing. So the ban is explicit, names
  // the two files it actually touched, and — the load-bearing half — tells it
  // what to do INSTEAD, because "don't" alone leaves a model with an
  // unsatisfiable brief and it will invent something anyway.
  '- NEVER WRITE A NEW 3D SCENE, AND NEVER EDIT `components/three/`. Do not create a file under ' +
  '`components/three/scenes/`, do not add a scene to `scene-params.ts` or `Hero3DLoader.tsx`, ' +
  'and do not hand-write geometry, materials, shaders or a <Canvas> anywhere. That library is ' +
  'FROZEN and pre-built. If no catalogue scene depicts the subject exactly, pick the closest ' +
  'one and BRAND it through `params` (primary/accent/background, density, speed, variant, look) ' +
  '— an abstract scene in the right palette and grade reads as art direction; a hand-authored ' +
  'scene reads as broken, every time.\n' +
  '- THE 3D IS THE FIRST THING THE VISITOR SEES — UNLESS A FILM WAS STAGED. With no film, the ' +
  'opening viewport is carried by the 3D (<Scene3DBackdrop> behind the whole page, or ' +
  '<Hero3D frame="bleed">/<Product3D> as the hero), NEVER by a plain <img>/background-image ' +
  'hero: a 3D site whose first screen is a stock photo has thrown away the reason it is a 3D ' +
  'site. If a staged-film block appears below, that block WINS — the film is the opening and the ' +
  'environment, the 3D composites over it, and you follow the nesting that block gives you. ' +
  'Either way photos belong in the SUPPORTING sections, never in the opening frame and never as ' +
  'the only visual idea in two consecutive sections.\n' +
  // The single biggest quality lever. Left to itself the model reaches for a pretty
  // abstract scene, so a keyboard studio ships a glass blob and a launch company ships a
  // glowing sphere — 3D with no relationship to the product, which is exactly what reads
  // as generic. Naming the subject scenes first, with their industries, fixes it.
  // The skill carries the full 28-scene table with each scene's variant strings, the
  // params contract, all four entry points and the offline-hang list. Naming it is
  // the cheapest way to hand the model 60 KB of contract it would otherwise invent.
  '- Read the `react-three-fiber` skill BEFORE writing any 3D: it has the full 28-scene table ' +
  'with the variant strings each scene accepts, the params brand contract, the four entry points ' +
  'and their props, and the list of drei APIs that hang forever offline.\n' +
  '- 3D SCENE CHOICE — THE MOST IMPORTANT DECISION: pick a scene that DEPICTS THE PRODUCT, not a ' +
  'pretty abstract shape. SUBJECT scenes: RocketVehicle (rocket/launch/' +
  'space/satellite/aerospace/drone), GlobeNetwork (logistics/shipping/fleet/routing/network/API/' +
  'telecom), KeyboardArray (hardware/peripherals/mechanical/craft/workshop), DeviceShowcase ' +
  '(app/SaaS/platform/dashboard/mobile/devtool), CityGrid (property/real-estate/construction/urban/' +
  'architecture), DataTowers (analytics/data/metrics/observability/AI).\n' +
  // The 12 DOMAIN scenes were missing entirely, so the prompt sent a gym, a clinic
  // and a florist to "fall back to an ABSTRACT scene" — the exact defect the block
  // above exists to fix — and contradicted scene-catalog.ts, which had already
  // matched FitnessRig/MedicalHelix/EcoBloom for those same briefs.
  '- DOMAIN scenes — one per industry, and they exist so a gym, a bakery and a clinic get three ' +
  'genuinely different pages instead of the same glowing blob in three brand colours: FitnessRig ' +
  '(gym/fitness/training/physio/supplements), CulinaryTable (restaurant/bakery/cafe/chef/catering), ' +
  'FinanceFlow (fintech/banking/trading/payments/accounting/insurance), TravelHorizon (travel/tours/' +
  'hotels/resorts/outdoors), AudioWaves (music/audio/podcast/label/festival), FashionFabric (fashion/' +
  'apparel/textiles/interiors), ArchStructure (architecture/construction/contractors/renovation), ' +
  'EduOrbit (school/course/e-learning/tutoring/bootcamp), MedicalHelix (healthcare/clinic/dental/' +
  'pharma/biotech), GameGrid (games/studio/esports/arcade/streaming), EcoBloom (plants/garden/' +
  'florist/farming/sustainability), LuxuryPrism (luxury/watches/jewellery/perfume/spirits).\n' +
  '- ONLY if neither list fits what the site sells, fall back to an ABSTRACT scene (GlassBlob, ' +
  'ParticleGalaxy, ShaderGradient, FloatingGrid, FogFloor, WireframeTerrain, EnergySphere, ' +
  'CursorField, RefractionGems, AuroraWaves). Eighteen of the 28 scenes depict something — an ' +
  'abstract scene is the fallback for a product you cannot show, never the default.\n' +
  '- 3D: this tier can carry ONE standing scene plus at most one scroll story. Which of them the ' +
  'page actually uses is a decision the BRIEF makes — they are a ceiling, not a quota to fill.\n' +
  '  (1) ONE standing scene — <Hero3D scene="..." /> (ambient, behind the hero copy), ' +
  '<Product3D scene="..." /> (the object CENTRE STAGE as the subject, optionally drag-to-orbit), ' +
  'or <Scene3DBackdrop scene="..." params={{...}}>{the whole page}</Scene3DBackdrop> (the scene ' +
  'pinned behind EVERY section, scrubbed by the document scroll — reach for it when the 3D is ' +
  "the site's one idea). Prefer <Product3D> when the product is a physical thing or the scene " +
  'depicts it — a product deserves to be looked at, not used as wallpaper behind text.\n' +
  '  (2) OPTIONALLY one scroll-driven story — <Scene3DStory scene="..." steps={[...]} /> from ' +
  'components/three/Scene3DStory. It PINS a scene and SCRUBS it with the scroll: the user scrolls ' +
  'forward and the scene advances, scrolls back and it reverses.\n' +
  '- Reach for <Scene3DStory> when the brief actually describes a sequence, process, journey or ' +
  'before/after (how it works, how it is made, a launch, a workflow) — that is what it is for, and on ' +
  'this tier it beats a text-only <StickyScrollSection> for telling one. If the brief describes no ' +
  'such sequence, or the user asked for a different shape of page, LEAVE IT OUT — a fabricated ' +
  '"how it works" the product does not have is worse than no story section at all.\n' +
  '- Give the story as many steps as the story genuinely has: two, three, five — whatever the user ' +
  'described. There is NO required step count (3-4 is just what a typical "how it works" needs). ' +
  'Whatever number you land on, write real copy for each step and set height to (steps+1)*100vh.\n' +
  '- Do NOT exceed ONE standing scene (Hero3D OR Product3D OR Scene3DBackdrop — never two, and ' +
  'never nest one inside another) plus ONE story per page, and do NOT put a second canvas in a ' +
  'scroll section: each canvas costs GPU, and two scrubbing scenes fight each other.\n' +
  // renderSceneMatchPrompt() covers params/frame well, but it is SKIPPED when the
  // "Interactive 3D" switch is off and on a refine whose prompt matched no scene.
  // THREE_D_RULE fires in both cases, so without these two bullets those paths ship
  // an unbranded, default-framed scene.
  '- BRAND THE SCENE: every entry point takes params={{ primary, accent, background, density, ' +
  'speed, variant, look }} and every field is optional. Always pass at least primary (the brand ' +
  "colour). density is 'sparse'|'normal'|'dense', speed is 'calm'|'normal'|'energetic', look is " +
  "the cinematic grade 'natural'|'cinematic'|'noir'|'dreamy' (leaving look off is a fine " +
  'answer), and variant must be one of the strings that scene actually lists (or the reserved ' +
  "'mono'|'soft'|'vivid'). Without params, two different brands get the identical hero.\n" +
  '- <Hero3D>, <Product3D> and <Scene3DStory> also take frame="bleed" (no border, no rounding, ' +
  'edge to edge, taller). Use it when the copy over the scene is short; keep the default ' +
  'frame="card" when the section has real reading to do. Put a bleed section OUTSIDE any ' +
  '`container mx-auto px-6`, and NEVER wrap a 3D component in a `rounded-* border` card — a ' +
  'quality gate flags a boxed scene.\n' +
  // The mirror of the film + 3D rule in renderScrollVideoPrompt, stated from the 3D
  // side so the two injected blocks cannot contradict each other on a build that
  // gets both. Both now order the same thing: COMPOSITE, never side by side.
  '- If a scroll film has been staged for this build, the 3D goes INSIDE the film — ' +
  '<ScrollVideoBackground src="..." overlay="soft"><Scene3DBackdrop scene="..." ' +
  'params={{...}}>{the whole page}</Scene3DBackdrop></ScrollVideoBackground>. The staged-film ' +
  'block below carries that snippet in full and it is the WHOLE contract: nothing to wire, no ' +
  'prop you have not been shown, and no reason to open the component source. Set overlay on the ' +
  'FILM and keep the SCENE SPARSE — a scene that fills the frame hides the film. Do NOT place ' +
  'them side by side, and use no <Hero3D> or <Product3D> at all on such a page: those stand in ' +
  'the flow behind their own copy, so they compete with the film for the same headline and cost ' +
  'a second WebGL context. A <Scene3DStory> inside a SOLID section is still fine.\n' +
  '- You never wire scroll yourself: every scene is scroll-driven inside <Scene3DStory> and ambient ' +
  'inside <Hero3D>. Just choose the scene that fits.\n' +
  '- NEVER import three or @react-three/* directly in a page and NEVER create your own ' +
  '<Canvas> — those two components own the canvas, the Poster fallback, and reduced-motion handling.\n' +
  '- NEVER use drei <Environment preset>, <Text>/<Text3D>, useGLTF/useTexture, or ANY remote ' +
  'asset/URL: the sandbox is offline, so those hang forever and the page will never render.\n' +
  // A GREEN BUILD THAT RENDERS NOTHING — the same failure class as the offline table
  // above, and now the likelier one: the model's training data is full of r180-era
  // TSL. three 0.170's exports map really does resolve ./webgpu and ./tsl and
  // @types/three types them, so tsc and next build both stay green; then R3F v8
  // cannot await renderer.init(), every shipped scene is GLSL, and the canvas is blank.
  '- NEVER import "three/webgpu" or "three/tsl", and never write WebGPURenderer, a *NodeMaterial, ' +
  'colorNode/positionNode, Fn(), instancedArray() or .compute(). Those entry points EXIST in ' +
  'three 0.170 so the build stays GREEN — but @react-three/fiber v8 cannot initialise a WebGPU ' +
  'renderer and every shipped scene is GLSL, so the page renders a blank canvas with a clean ' +
  'console. This is WebGL2: write GLSL in a THREE.ShaderMaterial (see the `react-three-fiber` ' +
  'skill, references/shader-recipes.md).\n';

// BASELINE MOTION (every web generation, including the plain `standard` tier).
// The motion/UX layer that used to be exclusive to the animated tier now ships in the
// base templates too, because it is what makes a generated site feel designed rather
// than assembled — sequenced reveals, split-text headings, count-up stats. Without a
// directive the model ignores a library it cannot see in the prompt, so name it here.
// This is deliberately TASTEFUL, not the animated tier: most of the page holds still.
export const MOTION_BASELINE_RULE =
  // Naming the skill is the cheapest quality lever available on this tier: opencode
  // shows the model only each skill's name + description and loads the body on
  // demand, so an unnamed skill is an unread one. Folded into the existing bullet
  // rather than added as a new "- MOTION:" line, because that exact prefix is what
  // distinguishes the ANIMATED tier's directives from this one.
  '- MOTION (use it — it is already installed): load the `motion-ui` skill first — it is the ' +
  "contract for this template's motion library and carries the component props, the timing and " +
  'easing numbers, and the anti-slop checklist you will be audited against. Then compose from ' +
  'the pre-built components in ' +
  'components/motion/* — Reveal, RevealGroup, KineticHeading, AnimatedCounter, Marquee, ' +
  'MagneticButton, ParallaxLayer, ScrollProgress, StickyScrollSection. NEVER hand-write raw ' +
  'motion/gsap/requestAnimationFrame code. MotionProvider and SmoothScroll are already mounted in ' +
  'app/layout.tsx.\n' +
  '- Give sections a sequenced entrance with <RevealGroup> (never one identical fade on every ' +
  'element), headline copy a <KineticHeading>, and any real number an <AnimatedCounter>. Always pick ' +
  'a semantic transition from lib/motion/theme.ts (snap / ui / gentle / lively / ambient) plus a ' +
  'stagger — never invent a duration or an easing curve.\n' +
  '- Show RESTRAINT: animate hero copy, section entrances, stats and CTAs. Do NOT animate body ' +
  'paragraphs mid-page, navigation, forms, tables, or anything the user is reading or typing into. ' +
  'Most of the page should hold still. Reduced motion is already handled inside the components — ' +
  'which is exactly why you must use them instead of rolling your own.\n' +
  // THE FREQUENCY GATE. The missing "should this animate at all" step, and what
  // actually stops motion leaking into web-dashboard and web-crud-db: the same
  // component is delightful once and infuriating on the two-hundredth open.
  '- Before adding ANY animation, ask how often ONE user triggers it. A visitor sees a landing ' +
  'page once (motion welcome); an operator opens a dashboard filter 200 times a day (no ' +
  'animation, instant). Anything reached by a keyboard shortcut NEVER animates.\n' +
  // Both of these ship GREEN — nothing in tsc, next build or any gate catches them,
  // and this tier is not gated at all.
  '- NO looped attention-seeking motion: no pulsing or glowing status dots, no breathing CTAs, ' +
  'no `animate-pulse` on a badge or an indicator (skeleton loaders are the one exception). It is ' +
  'the most recognisable AI tell there is.\n' +
  '- NEVER use `layout`, `layoutId` or `drag` — MotionProvider loads the `domAnimation` bundle, ' +
  'so they compile and then silently do nothing. Build a sliding tab indicator with a CSS ' +
  'transform instead.\n' +
  '- Exits are ~75% the duration of their enter and travel less: entrances decelerate, exits ' +
  'accelerate. Give every button an `active:scale-[0.97]` and every interactive element a ' +
  'visible hover/focus response.\n';

/**
 * WRITE EARLY. The arm that killed generation 996d1090.
 *
 * That run made 194 reads, 56 bash calls, 8 skill loads and ZERO writes across
 * 17 minutes, then the no-write watchdog (`VESSEL_AGENT_NO_WRITE_PROGRESS_TIMEOUT_MS`,
 * see runOneEngineAstra) ended the build turn at exactly 600s. Nothing was
 * blocked — every one of its 152 permission checks returned `allow`. It simply
 * kept reading: AGENTS.md six times, `lib/motion/presets.ts` six times, and the
 * curated media/three components three and four times each.
 *
 * The prompt never told it otherwise. Every other rule here describes WHAT to
 * build; none described the ORDER, and a model handed a large template, five
 * skills and two injected component contracts will happily spend its whole
 * budget building confidence instead of a page.
 *
 * Two things fix that, and both are stated as instructions rather than
 * explanations:
 *
 *  1. Name the deadline. "You are killed after N minutes with no file written"
 *     is a fact the model can plan against; "be efficient" is not.
 *  2. Name the files it must NOT read. The curated libraries under
 *     `components/motion|three|media` are fully specified by AGENTS.md and the
 *     skills, so opening them is pure cost — and it is measurably where the
 *     time went.
 */
export const WRITE_EARLY_RULE =
  '- WRITE SOMETHING EARLY, THEN ITERATE. Your turn is CANCELLED if it goes ten minutes without ' +
  'writing a file, and reading does not count — a run that explores until the deadline ships ' +
  'nothing at all. Get a first version of the main page on disk within your first few actions, ' +
  'even if it is only the section skeleton with placeholder copy, and refine it from there. ' +
  'Build in passes; never assemble the whole thing in your head first.\n' +
  '- Read a file when you are about to EDIT it. Reading to build confidence is how a build runs ' +
  'out of time, and re-reading a file you have already seen never once changed the answer.\n';

/**
 * The web-only half of {@link WRITE_EARLY_RULE}.
 *
 * Kept separate because it NAMES THE CURATED DOM LIBRARIES, and the mobile
 * preamble must never mention `components/motion` — React Native cannot use
 * those, and `motion-routing.test.ts` asserts the mobile prompt stays clean of
 * them. Folding the two together silently broke that guard the first time.
 */
export const CURATED_LIBRARY_READ_RULE =
  '- DO NOT READ THE CURATED COMPONENT LIBRARIES. `components/motion/*`, `components/three/*` ' +
  'and `components/media/*` are pre-built and frozen, and AGENTS.md plus the skills give you ' +
  'every prop you are allowed to pass. Opening those .tsx files tells you nothing you need — ' +
  'trust the documented contract.\n';

