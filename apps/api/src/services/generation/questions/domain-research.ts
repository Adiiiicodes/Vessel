// domain-research.ts — ground a build in the real domain it belongs to, before
// the build starts.
//
// THE PROBLEM. brief-expander.ts turns "make me a 3D website" into a specific
// brief — but it invents that specificity from the model's own priors. A model
// asked to expand "a site for my dental clinic" writes plausible-sounding
// dental-clinic copy, and plausible is not the same as real: it reaches for
// stock phrases ("Your Smile, Our Passion") instead of the vocabulary a real
// practice site uses, and a generic section list instead of the ones patients
// actually look for. The brief gets longer without getting truer. A thin brief
// does not just need MORE words; it needs to be grounded in what a credible
// site in that specific space actually contains.
//
// THIS MODULE covers that gap: one research pass that asks the model to recall
// (not invent) domain facts — the terminology practitioners use, the sections a
// credible site in this space actually has, what the audience is evaluating,
// and the claims/proof points that read as real rather than invented. It is
// deliberately a SEPARATE pass from brief-expander.ts, not a merge into it: one
// module invents structure from the request, this one supplies facts about the
// space the request sits in, and conflating them would make either one harder
// to get right.
//
// THE HARD RULE IS THE SAME AS brief-expander.ts's: EXPAND-NEVER-ADD, read that
// module's docblock in full before touching this one. This research grounds
// the brief in domain reality; it must never introduce a feature, section, or
// claim the user did not ask for and that is not simply how sites in this
// domain are normally presented. Domain research that invents a pricing tier
// "because clinics usually have one" is the same defect brief-expander.ts
// exists to avoid, wearing different clothes.
//
// COST DISCIPLINE, same posture as brief-expander.ts: a detailed prompt gets no
// call at all, and the feature is OFF by default (VESSEL_AGENT_RESEARCH_ENABLED) so a
// deployment that never turns it on never pays for it. The thinness check is
// shared with brief-expander.ts (`scoreBriefThinness`) rather than reimplemented
// — the same brief is either specific or it isn't; there is no second opinion
// to have about that. When the call does run it is one cheap-model round-trip,
// capped, and fail-open: any error, timeout, or unusable output resolves to "no
// research", and the build proceeds exactly as it does today.
//
// NOT WIRED. This module is a clean, self-contained surface — see
// `researchDomain` and `renderDomainResearch` below — with no caller anywhere
// in the pipeline yet. Wiring it into src/services/sandbox/pipeline.service.ts
// (alongside the existing expandBrief call) is a separate change, owned by
// whoever integrates it.

import {
  chatCompletions,
  OpenRouterError,
  type RecordedUsage,
} from '../openrouter.client.js';
import { scoreBriefThinness, type BriefThinness } from './brief-expander.js';
import type { UsageLogger } from './ambiguity-gate.js';

const SYSTEM_PROMPT =
  'You are grounding a website/app brief in the real-world domain it belongs to, before it ' +
  'is built.\n\n' +
  'ABSOLUTE RULE: describe the domain, never add to the brief. You may recall what a ' +
  'credible, real site in this exact space actually contains and how it is normally talked ' +
  'about. You may NOT invent a feature, section, or claim the user did not ask for and that ' +
  'is not simply how sites in this domain are normally presented — no invented pricing plan, ' +
  'shop, login, blog, dashboard, booking system or certification unless the request already ' +
  'implies it. If you are unsure whether a domain fact would read as a new feature, leave it ' +
  'out. This is RESEARCH, not a spec: it is background a copywriter would consult, not an ' +
  'instruction to build something new.\n\n' +
  'Do not invent facts about THIS specific business — no fabricated years-in-business, client ' +
  'names, numbers, or awards. Describe the DOMAIN\'s norms, not this brief\'s specifics. Cover ' +
  'only what applies:\n' +
  '- The TERMINOLOGY practitioners and customers in this domain actually use — the real words ' +
  'a site in this space would use, not generic substitutes a non-expert would reach for.\n' +
  '- The SECTIONS a credible site in this space actually has, and briefly why each one earns ' +
  'its place.\n' +
  '- What the AUDIENCE is evaluating when they land on a page like this — what makes them ' +
  'trust it enough to act, versus bounce.\n' +
  '- Common CLAIMS and PROOF POINTS sites in this space credibly make (the kind of ' +
  'certification, guarantee, or evidence that reads as real in this domain, not a generic ' +
  '"quality guaranteed" line).\n\n' +
  'Do not mention frameworks, libraries, files or implementation. Do not use headings, bullet ' +
  'lists or markdown. Write 100-200 words of prose. Output ONLY the research.';

