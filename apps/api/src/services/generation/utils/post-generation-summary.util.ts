// post-generation-summary.util.ts — the ONE extra chat message a finished
// generation gets: a short, warm "here's what I built" line, plus (only when
// the app has a sign-in) the credentials block.
//
// Two pieces, kept separate on purpose:
//   1. generateBuildSummaryText — an LLM call (same OpenRouter primitive the
//      title generator uses) that turns the user's original prompt into a
//      concrete, exciting couple of lines. Best-effort: any failure (timeout,
//      malformed response, missing key) degrades to a generic fallback line
//      rather than throwing. This function is NEVER allowed to fail the
//      generation whose result it is describing.
//   2. buildPostGenerationMessage — pure string assembly. Appends the
//      credentials block ONLY when credentials were actually passed in,
//      reusing app-credentials.ts's renderCredentialsChatMessage so the exact
//      "password on its own line, unadorned" format has one source of truth.
//
// SESSION_SECRET is never threaded through here — the route that calls this
// module only ever has `{ email, password }` to give it (see
// generation.routes.ts), and renderCredentialsChatMessage doesn't render the
// secret regardless of what's in the object handed to it.

import {
  chatCompletions,
  OpenRouterError,
  type UsageLogger,
  type RecordedUsage,
} from '../openrouter.client.js';
import { renderCredentialsChatMessage } from '../../sandbox/app-credentials.js';
import { sanitizeUserFacingModelText } from './reasoning-strip.util.js';

const SUMMARY_SYSTEM_PROMPT =
  "You write a short, warm, exciting message telling a non-technical user that " +
  "the app they asked for just finished building. 2-4 short lines, plain " +
  "language, no greetings (\"Hi\", \"Hello\"). Be concrete about what the app " +
  "actually lets them do, based on their request — not generic praise. NEVER " +
  "mention file names, frameworks, libraries, programming languages, or any " +
  "other implementation detail. No markdown headers, no bullet points — just " +
  "warm plain prose the user can read in a few seconds.";

/**
 * DELIVERY GROUNDING (night3/admin-db-precedence, 2026-08-05).
 *
 * Root cause of the confabulated-success bug: this module used to see ONLY the
 * user's original prompt, so its message was purely a paraphrase of the ASK,
 * never a check against what actually got DELIVERED. A generation that asked
 * for an admin panel but never got a real database (see
 * `stageStarterTemplate`'s adminPanel precedence in pipeline.service.ts), or one
 * that exhausted `clean_build_gate`'s repair budget without ever reaching a
 * clean build, still got the same "Great news! Your app is ready!" message,
 * because the route's only gate was `warmTerminationReason === 'completed'` —
 * which is derived from engine exit codes and knows nothing about either.
 *
 * These facts are the fix: real signals the pipeline already computes
 * (`runGenerationInWarmContainer`'s `adminDbProvisioned` / `cleanBuildVerified`,
 * threaded from `provisionAppDatabase` and `enforceCleanBuild` respectively),
 * threaded through the route into this module so the message can be grounded in
 * what happened rather than what was asked for.
 */
export interface DeliveryGroundingFacts {
  /** This generation's request had `admin_panel: true`. */
  adminPanelRequested: boolean;
  /**
   * Whether the admin panel's database layer actually came up verified — see
   * `provisionAppDatabase` in pipeline.service.ts. Null when the check never ran
   * for this build (no web lane, or the run never reached that step) — treated
   * as "no finding", never as a negative one.
   */
  adminDbProvisioned: boolean | null;
  /**
   * `clean_build_gate`'s own verdict for this run — false when the gate
   * exhausted its repair budget without reaching a clean, verified build (the
   * `clean_build_gate_unresolved` case). Null when the gate is disabled or never
   * ran (e.g. a mobile-only run) — again, "no finding", not a negative one.
   */
  cleanBuildVerified: boolean | null;
}

/**
 * Whether the delivered app fell short of what a plain "your app is ready"
 * message would claim. Pure and exported so the LLM-prompt branch
 * (`generateBuildSummaryText`) and the hard-gated template branch
 * (`buildPostGenerationMessage`) make EXACTLY the same call from the same
 * facts — the two must never disagree, or the LLM's own text and the fixed
 * disclaimer wrapped around it would read as contradicting each other.
 */
export function isDeliveryDegraded(facts?: DeliveryGroundingFacts): boolean {
  if (!facts) return false;
  if (facts.adminPanelRequested && facts.adminDbProvisioned === false) return true;
  if (facts.cleanBuildVerified === false) return true;
  return false;
}

