// brief-expander.ts — turn a thin request into a brief detailed enough to build
// something good from, WITHOUT inventing what the user wants.
//
// THE PROBLEM. "make me a 3D website" is a real prompt people send. There is no
// subject, no audience, no content, no idea what the 3D is of. The model has to
// invent all of it under time pressure while also writing code, and what comes
// back is generic — an abstract blob over a gradient, lorem-adjacent copy, a
// layout that would fit any company and therefore fits none.
//
// Clarifying questions (ambiguity-gate.ts) cover the decisions only the user can
// make. This covers a different half: the decisions nobody needs to be asked
// about, which just need to be MADE — and made once, coherently, up front, in
// prose the build can be held to. A thin brief does not fail because the user
// withheld an opinion; it fails because nothing ever turned "a 3D website for my
// GPU brand" into a specific page.
//
// THE HARD RULE: EXPAND, NEVER ADD. The expansion may say more about what was
// already asked for — what the hero shows, what the sections are, what the copy
// is about, how it moves. It may not introduce a feature the user did not ask
// for: no invented pricing tier, no shop, no login, no blog. A brief that grows
// features is worse than a thin one, because the user now pays to build things
// they never wanted and has to ask for their removal.
//
// COST DISCIPLINE. A detailed prompt gets no call at all — the thinness check is
// free, local, and runs first. When the call does run it is one cheap-model
// round-trip, capped, and fail-open: any error and the build proceeds on the
// original prompt exactly as before.

import {
  chatCompletions,
  OpenRouterError,
  type RecordedUsage,
} from '../openrouter.client.js';
import type { UsageLogger } from './ambiguity-gate.js';

const SYSTEM_PROMPT =
  'You turn a thin website/app request into a specific, buildable brief.\n\n' +
  'ABSOLUTE RULE: expand, never add. You may describe in detail what the user ' +
  'already asked for. You may NOT introduce a feature they did not ask for — no ' +
  'invented pricing plans, shop, login, blog, dashboard, booking system or ' +
  'newsletter unless their request already implies it. If you are unsure whether ' +
  'something counts as a new feature, leave it out.\n\n' +
  'Write the brief as plain prose a designer could build from. Cover only what ' +
  'applies:\n' +
  '- WHO it is for and what they came to do.\n' +
  '- The specific SUBJECT — name the actual thing being sold, shown or offered. ' +
  'Never leave it abstract.\n' +
  '- The SECTIONS the page needs, in order, and what each one says. Be concrete ' +
  'about the content, not the layout.\n' +
  '- The TONE of the writing, and roughly what the headline is claiming.\n' +
  '- The VISUAL direction: mood, palette feel, typography weight, how dense or ' +
  'airy it should read.\n' +
  '- If the request involves 3D or heavy motion: what the 3D object or scene ' +
  'actually IS, what the visitor sees, how it behaves as they scroll, and how ' +
  'dominant it should be. This is the single most important thing to make ' +
  'specific — a vague 3D request produces a meaningless abstract shape.\n\n' +
  'Do not mention frameworks, libraries, files or implementation. Do not use ' +
  'headings, bullet lists or markdown. Write 120-220 words of prose. Output ONLY ' +
  'the brief.';

const MAX_TOKENS = 600;
const TEMPERATURE = 0.6;

/**
 * Word counts the thinness rule turns on.
 *
 * Two thresholds rather than one, because length and specificity fail
 * independently: a 200-word prompt can say nothing concrete ("it should be
 * really nice and people should like it"), and a 15-word one can name the
 * product, the audience, the sections and the mood and need no help at all.
 */
const SHORT_WORDS = 40;
const LONG_WORDS = 80;

/** Signals a short prompt needs before it counts as already specific. */
const DENSE_SIGNALS = 3;

/**
 * Concrete-noun signals: naming a product, an audience, a section or a feeling
 * is what separates "a site for Kestrel's carbon road bikes, aimed at weekend
 * racers" from "a bike website".
 */
const SPECIFICITY_SIGNALS = [
  /\b(for|aimed at|targeting)\s+\w+/i,
  /\b(section|page|hero|about|pricing|gallery|testimonial|faq|contact|footer|nav)\b/i,
  /\b(colou?r|palette|dark|light|minimal|bold|playful|elegant|brutalist|retro|modern)\b/i,
  /"[^"]{3,}"/,
  /\b(should|must|needs? to|include|show|feature)\b/i,
];

export interface BriefThinness {
  thin: boolean;
  words: number;
  signals: number;
}

