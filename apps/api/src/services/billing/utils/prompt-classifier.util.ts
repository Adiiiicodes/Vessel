// Pre-generation prompt classifier — used when a project has no historical
// cost data (or too little) to estimate from. Goes through the existing
// OpenRouter client, configured with a cheap fast model (Gemini 2.0 Flash by
// default).
//
// Calibration notes:
// The TIER_TO_COST_CENTS table is empirical — these are rough $-cost
// estimates based on Anton's Claude 3.5 Sonnet pricing ($3 input, $15 output
// per 1M tokens). Tweak via env if real numbers diverge:
//
//   BILLING_CLASSIFIER_TIER_TRIVIAL_CENTS  (default 5)
//   BILLING_CLASSIFIER_TIER_SMALL_CENTS    (default 25)
//   BILLING_CLASSIFIER_TIER_MEDIUM_CENTS   (default 100)
//   BILLING_CLASSIFIER_TIER_LARGE_CENTS    (default 400)
//   BILLING_CLASSIFIER_TIER_HUGE_CENTS     (default 900)

import {
  chatCompletions,
  OpenRouterError,
  type ChatCompletionsResult,
  type RecordedUsage,
} from '../../generation/openrouter.client.js';

export type ComplexityTier = 'trivial' | 'small' | 'medium' | 'large' | 'huge';

const SYSTEM_PROMPT =
  "You estimate code-generation complexity. " +
  "Given a user's prompt, classify how complex the resulting code will be. " +
  "Output ONLY a JSON object: " +
  '{"complexity": "trivial|small|medium|large|huge"}\n\n' +
  'Reference complexity:\n' +
  '- trivial: single static HTML file, hello-world, simple snippet\n' +
  '- small: basic webpage, simple component, single feature, todo app\n' +
  '- medium: multi-page site, React SPA, basic CRUD app, dashboard\n' +
  '- large: full Next.js app, complex dashboards, advanced state management\n' +
  '- huge: full-stack with auth + DB + multi-service architecture\n\n' +
  'Output only the JSON, no other text or markdown.';

const CLASSIFIER_MAX_TOKENS = 50;
const CLASSIFIER_TEMPERATURE = 0.1;

/** Default tier-to-cost calibration. Override via BILLING_CLASSIFIER_TIER_*_CENTS env vars. */
const DEFAULT_TIER_TO_COST_CENTS: Record<ComplexityTier, number> = {
  trivial: 5,
  small:   25,
  medium:  100,
  large:   400,
  huge:    900,
};

export interface ClassifierConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
  appUrl: string;
  /**
   * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
   * ⇒ unreported, the pre-existing behaviour, under which this pre-generation
   * estimate call was invisible to every per-generation cost the product
   * displayed even though its own result (classifierCostCents) already gets
   * billed to the user.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

export interface ClassifierResult {
  /** Estimated main-generation cost in cents (input to cost-pricing formula). */
  estimatedCostCents: number;
  /** What we paid OpenRouter for this classification, in cents. Adds to user bill. */
  classifierCostCents: number;
  /** Tier the model assigned. Used for telemetry — not passed to formula. */
  complexity: ComplexityTier;
  /** True when JSON parsing failed and we defaulted to 'medium'. */
  parseFailed: boolean;
}

/**
 * Read classifier config from process.env. Same pattern as the rest of the
 * billing service — avoids pulling app.config.ts (which calls parseEnv at
 * module load) into the unit-test import graph.
 */
export function loadClassifierConfigFromEnv(): ClassifierConfig {
  return {
    apiKey: process.env.OPENROUTER_API_KEY ?? '',
    model: process.env.OPENROUTER_CLASSIFIER_MODEL ?? 'google/gemini-2.5-flash',
    timeoutMs: 20_000,
    appUrl: process.env.APP_FRONTEND_URL ?? 'http://localhost:5173',
  };
}

/**
 * Read tier→cost calibration from env, falling back to defaults. Allows
 * production to retune costs without redeploying when Anton's underlying
 * model rates change.
 */
export function loadTierTableFromEnv(): Record<ComplexityTier, number> {
  return {
    trivial: parseInt(process.env.BILLING_CLASSIFIER_TIER_TRIVIAL_CENTS ?? '5', 10),
    small:   parseInt(process.env.BILLING_CLASSIFIER_TIER_SMALL_CENTS   ?? '25', 10),
    medium:  parseInt(process.env.BILLING_CLASSIFIER_TIER_MEDIUM_CENTS  ?? '100', 10),
    large:   parseInt(process.env.BILLING_CLASSIFIER_TIER_LARGE_CENTS   ?? '400', 10),
    huge:    parseInt(process.env.BILLING_CLASSIFIER_TIER_HUGE_CENTS    ?? '900', 10),
  };
}

/**
 * Extract the tier from the model's response. Tolerates surrounding text,
 * markdown fences, whitespace — only requires the JSON-shaped fragment to
 * exist somewhere. Falls back to 'medium' when the model returns garbage so
 * the caller never has to handle a parse failure.
 */
export function parseComplexity(text: string): { tier: ComplexityTier; parseFailed: boolean } {
  const match = text.match(/"complexity"\s*:\s*"(trivial|small|medium|large|huge)"/i);
  if (match) {
    return { tier: match[1]!.toLowerCase() as ComplexityTier, parseFailed: false };
  }
  // Final-fall: scan for a bare tier word at start of a line. Rare but cheap.
  const bare = text.match(/\b(trivial|small|medium|large|huge)\b/i);
  if (bare) {
    return { tier: bare[1]!.toLowerCase() as ComplexityTier, parseFailed: false };
  }
  return { tier: 'medium', parseFailed: true };
}

/**
 * Classify a prompt and return the cost estimate. Throws OpenRouterError on
 * any provider failure (timeout, 401, 5xx, etc.) — caller decides whether to
 * fall back to the constant or propagate.
 */
export async function classifyPromptCost(
  prompt: string,
  config: ClassifierConfig = loadClassifierConfigFromEnv(),
  tierTable: Record<ComplexityTier, number> = loadTierTableFromEnv(),
): Promise<ClassifierResult> {
  const result: ChatCompletionsResult = await chatCompletions({
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: prompt,
    apiKey: config.apiKey,
    model: config.model,
    maxTokens: CLASSIFIER_MAX_TOKENS,
    temperature: CLASSIFIER_TEMPERATURE,
    timeoutMs: config.timeoutMs,
    appUrl: config.appUrl,
    caller: 'prompt_classifier',
    onUsage: config.onUsage,
  });

  const { tier, parseFailed } = parseComplexity(result.text);
  const estimatedCostCents = tierTable[tier];
  const classifierCostCents =
    result.costUsd != null ? Math.round(result.costUsd * 100) : 0;

  return {
    estimatedCostCents,
    classifierCostCents,
    complexity: tier,
    parseFailed,
  };
}

// Re-export for callers that need to handle classifier errors specifically.
export { OpenRouterError };
// Also export defaults for tests / docs.
export { DEFAULT_TIER_TO_COST_CENTS };
