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

import { api, isApiError } from '@/lib/api-client';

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
    <div className="min-h-dvh bg-vessel-bg px-6 py-8 text-vessel-text">
      <div className="mx-auto max-w-4xl">
        <h1 className="font-dm-sans text-xl font-medium">Usage</h1>
        <p className="mt-1 font-dm-sans text-sm text-vessel-muted">
          What the platform paid providers, and what you were charged. Two different
          units — they are never added together.
        </p>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          {PERIODS.map((p) => (
            <button
              key={p.value}
              type="button"
              onClick={() => {
                setPeriod(p.value);
                setLoading(true);
              }}
              className={`rounded-lg border px-3 py-1.5 font-dm-sans text-sm transition-colors ${
                period === p.value
                  ? 'border-vessel-line bg-vessel-elevated text-vessel-text'
                  : 'border-transparent text-vessel-muted hover:text-vessel-text'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        {error && (
          <p className="mt-6 rounded-lg border border-vessel-line bg-vessel-raised p-4 font-dm-mono text-sm text-red-400">
            {error}
          </p>
        )}

        {loading && !data && (
          <p className="mt-6 font-dm-sans text-sm text-vessel-muted">Loading…</p>
        )}

        {data && (
          <>
            <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-vessel-line bg-vessel-raised p-4">
                <p className="font-dm-mono text-2xl">${data.totals.providerCostUsd}</p>
                <p className="mt-1 font-dm-sans text-xs text-vessel-muted">
                  Provider cost · {data.totals.llmCalls.toLocaleString()} metered LLM calls
                </p>
              </div>
              <div className="rounded-xl border border-vessel-line bg-vessel-raised p-4">
                <p className="font-dm-mono text-2xl">
                  {data.totals.creditsCharged.toLocaleString()}
                </p>
                <p className="mt-1 font-dm-sans text-xs text-vessel-muted">
                  Credits charged · {data.totals.chargeEvents.toLocaleString()} charges
                </p>
              </div>
            </div>

            <div className="mt-6 flex flex-wrap items-center gap-2">
              {GROUPINGS.map((g) => (
                <button
                  key={g.value}
                  type="button"
                  onClick={() => setGrouping(g.value)}
                  className={`rounded-lg border px-3 py-1.5 font-dm-sans text-sm transition-colors ${
                    grouping === g.value
                      ? 'border-vessel-line bg-vessel-elevated text-vessel-text'
                      : 'border-transparent text-vessel-muted hover:text-vessel-text'
                  }`}
                >
                  {g.label}
                </button>
              ))}
            </div>

            <div className="mt-3 overflow-x-auto rounded-xl border border-vessel-line bg-vessel-raised">
              <table className="w-full font-dm-mono text-sm">
                <thead>
                  <tr className="border-b border-vessel-line text-left font-dm-sans text-xs text-vessel-muted">
                    <th className="px-4 py-2 font-medium">{keyLabel}</th>
                    <th className="px-4 py-2 text-right font-medium">Provider cost (USD)</th>
                    <th className="px-4 py-2 text-right font-medium">Calls</th>
                    <th className="px-4 py-2 text-right font-medium">Credits charged</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr>
                      <td
                        colSpan={4}
                        className="px-4 py-6 text-center font-dm-sans text-sm text-vessel-muted"
                      >
                        No usage recorded in this period.
                      </td>
                    </tr>
                  )}
                  {rows.map((row) => (
                    <tr key={row.key} className="border-b border-vessel-line/50 last:border-0">
                      <td className="px-4 py-2" title={row.key}>
                        {grouping === 'byDay' ? row.key : shortId(row.key)}
                      </td>
                      {/* The string the API sent, unparsed. */}
                      <td className="px-4 py-2 text-right">${row.providerCostUsd}</td>
                      <td className="px-4 py-2 text-right text-vessel-muted">{row.llmCalls}</td>
                      <td className="px-4 py-2 text-right">{row.creditsCharged}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="mt-3 font-dm-sans text-xs text-vessel-muted">
              A row with cost and no credits is a run that failed or was cancelled — the
              provider was still paid. A row with credits and no cost is workspace compute
              time, which has no LLM call in it.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
