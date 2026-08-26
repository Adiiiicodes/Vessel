// cost-reconciliation.ts — ask the provider what it actually charged.
//
// THE GAP THIS CLOSES. A ledger row's `cost_usd` has three possible origins and
// only one of them is the provider's own number:
//
//   'provider'   — `usage.cost` came back on the chat-completions response.
//                  Authoritative; nothing to reconcile.
//   'table'      — our arithmetic (spend-watchdog.priceTokens). Correct only
//                  while the rate table AND the model attribution are correct,
//                  which is the pair of assumptions that produced an 8x gap
//                  between the ledger and the OpenRouter invoice.
//   'unknown'    — nobody told us, and the row stores 0.
//
// OpenRouter exposes `GET /api/v1/generation?id=gen-...`, which returns the
// BILLED figure for one call. Since migration 059 every side-call row carries
// that id, so for those rows the invoice number is one request away.
//
// WHY THIS IS NOT A CRON. A generation is the natural unit: its rows are written
// together, read together, and become interesting to a user exactly once — when
// they look at what the run cost. A sweep that trawls the whole table on a timer
// would re-ask about rows nobody will look at, needs its own watermark state,
// and fails in a place with no request context to attribute the failure to.
// Firing once at generation_terminal keeps the work proportional to the work
// that created it.
//
// POSTURE. Fire-and-forget, rate-limited, fail-silent, bounded. This runs after
// a generation the user already has; it must never delay it, fail it, or emit an
// error a human is expected to act on. Every failure mode degrades to "the row
// keeps the cost it already had", which is the pre-existing behaviour.
//
// > [!note] ENGINE ROWS ARE NOT COVERED. They have no `provider_gen_id` to look
// > up — opencode's `step-finish` part carries no provider request id (see
// > migration 059). Those rows stay `cost_source = 'table'` until either
// > opencode forwards providerMetadata or the egress proxy captures the response
// > headers. This function will simply find nothing to do for them, which is the
// > honest outcome rather than a silent no-op that looks like coverage.

import type { LlmUsageRepository } from './llm-usage.repository.js';
import { isDeepinfraRoute } from '../controller/llm-routing.js';

/** Minimal logger shape — satisfied by pino and by fastify's request logger. */
interface ReconcileLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** The slice of the repository this needs. Keeps the unit test free of `pg`. */
export type ReconcileRepo = Pick<
  LlmUsageRepository,
  'getRowsPendingCostReconciliation' | 'updateReconciledCost'
>;

export interface ReconcileOptions {
  generationId: string;
  apiKey: string;
  repo: ReconcileRepo;
  log: ReconcileLogger;
  /** Injected in tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch | undefined;
  /**
   * Hard ceiling on requests made for one generation. A run with hundreds of
   * side calls is not worth hundreds of lookups on a best-effort path; the rows
   * are ordered by call_index so the cap always takes a deterministic prefix.
   */
  maxRows?: number | undefined;
  /**
   * Minimum gap between requests, so a burst of lookups cannot contribute to a
   * 429 on the same key the product is using to serve users.
   */
  minIntervalMs?: number | undefined;
  /** Per-request timeout. */
  timeoutMs?: number | undefined;
  /** Overridable for a non-OpenRouter compatible base. */
  baseUrl?: string | undefined;
  /**
   * Force the route decision instead of reading `DEEPINFRA_ENABLED`. Tests only
   * — production always wants the live route.
   */
  route?: 'openrouter' | 'deepinfra' | undefined;
}

export interface ReconcileSummary {
  /** Rows that had a provider id and an unreconciled cost. */
  candidates: number;
  /** Rows whose cost_usd was replaced with the provider's billed figure. */
  updated: number;
  /** Lookups that failed (network, non-200, unparseable). Never thrown. */
  failed: number;
}

const DEFAULT_MAX_ROWS = 50;
const DEFAULT_MIN_INTERVAL_MS = 120;
const DEFAULT_TIMEOUT_MS = 8_000;

/** OpenRouter's generation-detail response. Every field is optional on purpose:
 *  this is a best-effort read and a shape change must degrade, not throw. */