const DEGRADED_SUMMARY_SYSTEM_PROMPT =
  "You write a short, honest message telling a non-technical user that the app " +
  "they asked for finished generating, but it did not fully come together this " +
  "time — either its database/admin-management setup did not complete, or a " +
  "final check found problems that were never resolved. 2-4 short lines, plain " +
  "language, no greetings (\"Hi\", \"Hello\"). Do NOT say the app is ready, " +
  "finished, or fully working. Be warm and encouraging, but clear that this " +
  "needs another pass, and suggest the user retry the generation or refine the " +
  "request. NEVER mention file names, frameworks, libraries, programming " +
  "languages, schemas, or any other implementation detail. No markdown headers, " +
  "no bullet points — just plain prose.";

/**
 * 160 was the right budget for a 2-4 line message from a NON-reasoning model,
 * and it is why run 2d464e3b's summary stopped mid-word: the model inlined a
 * `<think>` block, those tokens are charged against `max_tokens`, and the actual
 * message never got to finish. `disableReasoning` below closes that on the
 * OpenRouter route, but it is a gateway field with no effect on the DeepInfra
 * one — so the budget also carries enough headroom for a scratchpad that gets
 * emitted anyway and is then stripped. Still a tiny call.
 */
const SUMMARY_MAX_TOKENS = 400;
const SUMMARY_TEMPERATURE = 0.6;

/** Cap on how much of the user's prompt we forward to the summarizer. */
const PROMPT_MAX_CHARS = 2_000;

/** Used when the LLM call fails or returns nothing usable — never blocks the message. */
export const FALLBACK_SUMMARY_TEXT =
  "Your app is ready! I built exactly what you asked for — take a look and let me know what you'd like to change next.";

/** The degraded-delivery equivalent of {@link FALLBACK_SUMMARY_TEXT}. */
export const DEGRADED_FALLBACK_SUMMARY_TEXT =
  "Your app finished generating, but it didn't fully come together this time — take a " +
  "look and let me know, or just ask me to try again.";

/**
 * The HARD GATE. A fixed, non-LLM-controlled sentence stating the actual
 * delivery gap — assembled from `DeliveryGroundingFacts` alone, never from
 * model output. `generateBuildSummaryText` is ALSO given these same facts and
 * asked to write honestly (see `DEGRADED_SUMMARY_SYSTEM_PROMPT`), but that is
 * not relied on by itself: an LLM can still soften or omit the one thing that
 * matters while chasing "warm and encouraging", and its own fallback text on a
 * call failure has no guarantee of mentioning delivery at all. This sentence is
 * prepended in `buildPostGenerationMessage` whenever `isDeliveryDegraded` is
 * true, regardless of what the LLM wrote.
 */
function renderDegradedDeliveryDisclaimer(facts: DeliveryGroundingFacts): string {
  const adminDbFailed = facts.adminPanelRequested && facts.adminDbProvisioned === false;
  const buildUnresolved = facts.cleanBuildVerified === false;
  if (adminDbFailed && buildUnresolved) {
    return (
      "Heads up — this build finished, but a couple of things did not come together: the " +
      "database/admin panel setup did not complete, and a final check found issues that " +
      "were never fully resolved. Take a look, and retry or refine the request so it can " +
      "finish setting both up."
    );
  }
  if (adminDbFailed) {
    return (
      "Heads up — this app finished generating, but its database and admin-panel setup " +
      "did not complete correctly this time, so the parts you manage through the panel " +
      "may not work yet. Retry or refine the request so it can finish setting that up."
    );
  }
  return (
    "Heads up — this build finished, but a final check found issues that were never " +
    "fully resolved, so it may not work the way you asked. Take a look, and retry or " +
    "refine the request to have another go at it."
  );
}

