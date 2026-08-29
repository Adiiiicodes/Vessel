/**
 * The plan, as the first thing in the run.
 *
 * WHY A CARD AND NOT A TIMELINE ROW. `plan_ready` arrives before the build
 * turn's tool calls do, and what it carries is the only part of a turn a person
 * can still act on: this is the moment to say "no, not that file" — after it,
 * the agent is editing. A row in the same list as `read app/page.tsx` scrolls
 * away under the work it was describing, which is precisely backwards. So the
 * plan sits above the timeline, and the rows accumulate underneath it.
 *
 * IT IS COLLAPSIBLE AND OPEN BY DEFAULT, which is the opposite of the thinking
 * strip and for the opposite reason: reasoning is the highest-volume thing on
 * the stream and the least worth re-reading, and a plan is a short list that is
 * the point of the turn. The body is height-capped and scrolls, so a plan with
 * twenty steps cannot push the conversation off a 260-pixel panel.
 *
 * IT PERSISTS. The card is rendered from `RunView.plan`, and the run is kept in
 * the store under the assistant message it produced — so the plan is still
 * there when the turn is over and the transcript has moved on. What it does not
 * survive is a reload, and neither does any other part of a finished run's
 * timeline: `GET /threads/:id` returns messages, not runs. That is the same gap
 * T102 recorded, not a new one.
 */

'use client';

import { useState } from 'react';

import { ChevronDown, ChevronRight, FileText, ListChecks } from 'lucide-react';

import type { RunPlan } from '@/stores/agent';

export function PlanCard({ plan }: { plan: RunPlan | null }) {
  const [open, setOpen] = useState(true);
  if (!plan) return null;

  const count = plan.steps.length;

  return (
    <div
      data-testid="agent-plan"
      data-open={open}
      data-steps={count}
      data-files={plan.files.length}
      className="rounded-lg border border-vessel-accent/25 bg-vessel-accent/[0.06]"
    >
      <button
        type="button"
        data-testid="agent-plan-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] text-vessel-text"
      >
        {open ? (
          <ChevronDown className="size-3 shrink-0 text-vessel-muted" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3 shrink-0 text-vessel-muted" aria-hidden="true" />
        )}
        <ListChecks className="size-3 shrink-0 text-vessel-accent" aria-hidden="true" />
        <span className="shrink-0 font-medium">Plan</span>
        {count > 0 && (
          <span className="shrink-0 tabular-nums text-vessel-muted">
            {count} step{count === 1 ? '' : 's'}
          </span>
        )}
        {!open && plan.summary && (
          <span className="min-w-0 flex-1 truncate text-vessel-muted/70">{plan.summary}</span>
        )}
      </button>

      {open && (
        <div
          data-testid="agent-plan-body"
          className="max-h-56 space-y-1.5 overflow-auto border-t border-vessel-accent/15 px-2 py-1.5"
        >
          {plan.summary && (
            <p
              data-testid="agent-plan-summary"
              className="whitespace-pre-wrap text-[11px] leading-relaxed text-vessel-text"
            >
              {plan.summary}
            </p>
          )}

          {plan.steps.length > 0 && (
            // An ordered list rather than a bulleted one: the steps are a
            // sequence, and the number is what a person points at when they
            // want to say which one is wrong.
            <ol className="space-y-0.5 pl-4 text-[11px] leading-relaxed text-vessel-muted">
              {plan.steps.map((step, index) => (
                <li
                  key={`${index}-${step}`}
                  data-testid="agent-plan-step"
                  className="list-decimal"
                >
                  {step}
                </li>
              ))}
            </ol>
          )}

          {plan.files.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {plan.files.map((path) => (
                <span
                  key={path}
                  data-testid="agent-plan-file"
                  data-path={path}
                  title={path}
                  className="flex max-w-full items-center gap-1 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-vessel-muted"
                >
                  <FileText className="size-2.5 shrink-0" aria-hidden="true" />
                  <span className="truncate font-mono">{path}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