interface GenerationDetail {
  data?: {
    id?: string;
    /** The BILLED amount in USD — the number on the invoice. */
    total_cost?: number;
    /** Older/alternate spelling seen on some responses. */
    usage?: number;
    model?: string;
    provider_name?: string;
  };
}

function finiteNonNegative(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/**
 * Replace table-derived costs with the provider's billed figure for one
 * generation. Resolves with a summary; NEVER rejects.
 */
export async function reconcileProviderCosts(
  opts: ReconcileOptions,
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { candidates: 0, updated: 0, failed: 0 };
  if (!opts.apiKey) return summary;

  // NOTHING TO RECONCILE ON THE DEEPINFRA ROUTE, and asking anyway would be
  // wrong twice over.
  //
  // DeepInfra returns `usage.estimated_cost` on every chat-completions response,
  // so those rows are already written with `cost_source='provider'` — the
  // provider's own number, which is what this sweep exists to go and fetch.
  // There is nothing to improve.
  //
  // And `GET /generation?id=` is an OPENROUTER endpoint. DeepInfra has no
  // equivalent, so with the route flipped this loop would spend up to 50
  // requests per generation POSTing an OpenRouter-shaped path at a base URL that
  // does not implement it, authenticated with a DeepInfra key. Every one 404s,
  // every one increments `failed`, and the resulting `cost_reconcile_complete`
  // line reads as a systemic failure when the truth is that the work was already
  // done. Returning here keeps that log line honest.
  const route = opts.route ?? (isDeepinfraRoute() ? 'deepinfra' : 'openrouter');
  if (route === 'deepinfra') {
    opts.log.info(
      { generationId: opts.generationId, route },
      'cost_reconcile_skipped_provider_authoritative',
    );
    return summary;
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const maxRows = opts.maxRows ?? DEFAULT_MAX_ROWS;
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrl = (opts.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');

  let rows: Array<{ callIndex: number; providerGenId: string }>;
  try {
    rows = await opts.repo.getRowsPendingCostReconciliation(opts.generationId, maxRows);
  } catch (err) {
    opts.log.warn({ err, generationId: opts.generationId }, 'cost_reconcile_query_failed');
    return summary;
  }
  summary.candidates = rows.length;
  if (rows.length === 0) return summary;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    // Rate limit BETWEEN requests, not before the first — a single-row
    // generation should not pay a delay for a burst that never happens.
    if (i > 0 && minIntervalMs > 0) await sleep(minIntervalMs);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(
        `${baseUrl}/generation?id=${encodeURIComponent(row.providerGenId)}`,
        {
          headers: { Authorization: `Bearer ${opts.apiKey}` },
          signal: controller.signal,
        },
      );
      if (!res.ok) {
        summary.failed += 1;
        continue;
      }
      const body = (await res.json()) as GenerationDetail;
      const billed =
        finiteNonNegative(body.data?.total_cost) ?? finiteNonNegative(body.data?.usage);
      if (billed === null) {
        summary.failed += 1;
        continue;
      }
      // Six decimals, as a STRING: the column is NUMERIC(14,6) and `pg` sends
      // JS numbers through a float path — these values live in the sixth place.
      const written = await opts.repo.updateReconciledCost(
        opts.generationId,
        row.callIndex,
        billed.toFixed(6),
      );
      if (written > 0) summary.updated += 1;
    } catch {
      // Network error, abort, malformed JSON — all the same outcome: the row
      // keeps the cost it already had.
      summary.failed += 1;
    } finally {
      clearTimeout(timer);
    }
  }

  opts.log.info(
    {
      generationId: opts.generationId,
      candidates: summary.candidates,
      updated: summary.updated,
      failed: summary.failed,
    },
    'cost_reconcile_complete',
  );
  return summary;
}

/**
 * Fire-and-forget wrapper for the terminal hook. Returns immediately; the sweep
 * runs on its own and swallows everything, because a generation that has already
 * finished must not be able to fail on a reporting refinement.
 */
export function reconcileProviderCostsInBackground(opts: ReconcileOptions): void {
  void reconcileProviderCosts(opts).catch((err: unknown) => {
    try {
      opts.log.warn({ err, generationId: opts.generationId }, 'cost_reconcile_failed');
    } catch {
      /* a logger that throws is still not worth a crash here */
    }
  });
}
