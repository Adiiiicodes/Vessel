'use client';

/**
 * /usage — what we paid, and what you were charged. Two columns, never one.
 *
 * This page exists because those two numbers had nowhere to be seen together.
 * `/usage/view` (the API's own HTML shell) shows a per-generation ledger and
 * needs an id pasted into it; the workspace panel shows provider cost. Nothing
 * put the dollars the platform spent next to the credits the user was billed,
 * and without that pairing neither number means anything: a cheap run that
 * charged a lot and an expensive run that charged nothing look identical from
 * either side alone.
 *
 * THE TWO COLUMNS ARE NEVER ADDED. Provider cost is USD, kept as the decimal
 * STRING the API sends — a numeric(14,6) turned into a JS float loses its last
 * digits, and this is a money column. Credits are an integer count of a
 * platform unit. There is no exchange rate on this page and there should not
 * be one; the relationship between them is the pricing formula, which is the
 * API's business and not a number to render here.
 *
 * A ZERO IN ONE COLUMN IS INFORMATION. A run with cost and no credits was
 * cancelled or failed — that is the platform's loss on it. A workspace row with
 * credits and no cost is compute time, which has no LLM call anywhere near it.
 * Both are rendered as a real zero rather than a dash, because "we charged you
 * nothing" and "we have no record" are different claims.
 */

import { useEffect, useState } from 'react';

import Link from 'next/link';
import { motion } from 'motion/react';

import { api, isApiError } from '@/lib/api-client';
import { PillHighlight } from '@/components/ui/pill-tabs';
import { Skeleton } from '@/components/ui/skeleton';

type UsagePeriod = 'day' | 'week' | 'month' | 'quarter' | 'all';

interface UsageRow {
  key: string;
  workspaceId: string | null;
  providerCostUsd: string;
  llmCalls: number;
  creditsCharged: number;
  chargeEvents: number;
}

interface UsageSummary {
  period: UsagePeriod;
  since: string | null;
  until: string;
  totals: {
    providerCostUsd: string;
    llmCalls: number;
    creditsCharged: number;
    chargeEvents: number;
  };
  byRun: UsageRow[];
  byWorkspace: UsageRow[];
  byDay: UsageRow[];
}

const PERIODS: { value: UsagePeriod; label: string }[] = [
  { value: 'day', label: '24 hours' },
  { value: 'week', label: '7 days' },
  { value: 'month', label: '30 days' },
  { value: 'quarter', label: '90 days' },
  { value: 'all', label: 'All time' },
];

type Grouping = 'byRun' | 'byWorkspace' | 'byDay';

const GROUPINGS: { value: Grouping; label: string; keyLabel: string }[] = [
  { value: 'byDay', label: 'By day', keyLabel: 'Day' },
  { value: 'byWorkspace', label: 'By workspace', keyLabel: 'Workspace' },
  { value: 'byRun', label: 'By run', keyLabel: 'Run' },
];

/** Ids are uuids and a table of them is unreadable. Never for a money column. */
const shortId = (id: string): string => (id.length > 12 ? `${id.slice(0, 8)}…` : id);

