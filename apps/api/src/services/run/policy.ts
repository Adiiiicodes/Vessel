// Prompt POLICY, part 3 of 3 — and THE module. One place that owns what the
// build model is told, and the order it is told it in.
//
// WHY THIS FILE EXISTS. The blocks below used to be assembled inside
// `sandbox/pipeline.service.ts`, between the container plumbing and the gates,
// and the ordering rationale lived in comments spread over 2,000 lines. That is
// how T106's defect survived: `THREE_D_RULE` said "NEVER WRITE A NEW 3D SCENE"
// and the scene-match block thirty lines later said authoring one was
// "ENCOURAGED, not a fallback plan". The model was measured doing neither — a
// prompt that contradicts itself does not average its two instructions, it
// produces an unconstrained choice.
//
// So two things are named here rather than implied:
//
//   1. PROMPT_BLOCK_ORDER — the order, written down, as a list. Later text
//      out-shouts earlier text in a 24,000-character prompt, so position IS
//      policy, and every `push` below has a comment saying why it sits where it
//      sits. `assemblePolicyBlocks` returns the blocks with their ids attached;
//      `buildAstraPrompt` is the same function it always was, joining them.
//
//   2. The blocks are readable as DATA. `policy.test.ts` walks every block of
//      every assembly and asserts that no two of them contradict each other,
//      from an extensible list of contradiction classes. Revert T106 and that
//      test goes red.

import {
  dataIntentDirective,
  type DataIntentMode,
} from '../generation/questions/data-intent.js';
import type { PartialScope } from '../generation/types/partial-gen.types.js';
import { TS_ONLY_SERVER_RULE, shouldCheckTsOnly } from '../sandbox/ts-only-gate.js';
import {
  ADMIN_PANEL_RULE,
  ASK_THE_USER_RULE,
  MOTION_RULE,
  NO_INTERACTIVE_3D_RULE,
  STRUCTURE_FROM_BRIEF_RULE,
  THREE_D_RULE,
  WARM_REFINE_RULE,
  type MotionLevel,
} from './policy-rules.js';
import {
  SCAFFOLD_PREAMBLE,
  companionBackendDirectives,
  type CompanionBackendMode,
} from './policy-scaffolds.js';

export * from './policy-rules.js';
export * from './policy-scaffolds.js';

/**
 * THE ORDER. Every block a build prompt can carry, in the order
 * `assemblePolicyBlocks` emits it.
 *
 * Read as a precedence list top-to-bottom: earlier is weaker, because the model
 * weights the end of a long prompt more heavily and every rule here was added to
 * stop a specific measured defect. Several entries are mutually exclusive by
 * construction (`project-context` XOR `warm-refine`, `no-interactive-3d` XOR
 * `three-d`, `figma-design` XOR `figma-context-path`, `reference-design` XOR
 * `attachment-paths`), so a real assembly is always a SUBSEQUENCE of this list,
 * never the whole of it.
 *
 * `credentials` and `scene-match` sit inside the `three-d` branch — that is
 * where the code puts them today, so that is where they are written down. It
 * means a non-3D build never receives the credentials block; recorded here
 * rather than quietly fixed, because this task is a refactor.
 */
export const PROMPT_BLOCK_ORDER = [
  'scaffold-preamble',
  'brief',
  'structure-from-brief',
  'project-context',
  'warm-refine',
  'ask-the-user',
  'data-intent',
  'admin-panel',
  'companion-backend',
  'shared-product-facts',
  'ts-only-server',
  'media-assets',
  'motion',
  'no-interactive-3d',
  'three-d',
  'credentials',
  'scene-match',
  'existing-code-context',
  'module-spec',
  'figma-design',
  'figma-context-path',
  'reference-design',
  'attachment-paths',
  'verbatim-assets',
  'image-assets',
] as const;

/** One entry of {@link PROMPT_BLOCK_ORDER}. */
export type PolicyBlockId = (typeof PROMPT_BLOCK_ORDER)[number];

/** A named piece of the prompt, so it can be checked against its neighbours. */
export interface PolicyBlock {
  readonly id: PolicyBlockId;
  readonly text: string;
}

/** Re-exported for callers that only ever wanted the type. */
export type { DataIntentMode, PartialScope };