export interface PostGenerationSummaryDeps {
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** Sent as `HTTP-Referer` to identify this app on OpenRouter dashboards. */
  appUrl: string;
  log: UsageLogger;
  /**
   * Report this call's tokens and cost to the `llm_call_events` ledger.
   *
   * Absent ⇒ unreported. This is a real paid call, and every OTHER pre-engine
   * call was recently taught to report itself precisely because a generation's
   * displayed cost was silently excluding all of them — a new one that does not
   * would reopen the same gap.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

/**
 * Turn the user's original prompt into a short, warm "here's what I built"
 * message. Always resolves — never rejects — so a caller never needs its own
 * try/catch to stay safe; on any failure this returns
 * {@link FALLBACK_SUMMARY_TEXT} (or, on a degraded delivery,
 * {@link DEGRADED_FALLBACK_SUMMARY_TEXT}) instead.
 *
 * `delivery`, when passed, grounds the LLM call itself in what the pipeline
 * actually reports — see `DeliveryGroundingFacts`'s doc comment for the full
 * story. This is the "give it the delivery facts in the prompt" half of the
 * fix; `buildPostGenerationMessage`'s hard gate is the other half, and does
 * NOT trust this function alone to have been honest.
 */
export async function generateBuildSummaryText(
  userPrompt: string,
  deps: PostGenerationSummaryDeps,
  delivery?: DeliveryGroundingFacts,
): Promise<string> {
  const degraded = isDeliveryDegraded(delivery);
  const systemPrompt = degraded ? DEGRADED_SUMMARY_SYSTEM_PROMPT : SUMMARY_SYSTEM_PROMPT;
  const fallback = degraded ? DEGRADED_FALLBACK_SUMMARY_TEXT : FALLBACK_SUMMARY_TEXT;
  try {
    const result = await chatCompletions({
      systemPrompt,
      userPrompt: userPrompt.slice(0, PROMPT_MAX_CHARS),
      apiKey: deps.apiKey,
      model: deps.model,
      maxTokens: SUMMARY_MAX_TOKENS,
      temperature: SUMMARY_TEMPERATURE,
      timeoutMs: deps.timeoutMs,
      appUrl: deps.appUrl,
      caller: 'post_generation_summary',
      log: deps.log,
      onUsage: deps.onUsage,
      // This message is read by a non-technical user; the model's scratchpad is
      // never part of it. Honoured on the OpenRouter route only — the strip
      // below is what makes the guarantee hold on either route.
      disableReasoning: true,
    });
    // `finishReason` was previously discarded. It is the ONLY signal that the
    // completion was cut off rather than finished, and it is what lets the
    // visible message end on a sentence instead of mid-word.
    const text = sanitizeUserFacingModelText(result.text, result.finishReason);
    if (text.length === 0) {
      deps.log.warn?.(
        { finishReason: result.finishReason, degraded },
        'post_generation_summary_empty_after_reasoning_strip',
      );
      return fallback;
    }
    return text;
  } catch (err) {
    if (err instanceof OpenRouterError) {
      deps.log.warn?.({ err, code: err.code, degraded }, 'post_generation_summary_openrouter_failed');
    } else {
      deps.log.warn?.({ err, degraded }, 'post_generation_summary_unexpected_error');
    }
    return fallback;
  }
}

/** The subset of AppCredentials this module needs — deliberately no sessionSecret field. */
export interface PostGenerationAppCredentials {
  email: string;
  password: string;
}

/**
 * Assemble the final persisted message: the warm summary, plus — only when
 * `appCredentials` is present — the sign-in block. Callers decide whether
 * credentials are present (i.e. whether the app actually has a sign-in);
 * this function just renders what it's given.
 *
 * `delivery` is the HARD GATE (see `renderDegradedDeliveryDisclaimer`'s doc
 * comment): when `isDeliveryDegraded(delivery)` is true, a fixed, non-LLM
 * sentence stating the actual gap is prepended to `summaryText` UNCONDITIONALLY
 * — whatever the LLM wrote, however it was instructed. Credentials (when
 * present) still render below it — a run that ended degraded can still have
 * legitimately provisioned sign-in credentials earlier in the same run, and
 * showing them is a separate concern from whether the DB/build finished clean.
 */
export function buildPostGenerationMessage(
  summaryText: string,
  appCredentials?: PostGenerationAppCredentials,
  delivery?: DeliveryGroundingFacts,
): string {
  const summary = summaryText.trim();
  const body =
    delivery && isDeliveryDegraded(delivery)
      ? `${renderDegradedDeliveryDisclaimer(delivery)}\n\n${summary}`
      : summary;
  if (!appCredentials) return body;
  const credentialsBlock = renderCredentialsChatMessage({
    email: appCredentials.email,
    password: appCredentials.password,
    // renderCredentialsChatMessage never reads sessionSecret — this only
    // satisfies AppCredentials' shape. This module never has a real secret to
    // put here (see the file header), and never will: the route it's called
    // from only forwards `{ email, password }`.
    sessionSecret: '',
  });
  return `${body}\n\n${credentialsBlock}`;
}