/**
 * Is this brief thin enough to be worth expanding?
 *
 * Free and local, and it runs before any model call — a detailed prompt must
 * never cost a round-trip. Two independent measures, because either alone is
 * wrong: a long rambling prompt can still say nothing specific, and a short one
 * that names the product, the audience and the mood is perfectly buildable.
 */
export function scoreBriefThinness(prompt: string): BriefThinness {
  const text = prompt.trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  const signals = SPECIFICITY_SIGNALS.filter((r) => r.test(text)).length;
  // A short prompt has to be DENSELY specific to stand on its own — naming an
  // audience and one section is still not a page. A long one only has to say
  // something concrete at all; past that length the user has clearly told us
  // what they want and re-describing it back is not our job.
  const thin = (words < SHORT_WORDS && signals < DENSE_SIGNALS) || (words < LONG_WORDS && signals === 0);
  return { thin, words, signals };
}

export interface BriefExpanderConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
  appUrl: string;
  /**
   * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
   * ⇒ unreported, the pre-existing behaviour, under which this call's spend was
   * invisible to every per-generation cost the product displayed.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

export interface BriefExpanderContext {
  /** '3d'/'animated' makes the 3D/motion half of the brief the priority. */
  motionLevel?: 'standard' | 'animated' | '3d' | undefined;
  /** The clarifying answers, already resolved — the expansion must respect them. */
  answersSuffix?: string | undefined;
}

export interface ExpandedBrief {
  /** The expansion, or null when the prompt was already specific enough. */
  brief: string | null;
  thinness: BriefThinness;
}

/** Reject an "expansion" that is empty, a refusal, or plainly not prose. */
function usable(text: string): string | null {
  const t = text.trim();
  if (t.length < 80) return null;
  // A model that answered the instruction instead of following it.
  if (/^(sure|certainly|here is|here's|i can|as an ai)\b/i.test(t)) {
    const stripped = t.replace(/^[^.\n]*[.:]\s*/, '').trim();
    return stripped.length >= 80 ? stripped : null;
  }
  return t;
}

/**
 * Expand a thin brief. NEVER throws — every failure mode (thin-check says no,
 * timeout, upstream error, unusable output) resolves to `brief: null`, and the
 * build proceeds on the original prompt exactly as it did before.
 */
export async function expandBrief(
  prompt: string,
  config: BriefExpanderConfig,
  log?: UsageLogger,
  context?: BriefExpanderContext,
): Promise<ExpandedBrief> {
  const thinness = scoreBriefThinness(prompt);
  if (!thinness.thin) return { brief: null, thinness };

  const userParts = [`Request:\n${prompt.trim()}`];
  if (context?.answersSuffix) {
    userParts.push(
      `The user has already answered these — treat them as decided and build the brief ` +
        `around them:\n${context.answersSuffix.trim()}`,
    );
  }
  if (context?.motionLevel === '3d') {
    userParts.push(
      'This site is being built as a 3D experience. Be most specific about the 3D ' +
        'itself: name the object or scene, say what the visitor sees first, what ' +
        'happens as they scroll, and how much of the page it occupies.',
    );
  } else if (context?.motionLevel === 'animated') {
    userParts.push(
      'This site is being built with motion. Say which moments move and what the ' +
        'movement is doing for the reader — never motion for its own sake.',
    );
  }

  try {
    const result = await chatCompletions({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: userParts.join('\n\n'),
      apiKey: config.apiKey,
      model: config.model,
      maxTokens: MAX_TOKENS,
      temperature: TEMPERATURE,
      timeoutMs: config.timeoutMs,
      appUrl: config.appUrl,
      caller: 'astra_brief_expander',
      log,
      onUsage: config.onUsage,
      disableReasoning: true,
    });
    return { brief: usable(result.text), thinness };
  } catch (err) {
    const code = err instanceof OpenRouterError ? err.code : 'parse_error';
    log?.warn({ err, code }, 'astra_brief_expander_failed_open');
    return { brief: null, thinness };
  }
}

/**
 * The prompt block. Labelled as an interpretation, not as the user's words —
 * the model must know which is which, so that where they disagree the user
 * wins.
 */
export function renderExpandedBrief(brief: string): string {
  return (
    '\n\n--- Interpreted brief (worked out from the request above) ---\n' +
    'The request was short, so here is a fuller reading of it. Build to this level of ' +
    'specificity. Where it and the user\'s own words disagree, the user wins.\n\n' +
    `${brief}\n`
  );
}