/**
 * Does this build get STRUCTURE_FROM_BRIEF_RULE?
 *
 * Every WEB build (the structure it is about is a page's sections) plus any motion
 * turn, which covers refine — refine passes a motion level and no scaffold, and a
 * follow-up like "add a pricing section" is exactly where a template formula would
 * otherwise reassert itself. Mobile is excluded on purpose: an Expo app is
 * screen-driven, not section-driven, so the rule would be noise in its prompt.
 */
export function structureRuleApplies(
  scaffold: 'web' | 'web-db' | 'mobile' | 'web-experience' | undefined,
  motionLevel: MotionLevel | undefined,
): boolean {
  if (scaffold === 'web' || scaffold === 'web-db' || scaffold === 'web-experience') return true;
  if (scaffold === 'mobile') return false;
  return motionLevel === 'animated' || motionLevel === '3d';
}

export function assemblePolicyBlocks(
  basePrompt: string,
  extra: {
    figmaContextPath?: string | undefined;
    /** Full extracted Figma design system + exact copy + multi-page plan (FigmaBuildSpec prompt block). */
    figmaDesign?: string | undefined;
    attachmentPaths?: string[] | undefined;
    /** Vision-transcribed UI spec from an attached design image (image-to-app). */
    imageSpec?: string | undefined;
    /**
     * In-container absolute paths where the attachments' ORIGINAL bytes are
     * ALSO staged verbatim (public/assets, layout-aware — see
     * `attachmentAssetTargetDir` and AttachmentService.stageAttachmentsIntoAssets).
     * Additive to `imageSpec`/`attachmentPaths` above: the transcription stays
     * the style reference, this is the "use this EXACT file" pointer. Absent/
     * empty ⇒ no block, prompt unchanged.
     */
    verbatimAssetPaths?: string[] | undefined;
    existingCodeContext?: string | undefined;
    /**
     * Pre-rendered workspace INDEX from renderProjectContext(), injected verbatim
     * on a refinement whose opencode session could not be continued.
     *
     * It carries its own heading and its own "do not go exploring" instruction,
     * because that instruction is the entire point: a cold refine session used to
     * survey the whole tree before touching anything. Placed immediately after
     * the edit request so it is the first thing qualifying it — parked at the
     * bottom, the generic build directives would out-shout it and the model would
     * go looking anyway. Undefined/'' ⇒ no block, prompt unchanged.
     */
    projectContext?: string | undefined;
    /**
     * This refinement CONTINUES the opencode session that built the app, so the
     * whole build conversation is already in context. Appends the warm-start
     * rule; mutually exclusive with `projectContext` (one replaces the other).
     */
    refineWarmStart?: boolean | undefined;
    partialScope?: PartialScope | undefined;
    moduleSpec?: string | undefined;
    /** Prepend the Next.js/Expo scaffold directives. Omit for partial/arbitrary repos. */
    scaffold?: 'web' | 'web-db' | 'mobile' | 'web-experience' | undefined;
    /**
     * Composer motion level. 'animated'/'3d' append the motion (and, for '3d',
     * the 3D) directives; undefined/'standard' leaves the prompt unchanged.
     */
    motionLevel?: MotionLevel | undefined;
    /** Pre-rendered REAL IMAGES block from renderImageAssetsPrompt(). Injected verbatim. */
    imageAssetsBlock?: string | undefined;
    /**
     * Pre-rendered 3D SCENE block from renderSceneMatchPrompt(). Injected
     * verbatim, immediately after THREE_D_RULE because it QUALIFIES that rule
     * (which scene, with which params) — parked at the bottom of the prompt the
     * generic guidance above would out-shout it. Only ever set for a '3d' web
     * build; undefined/'' ⇒ no block, prompt unchanged.
     */
    sceneMatchBlock?: string | undefined;
    /**
     * The composer's "Interactive 3D" switch, on a '3d' build type.
     *
     * `false` means the user deliberately asked for a 3D-TIER build with NO
     * standing scene — almost always because they turned the scroll film on
     * instead and want the film to be the whole picture. Absent ⇒ true, which is
     * what a bare 3D run and every pre-existing caller gets.
     *
     * MEASURED, twice, 2026-08-15: with the switch off and the film on, the page
     * still shipped a 3D element sitting in the middle of the screen, and asking
     * for its removal in a refinement worked — proving nothing wanted it there in
     * the first place. THREE_D_RULE was injected on `motionLevel === '3d'` alone,
     * so the model was being told to build a standing scene by a rule that could
     * not see the switch. `sceneBlockEligible` already honoured it; only the
     * prompt rule did not.
     */
    interactive3d?: boolean | undefined;
    /**
     * Sign-in credentials the PLATFORM has already written into `.env.local`
     * (app-credentials.ts). Present on every fresh web build.
     *
     * The block never carries the literal password — the model reads it from
     * `process.env`, and a secret in the prompt is a secret in every log and
     * token ledger. What it carries is the instruction not to invent its own,
     * which is the actual defect: the model used to write its own values (often
     * the auth skill's `owner@example.com` example) and nobody told the user.
     */
    credentialsBlock?: string | undefined;
    /**
     * Pre-rendered SCROLL-VIDEO HERO block from renderScrollVideoPrompt().
     * Injected verbatim, same pattern as imageAssetsBlock. Set ONLY when the
     * media feature actually engaged (intent said yes AND a source image was
     * secured AND its poster is staged) — a silent no-op must stay silent, and
     * describing a `/media/hero` directory that does not exist would send the
     * model composing a component against 404s.
     */
    mediaAssetsBlock?: string | undefined;
    /**
     * This run ships a companion Node backend in `<appDir>/server` — append the
     * full-stack directives for the right WORKSPACE (our template vs a cloned
     * mobile/web repo). Undefined ⇒ no backend, no block.
     */
    companionBackend?: CompanionBackendMode | undefined;
    /**
     * Extend runs only: repo-relative path of the COMMITTED API client we injected
     * into the cloned repo (stagePartialApiClient). Named in the prompt because the
     * greenfield helpers the mobile preamble talks about do not exist in a user repo.
     */
    apiClientPath?: string | null | undefined;
    /**
     * DUAL runs only: the expanded brief, appended VERBATIM and IDENTICALLY to
     * both lanes' prompts as the one set of product facts they may draw on.
     *
     * Both lanes already receive the same `basePrompt`, and both get the same
     * brief written to `.vessel/brief.md` — which is exactly why the divergence in
     * gen c9e7ee62 is instructive: a file the model may or may not open is not
     * grounding. Nothing in the prompt named the brief, so each lane filled the
     * gaps between the brief's sentences on its own and the two halves came back
     * about different books. Undefined ⇒ no block (every single-lane run).
     */
    sharedProductFacts?: string | undefined;
    /**
     * The user asked for a hosted ADMIN PANEL. Appends the content-manifest
     * contract: every user-facing string must live in `content/site.json`,
     * because that manifest IS the panel's editing surface. Undefined/false ⇒
     * no block, prompt unchanged.
     */
    adminPanel?: boolean | undefined;
    /**
     * What the user answered about form submissions. Appends the matching
     * contract — including, for 'ui_only', an explicit instruction NOT to fake a
     * backend, because a submit handler that mimics saving is worse than one
     * that plainly does not. Undefined ⇒ no block, prompt unchanged.
     */
    dataIntent?: DataIntentMode | undefined;
  },
): PolicyBlock[] {
  // The scaffold preamble and the brief are ONE string today (the preamble is
  // template-literal'd in front of the brief). They are two blocks here and the
  // join below puts them back together byte-for-byte — a block that cannot be
  // named on its own cannot be checked against the others.
  const parts: PolicyBlock[] = extra.scaffold
    ? [
        { id: 'scaffold-preamble', text: `${SCAFFOLD_PREAMBLE[extra.scaffold]}\n\n` },
        { id: 'brief', text: basePrompt },
      ]
    : [{ id: 'brief', text: basePrompt }];
  const push = (id: PolicyBlockId, text: string): void => {
    parts.push({ id, text });
  };
  // STRUCTURE PRECEDENCE — this must be the FIRST block after the brief.
  //
  // `basePrompt` is the user's prompt with the clarifying answers already appended
  // to it (`USER PREFERENCES (from clarifying questions)`, built by
  // prompt-suffix.util.ts and concatenated at the route). Everything pushed BELOW
  // this line is a default written as an imperative, and later text out-shouts
  // earlier text — so the answers only actually win if something states the
  // precedence explicitly, immediately under the words it is protecting.
  if (structureRuleApplies(extra.scaffold, extra.motionLevel)) {
    push('structure-from-brief', STRUCTURE_FROM_BRIEF_RULE);
  }
  // The workspace index, for a refine that starts without session memory. Must
  // sit here — directly under the edit request — so "you already know this
  // project, don't go looking" qualifies the request itself.
  if (extra.projectContext) {
    push('project-context', extra.projectContext);
  } else if (extra.refineWarmStart) {
    push('warm-refine', WARM_REFINE_RULE);
  }
  // You may ask. Placed with the other build-shaping contracts because it
  // changes how the model treats a thin brief: guess and move on, but say what
  // you guessed about.
  push('ask-the-user', ASK_THE_USER_RULE);
  // Admin panel: right after the scaffold preamble, alongside the other
  // build-shaping contracts — the content rules change how EVERY page is
  // written, so they must not sit below the design/context blocks.
  // Where submitted data goes. Sits with the other build-shaping contracts,
  // above the design blocks: it decides whether a form is real, which is not a
  // styling question.
  if (extra.dataIntent) {
    push('data-intent', dataIntentDirective(extra.dataIntent));
  }
  if (extra.adminPanel) {
    push('admin-panel', ADMIN_PANEL_RULE);
  }
  // Full-stack mobile: fold in the companion-backend directives right after the
  // scaffold preamble so they're high-priority context for the build.
  if (extra.companionBackend) {
    push('companion-backend', companionBackendDirectives(extra.companionBackend, extra.apiClientPath));
  }
  // The dual contract's "product facts below" — immediately below it, because it
  // is the referent of every "come from the product facts" rule in that block.
  if (extra.sharedProductFacts?.trim()) {
    push('shared-product-facts',
      '\n\n--- SHARED PRODUCT FACTS (identical text was given to the other half) ---\n' +
        'This is the agreed description of the product. Both halves were handed this exact ' +
        'text. Names, entities, features and any concrete content come from HERE — where it is ' +
        'silent, build the general capability and let the API supply the content; do not invent ' +
        'a specific example and treat it as real.\n\n' +
        extra.sharedProductFacts.trim() +
        '\n',
    );
  }
  // LANGUAGE PRECEDENCE — server code we write is TypeScript, whatever the
  // subject repo is written in.
  //
  // Position is the whole point. It sits IMMEDIATELY under the companion-backend
  // block (the file-emission rules for server code: "define tables in
  // server/src/db/schema.ts, add route modules under server/src/routes/") and
  // ABOVE `existingCodeContext`, which is the text that carries
  // `Stack: languages=javascript` and "follow the conventions THIS repo uses".
  // Placed at the bottom of the prompt it would be a footnote under the
  // instruction it exists to qualify. See ts-only-gate.ts for the run that
  // shipped a JavaScript backend without it.
  if (
    shouldCheckTsOnly({
      partial: Boolean(extra.existingCodeContext ?? extra.partialScope),
      companionBackend: Boolean(extra.companionBackend),
    })
  ) {
    push('ts-only-server', TS_ONLY_SERVER_RULE);
  }
  // Motion/3D: same placement rationale as the mobile backend block — right
  // after the scaffold preamble so the composition rules land as high-priority
  // instructions, ahead of the figma/image/existing-code context.
  // THE STAGED FILM COMES FIRST, ahead of every motion/3D rule.
  //
  // It used to be pushed LAST — after the scaffold preamble, the motion rules,
  // THREE_D_RULE, figma, images and the existing-code context — while the motion
  // rules were deliberately placed early "so the composition rules land as
  // high-priority instructions". On a build that has a film, that ordering is
  // exactly backwards: the film block is the one that says what the page IS
  // (empty app/page.tsx, wrap everything in <ScrollVideoBackground>), and it was
  // the lowest-priority text in a ~24,000-character prompt.
  //
  // Measured 2026-08-16: builds shipped the template's default 3D demo page with
  // the frames sitting unused in public/media. The film had been produced,
  // staged and described — and out-shouted. Every rule added since (typography,
  // write-early, no-3D, curated-library) lands early and loud, so the gap only
  // widened.
  //
  // When a film exists it is the page's defining decision, so it is stated
  // before the rules that merely describe how to decorate it.
  if (extra.mediaAssetsBlock) {
    push('media-assets', extra.mediaAssetsBlock);
  }
  if (extra.motionLevel === 'animated' || extra.motionLevel === '3d') {
    push('motion', `\n\n--- Motion (this is an ANIMATED build) ---\n${MOTION_RULE}`);
    // `interactive3d === false` is a deliberate "3D tier, but NO standing scene"
    // — the user turned the switch off, almost always because the scroll film is
    // meant to be the whole picture. THREE_D_RULE orders a standing scene and
    // tells the model the 3D carries the opening viewport, so injecting it here
    // was an instruction to build the exact element the user had switched off.
    // `sceneBlockEligible` already respected the switch; this did not.
    // The switch OFF is a positive instruction, not merely the absence of one:
    // the starter page already contains 3D, so saying nothing leaves it there.
    if (extra.motionLevel === '3d' && extra.interactive3d === false) {
      push('no-interactive-3d', NO_INTERACTIVE_3D_RULE);
    }
    if (extra.motionLevel === '3d' && extra.interactive3d !== false) {
      push('three-d', THREE_D_RULE);
      // The deterministic scene choice belongs HERE, right where THREE_D_RULE
      // tells the model to pick a scene — it is the answer to that instruction.
      if (extra.credentialsBlock) {
        push('credentials', `\n\n${extra.credentialsBlock}`);
      }
      if (extra.sceneMatchBlock) {
        push('scene-match', `\n\n${extra.sceneMatchBlock}`);
      }
    }
  }
  if (extra.existingCodeContext) {
    push('existing-code-context',
      `\n\n--- Existing codebase context (extend build${
        extra.partialScope ? `, scope: ${extra.partialScope}` : ''
      }) ---\n${extra.existingCodeContext}`,
    );
  }
  if (extra.moduleSpec) {
    push('module-spec', `\n\n--- Module spec ---\n${extra.moduleSpec}`);
  }
  if (extra.figmaDesign) {
    // The full extracted design system + verbatim copy + multi-page inheritance
    // plan. Inline it (not just a pointer) so the model builds to the EXACT tokens
    // and copy — this is what makes the rebuild faithful instead of a lookalike.
    push('figma-design', `\n\n${extra.figmaDesign}`);
  } else if (extra.figmaContextPath) {
    push('figma-context-path',
      `\n\nA Figma design reference is staged at ${extra.figmaContextPath} — read it and match the layout, spacing, and colors exactly.`,
    );
  }
  if (extra.imageSpec) {
    // Image-to-app: the codegen model is text-only, so lead with the vision
    // model's transcription of the attached design as the authoritative visual
    // spec. (The raw image is also staged under /app/.attachments for a future
    // vision-capable build model, but a text model can only act on this spec.)
    push('reference-design',
      `\n\n--- REFERENCE DESIGN (transcribed from the user's attached image) ---\n` +
        `The user attached a reference design. Rebuild the UI to match it as closely as ` +
        `possible — layout, structure, colors (use the exact hex values), typography, spacing, ` +
        `and components. Treat this as the authoritative visual specification:\n\n${extra.imageSpec}`,
    );
  } else if (extra.attachmentPaths && extra.attachmentPaths.length > 0) {
    push('attachment-paths',
      `\n\nReference image attachment(s) staged at: ${extra.attachmentPaths.join(', ')} — use them as visual reference.`,
    );
  }
  if (extra.verbatimAssetPaths && extra.verbatimAssetPaths.length > 0) {
    // BOTH uses stated explicitly: the block(s) above are the STYLE reference
    // (transcribed or pointed-at, may be regenerated to match); this is the
    // "use this EXACT file, do not regenerate it" pointer.
    push('verbatim-assets',
      `\n\n--- Verbatim asset file(s) ---\n` +
        `The user's attached image file(s) are ALSO staged VERBATIM (unmodified, original bytes) at: ` +
        `${extra.verbatimAssetPaths.join(', ')}. When the user's prompt asks to use a SPECIFIC image ` +
        `(a logo, a product photo, a named asset), reference these exact files directly in the app ` +
        `(e.g. \`/attachments/<id>.png\` from the public/ or assets/ folder they were staged into) — ` +
        `do NOT regenerate, recreate, or substitute them with a placeholder or a different image. When ` +
        `the prompt only wants the overall LOOK replicated (not a specific asset reused), use the ` +
        `reference design above instead.`,
    );
  }
  if (extra.imageAssetsBlock) {
    // Real, relevant photos (Unsplash) the model should use instead of placeholders.
    push('image-assets', extra.imageAssetsBlock);
  }
  return parts;
}

/**
 * The prompt, as one string — byte-identical to what this function returned when
 * it lived in `pipeline.service.ts`. It is `assemblePolicyBlocks` joined, and
 * nothing else, so there is exactly one definition of the order.
 */
export function buildAstraPrompt(
  basePrompt: string,
  extra: Parameters<typeof assemblePolicyBlocks>[1],
): string {
  return assemblePolicyBlocks(basePrompt, extra)
    .map((block) => block.text)
    .join('');
}
