/**
 * How a finished turn ended, in one compact block under its work: a headline
 * (finished, finished with warnings, stopped, failed) with the file count and
 * the cost, the post-turn check line, and for a failure the API's own detail,
 * the one action it suggests and the incident id support will ask for.
 *
 * Rows on the panel, like the timeline: only the tone colours it.
 */

'use client';

import Link from 'next/link';

import { AlertTriangle, Check, CircleSlash, ShieldCheck, ShieldAlert } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { formatUsd } from '@/lib/agent-api';
import { cn } from '@/lib/utils';
import { turnOutcome, useAgentStore, type RunView } from '@/stores/agent';

const TONE = {
  ok: 'text-vessel-ok',
  warn: 'text-vessel-warn',
  error: 'text-vessel-danger',
  muted: 'text-vessel-muted',
} as const;

export function TurnOutcome({ run }: { run: RunView }) {
  const retry = useAgentStore((s) => s.retry);
  const outcome = turnOutcome(run);
  if (!outcome) return null;

  const files = run.changes.length || run.files.length;
  const cost = formatUsd(run.ledger?.costUsd) ?? formatUsd(run.cost?.costUsd ?? null);
  const meta = [
    files > 0 ? `${files} file${files === 1 ? '' : 's'} changed` : null,
    cost,
  ].filter(Boolean);
  const Icon = outcome.tone === 'ok' ? Check : outcome.tone === 'muted' ? CircleSlash : AlertTriangle;
  const checkOk = run.checkText?.startsWith('Checked the app — no problems') ?? false;

  return (
    <div
      data-testid="agent-outcome"
      data-tone={outcome.tone}
      className="space-y-1 text-xs leading-relaxed"
    >
      <div className="flex items-center gap-1.5">
        <Icon className={cn('size-3.5 shrink-0', TONE[outcome.tone])} aria-hidden="true" />
        <span className={cn('min-w-0 font-semibold', TONE[outcome.tone])}>{outcome.title}</span>
        {meta.length > 0 && (
          <span className="shrink-0 tabular-nums text-vessel-muted">· {meta.join(' · ')}</span>
        )}
      </div>

      {run.checkText && (
        <div data-testid="agent-outcome-check" className="flex items-center gap-1.5 text-vessel-muted">
          {checkOk ? (
            <ShieldCheck className="size-3.5 shrink-0 text-vessel-ok" aria-hidden="true" />
          ) : (
            <ShieldAlert className="size-3.5 shrink-0 text-vessel-warn" aria-hidden="true" />
          )}
          <span className="min-w-0">{run.checkText}</span>
        </div>
      )}

      {outcome.detail && <p className="text-vessel-muted">{outcome.detail}</p>}

      {(outcome.action === 'retry' || outcome.action === 'topup' || outcome.incidentId) && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {outcome.action === 'retry' && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="agent-outcome-retry"
              onClick={() => void retry(run.runId)}
            >
              Try again
            </Button>
          )}
          {outcome.action === 'topup' && (
            <Button asChild variant="secondary" size="sm">
              <Link href="/usage" data-testid="agent-outcome-topup">
                See usage and credits
              </Link>
            </Button>
          )}
          {outcome.incidentId && (
            <span data-testid="agent-outcome-incident" className="select-all font-mono text-vessel-muted">
              Incident {outcome.incidentId}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