/** A count and its noun, agreeing: "1 charge", "12 charges". */
const counted = (n: number, noun: string): string =>
  `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;

/** A cell of the table, and what a column of figures adds to one. */
const CELL = 'px-4 py-3';
const FIGURE = 'text-right font-mono tabular-nums';

/** One option in a row of filters. The selected one carries the highlight. */
const pill = (selected: boolean): string =>
  `relative flex h-9 items-center rounded-full px-4 text-sm font-medium transition-colors ${
    selected ? 'text-vessel-text' : 'text-vessel-muted hover:text-vessel-text'
  }`;

export default function UsagePage() {
  const [period, setPeriod] = useState<UsagePeriod>('month');
  const [grouping, setGrouping] = useState<Grouping>('byDay');
  const [data, setData] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // The fetch lives in the effect body behind a `cancelled` flag rather than in
  // a `useCallback` the effect calls: setState synchronously inside an effect
  // is a cascading render, and a period switched twice quickly would otherwise
  // let the slower response overwrite the faster one.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const summary = await api.get<UsageSummary>(`/usage/summary?period=${period}`);
        if (cancelled) return;
        setData(summary);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        // `ApiError.error` is the message; there is no `.message` on it.
        setError(isApiError(err) ? err.error : 'Could not load usage.');
        setData(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [period]);

  const rows = data ? data[grouping] : [];
  const keyLabel = GROUPINGS.find((g) => g.value === grouping)!.keyLabel;

  return (
    // The page is its own scroller (the body does not scroll), and `motion` is
    // told so: a filter pill glides between options, and choosing one can
    // shorten the table under it and move the scroll position mid-glide.
    <motion.div layoutScroll className="h-dvh overflow-y-auto bg-vessel-bg text-vessel-text">
      <div className="mx-auto max-w-5xl px-6 py-10">
        <Link
          href="/dashboard"
          className="text-sm text-vessel-muted transition-colors hover:text-vessel-text"
        >
          Back to your workspaces
        </Link>
        <h1 className="display mt-4 text-5xl">Usage</h1>
        <p className="mt-4 max-w-2xl text-vessel-muted">
          What the platform paid providers, and what you were charged. They are two
          different units, and they are never added together.
        </p>

        <div className="mt-8 flex flex-wrap gap-1">
          {PERIODS.map((p) => (
            <button
              key={p.value}
              type="button"
              aria-pressed={period === p.value}
              onClick={() => {
                setPeriod(p.value);
                setLoading(true);
              }}
              className={pill(period === p.value)}
            >
              {period === p.value && <PillHighlight group="usage-period" />}
              <span className="relative z-10">{p.label}</span>
            </button>
          ))}
        </div>

        {error && (
          <p
            role="alert"
            className="mt-8 rounded-xl bg-vessel-danger/10 px-4 py-3 text-sm text-vessel-danger"
          >
            {error}
          </p>
        )}

        {loading && !data && <UsageSkeleton />}

        {data && (
          <div className="animate-fade-in">
            <div className="mt-10 grid gap-y-8 sm:grid-cols-2 sm:divide-x sm:divide-vessel-line">
              <div className="sm:pr-10">
                {/* The string the API sent, unparsed. */}
                <p className="display text-5xl tabular-nums">${data.totals.providerCostUsd}</p>
                <p className="mt-3 text-sm text-vessel-muted">
                  Provider cost, from {counted(data.totals.llmCalls, 'metered LLM call')}
                </p>
              </div>
              <div className="sm:pl-10">
                <p className="display text-5xl tabular-nums">
                  {data.totals.creditsCharged.toLocaleString()}
                </p>
                <p className="mt-3 text-sm text-vessel-muted">
                  Credits charged, in {counted(data.totals.chargeEvents, 'charge')}
                </p>
              </div>
            </div>

            <div className="mt-12 flex flex-wrap gap-1">
              {GROUPINGS.map((g) => (
                <button
                  key={g.value}
                  type="button"
                  aria-pressed={grouping === g.value}
                  onClick={() => setGrouping(g.value)}
                  className={pill(grouping === g.value)}
                >
                  {grouping === g.value && <PillHighlight group="usage-grouping" />}
                  <span className="relative z-10">{g.label}</span>
                </button>
              ))}
            </div>

            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-vessel-line text-left text-xs text-vessel-muted">
                    <th className={`${CELL} pl-0 font-medium`}>{keyLabel}</th>
                    <th className={`${CELL} text-right font-medium`}>Provider cost (USD)</th>
                    <th className={`${CELL} text-right font-medium`}>Calls</th>
                    <th className={`${CELL} pr-0 text-right font-medium`}>Credits charged</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-vessel-line border-b border-vessel-line">
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={4} className="py-8 text-vessel-muted">
                        {data.period === 'all'
                          ? 'No usage recorded yet.'
                          : 'No usage recorded in this period. Choose a longer one to look further back.'}
                      </td>
                    </tr>
                  )}
                  {rows.map((row) => (
                    <tr key={row.key}>
                      <td className={`${CELL} pl-0 font-mono`} title={row.key}>
                        {grouping === 'byDay' ? row.key : shortId(row.key)}
                      </td>
                      {/* The string the API sent, unparsed. */}
                      <td className={`${CELL} ${FIGURE}`}>${row.providerCostUsd}</td>
                      <td className={`${CELL} ${FIGURE} text-vessel-muted`}>{row.llmCalls}</td>
                      <td className={`${CELL} ${FIGURE} pr-0`}>{row.creditsCharged}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="mt-4 max-w-2xl text-xs text-vessel-muted">
              A row with cost and no credits is a run that failed or was cancelled, and
              the provider was still paid. A row with credits and no cost is workspace
              compute time, which has no LLM call in it.
            </p>
          </div>
        )}
      </div>
    </motion.div>
  );
}

/**
 * What stands in for the totals and the table while the first summary loads:
 * the same boxes at the same heights, so nothing moves when the figures arrive.
 */
function UsageSkeleton() {
  return (
    <div aria-hidden="true">
      <div className="mt-10 grid gap-y-8 sm:grid-cols-2 sm:divide-x sm:divide-vessel-line">
        <div className="sm:pr-10">
          <Skeleton className="h-12 w-48" />
          <Skeleton className="mt-3 h-5 w-64" />
        </div>
        <div className="sm:pl-10">
          <Skeleton className="h-12 w-28" />
          <Skeleton className="mt-3 h-5 w-48" />
        </div>
      </div>

      <div className="mt-12 flex gap-1">
        {['w-20', 'w-32', 'w-20'].map((width, i) => (
          <Skeleton key={i} className={`h-9 rounded-full ${width}`} />
        ))}
      </div>

      <div className="mt-3 divide-y divide-vessel-line border-b border-vessel-line">
        <div className="h-10" />
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex h-11 items-center justify-between">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-80 max-w-[60%]" />
          </div>
        ))}
      </div>
    </div>
  );
}
