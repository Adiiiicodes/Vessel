/**
 * What the turn cost — and WHICH NUMBER THAT IS.
 *
 * There are two of them and they are not interchangeable:
 *
 *   THE ESTIMATE is `cost_update`, narrated by the engine while the turn runs.
 *   It is what makes the figure tick, and it is the only thing available before
 *   the run row is written. The card shows it with a `≈` and says `estimate`.
 *
 *   THE LEDGER is `runs.cost_usd` from `GET /runs/:id` — `sum(cost_usd)` over
 *   that run's `llm_call_events` (T096), the same number the spend cap is
 *   enforced against and the same one a bill is made of. The card re-fetches it
 *   on `done` and then shows THAT, exactly, as the decimal string it arrived
 *   as.
 *
 * THE DISTANCE BETWEEN THE TWO IS NOT SMALL. The stream carries dozens of
 * per-step `cost_update` frames and exactly one run total, and which arrives
 * last is a matter of ordering luck — `apps/api/src/services/sandbox/run-cost.ts`
 * says so, and the repository's own fixture has a step at `$0.0079` beside the
 * run total of `$1.0422` it belongs to. A card that renders "the last cost
 * frame" is a card that reports a hundred-and-thirtieth of the bill. The
 * reducer's `cost_update` arm prefers the frame that CLAIMS to be the total,
 * which fixes the estimate; this card does not rely on that being right.
 *
 * NOTHING HERE PARSES MONEY. `formatUsd` is string arithmetic on the decimal
 * the API sent, because the parse is the step where the value stops being the
 * ledger's and becomes the nearest double to it.
 */

'use client';

import { Coins } from 'lucide-react';

import { formatUsd } from '@/lib/agent-api';
import { cn } from '@/lib/utils';
import type { RunView } from '@/stores/agent';

/** Exact up to five figures, then compact — a cache read is in the millions and
 *  `2,179,928` is nine characters of a 260-pixel panel. */
function count(value: number): string {
  if (value < 100_000) return value.toLocaleString();
  if (value < 1_000_000) return `${Math.round(value / 1_000).toLocaleString()}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function CostCard({ run, live }: { run: RunView; live: boolean }) {
  // The ledger wins whenever it has answered with a figure. `costUsd: null` is
  // an answer that carries no number — a run row that exists and has not been
  // summed yet — and falling back to the estimate there is honest as long as
  // the card says which one it is showing.
  const ledgerUsd = formatUsd(run.ledger?.costUsd);
  const source = ledgerUsd === null ? 'estimate' : 'ledger';
  const amount = ledgerUsd ?? formatUsd(run.cost?.costUsd ?? null);
  const tokens = run.ledger?.tokens ?? run.cost?.tokens ?? null;

  if (amount === null && tokens === null) return null;

  const billable = tokens ? tokens.input + tokens.output + tokens.reasoning : 0;
  const cached = tokens ? tokens.cacheRead + tokens.cacheWrite : 0;

  return (
    <div
      data-testid="agent-cost"
      data-source={source}
      // The raw decimal, for a test and for anyone reading the DOM: the
      // rendered figure is rounded to four places and the ledger's is not.
      data-usd={run.ledger?.costUsd ?? (run.cost ? String(run.cost.costUsd) : '')}
      data-ledger-state={run.ledgerState}
      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1 text-[10px] text-vessel-muted"
    >
      <Coins className="size-3 shrink-0 text-vessel-muted/60" aria-hidden="true" />

      {amount !== null && (
        <span
          data-testid="agent-cost-amount"
          title={
            source === 'ledger'
              ? `${run.ledger?.costUsd ?? ''} — the run's ledger total`
              : 'estimated from the run stream'
          }
          className={cn(
            'shrink-0 font-medium tabular-nums',
            source === 'ledger' ? 'text-vessel-text' : 'text-vessel-muted',
          )}
        >
          {source === 'estimate' ? '≈ ' : ''}
          {amount}
        </span>
      )}

      {tokens && (
        <span data-testid="agent-cost-tokens" className="min-w-0 tabular-nums">
          {count(tokens.input)} in · {count(tokens.output)} out
          {tokens.reasoning > 0 && ` · ${count(tokens.reasoning)} reasoning`}
          {cached > 0 && ` · ${count(cached)} cached`}
        </span>
      )}

      {/* Which number this is, in words, whenever it is not the bill. A turn
          still running has no ledger figure to have; a finished one that shows
          an estimate is a receipt that has not arrived, and saying so is the
          difference between a stale number and a wrong one. */}
      {source === 'estimate' && !live && (
        <span data-testid="agent-cost-note" className="shrink-0 text-vessel-muted/60">
          {run.ledgerState === 'loading'
            ? 'reading the ledger…'
            : 'estimate — the ledger has not answered'}
        </span>
      )}
      {source === 'ledger' && (
        <span className="shrink-0 text-vessel-muted/60">ledger</span>
      )}
      {billable > 0 && <span className="sr-only">{billable} billable tokens</span>}
    </div>
  );
}