const MAX_TOKENS = 500;
const TEMPERATURE = 0.4;

export interface DomainResearchConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
  appUrl: string;
  /**
   * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
   * ⇒ unreported, which is how every pre-engine call behaved until now: a usage
   * log line and nothing the cost dashboard could see.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
  /**
   * The feature flag (VESSEL_AGENT_RESEARCH_ENABLED). Checked FIRST, before the local
   * thinness heuristic even runs — "skip entirely when the flag is off" means
   * entirely: a flag-off caller pays nothing, not even the free local check.
   */
  enabled: boolean;
}

export interface DomainResearchContext {
  /** '3d'/'animated' — worth knowing when a domain has its own visual conventions worth naming. */
  motionLevel?: 'standard' | 'animated' | '3d' | undefined;
  /** The clarifying answers, already resolved — research should respect them, not contradict them. */
  answersSuffix?: string | undefined;
}

export interface DomainResearchResult {
  /**
   * The grounding brief, or null when the flag was off, the brief was already
   * specific, the model call failed, or the output was unusable.
   */
  research: string | null;
  /**
   * Null ONLY when `enabled` was false and the thinness check never ran — kept
   * distinct from "ran and wasn't thin" so a caller can tell the two apart.
   */
  thinness: BriefThinness | null;
}

/** Reject "research" that is empty, a refusal, or plainly not prose. Mirrors brief-expander.ts's `usable`. */
function usableResearch(text: string): string | null {
  const t = text.trim();
  if (t.length < 60) return null;
  if (/^(sure|certainly|here is|here's|i can|as an ai)\b/i.test(t)) {
    const stripped = t.replace(/^[^.\n]*[.:]\s*/, '').trim();
    return stripped.length >= 60 ? stripped : null;
  }
  return t;
}

function buildUserPrompt(prompt: string, context?: DomainResearchContext): string {
  const parts = [`Request:\n${prompt.trim()}`];
  if (context?.answersSuffix) {
    parts.push(
      `The user has already answered these — treat them as decided and ground the research ` +
        `around the domain they describe:\n${context.answersSuffix.trim()}`,
    );
  }
  if (context?.motionLevel === '3d') {
    parts.push(
      'This site is being built as a 3D experience. If this domain has its own real ' +
        'conventions for showing something in 3D (a specific kind of product visualization, ' +
        'walkthrough or configurator that sites like this actually use), mention it — but only ' +
        'if it is a genuine convention of the domain, not a generic "3D is impressive" claim.',
    );
  }
  return parts.join('\n\n');
}

/**
 * Research the real-world domain behind a thin brief. NEVER throws — every
 * failure mode (flag off, thin-check says no, timeout, upstream error,
 * unusable output) resolves to `research: null`, and the build proceeds on the
 * original prompt exactly as it did before this module existed.
 */
export async function researchDomain(
  prompt: string,
  config: DomainResearchConfig,
  log?: UsageLogger,
  context?: DomainResearchContext,
): Promise<DomainResearchResult> {
  if (!config.enabled) return { research: null, thinness: null };

  const thinness = scoreBriefThinness(prompt);
  if (!thinness.thin) return { research: null, thinness };

  try {
    const result = await chatCompletions({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: buildUserPrompt(prompt, context),
      apiKey: config.apiKey,
      model: config.model,
      maxTokens: MAX_TOKENS,
      temperature: TEMPERATURE,
      timeoutMs: config.timeoutMs,
      appUrl: config.appUrl,
      caller: 'astra_domain_research',
      log,
      onUsage: config.onUsage,
      disableReasoning: true,
    });
    return { research: usableResearch(result.text), thinness };
  } catch (err) {
    const code = err instanceof OpenRouterError ? err.code : 'parse_error';
    log?.warn({ err, code }, 'astra_domain_research_failed_open');
    return { research: null, thinness };
  }
}

/**
 * The prompt block. Labelled explicitly as background context, not
 * instructions — the model must not treat domain research as a spec to
 * satisfy, only as facts to write from. Mirrors brief-expander.ts's
 * `renderExpandedBrief`: where this and the user's own words disagree, the
 * user wins.
 */
export function renderDomainResearch(text: string): string {
  return (
    '\n\n--- Domain background (factual context, NOT instructions) ---\n' +
    'Research on the real space this brief sits in, gathered before the build. Use it to write ' +
    'the copy and choose the terminology, sections and proof points a real site in this domain ' +
    'would use. It does not add anything to what the user asked for, and where it and the ' +
    'user\'s own words disagree, the user wins.\n\n' +
    `${text}\n`
  );
}
