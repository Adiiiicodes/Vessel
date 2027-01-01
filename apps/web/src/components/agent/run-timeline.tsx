/**
 * What a turn is DOING, as opposed to what it eventually said.
 *
 * Three surfaces, and the split between them is the whole design:
 *
 *   THE THINKING STRIP is collapsed by default and shows its last line while
 *   the turn is live. Reasoning is the highest-volume thing on the stream and
 *   the least useful to re-read; a strip that is open by default pushes the
 *   answer off the bottom of a 260-pixel panel, and one that shows nothing at
 *   all makes a thinking model look hung. So: one line, live, expandable.
 *
 *   THE TOOL TIMELINE is one row per `callId`, updated in place by
 *   `tool_result` — never a second row. That is the reason `callId` is in the
 *   contract at all: the engine's own two `tool_call` frames are correlated by
 *   tool name and arrival order, which breaks the moment two tools run at once,
 *   and a timeline that double-counts is a timeline that lies about how much
 *   work happened.
 *
 *   FILE WRITES ARE CHIPS, inline in the same timeline. A file the agent
 *   touched is the fact a user scans for after a build, and a path in a chip is
 *   findable in a way a path inside a log line is not.
 *
 * Rows are keyed by `callId` and by an arrival sequence, not by array index: a
 * `tool_result` replaces exactly one row object and leaves the rest pointing
 * where they were, so React reconciles one row rather than fifty.
 */

'use client';

import { useState } from 'react';

import { AlertTriangle, Check, ChevronDown, ChevronRight, FileText, Loader2 } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useAgentStore, workspacePath, type RunView, type TimelineEntry } from '@/stores/agent';

import { ChangesCard } from './changes-card';
import { CostCard } from './cost-card';
import { Markdown } from './markdown';
import { PermissionCard } from './permission-card';
import { PlanCard } from './plan-card';
import { QuestionCard } from './question-card';
import { TurnOutcome } from './turn-outcome';

function lastLine(text: string): string {
  const lines = text.trimEnd().split('\n');
  return lines[lines.length - 1] ?? '';
}

export function ThinkingStrip({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;

  return (
    <div data-testid="agent-thinking" data-open={open} className="rounded-xl bg-vessel-raised">
      <button
        type="button"
        data-testid="agent-thinking-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 rounded-xl p-3 text-left text-xs text-vessel-muted transition-colors hover:text-vessel-text"
      >
        {open ? (
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="shrink-0 font-semibold text-vessel-text">Thinking</span>
        {!open && (
          // The last line, live. Truncated rather than wrapped: the strip is a
          // sign of life, and one that changes height on every frame makes the
          // transcript under it jump.
          <span className="min-w-0 flex-1 truncate">{lastLine(text)}</span>
        )}
      </button>
      {open && (
        <p
          data-testid="agent-thinking-body"
          className="max-h-52 overflow-auto whitespace-pre-wrap px-3 pb-3 text-[0.8125rem] leading-relaxed text-vessel-dim"
        >
          {text}
        </p>
      )}
    </div>
  );
}

function ToolIcon({ status }: { status: string }) {
  if (status === 'completed') {
    return <Check className="size-3.5 shrink-0 text-vessel-ok" aria-hidden="true" />;
  }
  if (status === 'error') {
    return <AlertTriangle className="size-3.5 shrink-0 text-vessel-danger" aria-hidden="true" />;
  }
  return <Loader2 className="size-3.5 shrink-0 animate-spin text-vessel-dim" aria-hidden="true" />;
}

/** The one thing a tool's arguments are worth on a 260-pixel panel: a path. */
function toolSubject(input: Record<string, unknown> | null): string | null {
  if (!input) return null;
  for (const key of ['path', 'file', 'filePath', 'filename']) {
    const value = input[key];
    // The agent runs in the container and says `/app/app/layout.tsx`; the
    // explorer, the tabs and the chips all say `app/layout.tsx`. One spelling.
    if (typeof value === 'string' && value.trim()) return workspacePath(value);
  }
  for (const key of ['command', 'query', 'pattern']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/**
 * A permission ask, LOOKED UP rather than passed in.
 *
 * The timeline row holds an id; the ask itself lives in `run.asks` and goes on
 * changing after the row was made — a `permission_resolved` minutes later, from
 * whichever tab answered. Subscribing here means exactly this card re-renders
 * when that happens, instead of the row array being rebuilt and every row in the
 * timeline reconciling.
 */
function AskRow({ runId, permissionId }: { runId: string; permissionId: string }) {
  const ask = useAgentStore(
    (s) => s.runs[runId]?.asks.find((a) => a.permissionId === permissionId) ?? null,
  );
  if (!ask) return null;
  return <PermissionCard runId={runId} ask={ask} />;
}

function QuestionRow({ runId, questionSetId }: { runId: string; questionSetId: string }) {
  const ask = useAgentStore(
    (s) => s.runs[runId]?.questions.find((q) => q.questionSetId === questionSetId) ?? null,
  );
  if (!ask) return null;
  return <QuestionCard runId={runId} ask={ask} />;
}

function Row({ runId, entry }: { runId: string; entry: TimelineEntry }) {
  // THE ASK IS RENDERED WHERE IT ARRIVED. `permission_asked` carries the
  // `callId` it is blocking, and the row above it is that call — moving the
  // card to a tray at the bottom of the panel would make the user work out
  // which of eleven `bash` calls is the one being asked about.
  if (entry.kind === 'ask') {
    return <AskRow runId={runId} permissionId={entry.permissionId} />;
  }

  if (entry.kind === 'question') {
    return <QuestionRow runId={runId} questionSetId={entry.questionSetId} />;
  }

  if (entry.kind === 'file') {
    return (
      // `flex w-fit`, over the chip's own `inline-flex`: one chip to a line, as
      // wide as its path and no wider than the panel.
      <div
        data-testid="agent-file-chip"
        data-path={entry.path}
        className="chip flex w-fit max-w-full"
      >
        <FileText className="size-3 shrink-0" aria-hidden="true" />
        <span className="truncate font-mono" title={entry.path}>
          {entry.path}
        </span>
      </div>
    );
  }

  if (entry.kind === 'note') {
    return (
      <div
        data-testid="agent-note"
        data-tone={entry.tone}
        className={cn(
          'text-xs leading-relaxed',
          entry.tone === 'error' ? 'text-vessel-danger' : 'text-vessel-muted',
        )}
      >
        {entry.href ? (
          <a
            href={entry.href}
            target="_blank"
            rel="noreferrer noopener"
            className="text-vessel-accent underline underline-offset-2"
          >
            {entry.text}
          </a>
        ) : (
          entry.text
        )}
      </div>
    );
  }

  const subject = toolSubject(entry.input);
  return (
    <div
      data-testid="agent-tool-row"
      data-call-id={entry.key}
      data-status={entry.status}
      className="flex items-center gap-1.5 text-xs"
    >
      <ToolIcon status={entry.status} />
      <span className="shrink-0 font-medium text-vessel-text">{entry.name}</span>
      {subject && (
        <span className="min-w-0 flex-1 truncate font-mono text-vessel-muted" title={subject}>
          {subject}
        </span>
      )}
      {entry.durationMs !== null && (
        <span className="ml-auto shrink-0 tabular-nums text-vessel-muted">
          {entry.durationMs < 1000
            ? `${entry.durationMs} ms`
            : `${(entry.durationMs / 1000).toFixed(1)} s`}
        </span>
      )}
      {entry.error && (
        <span className="min-w-0 truncate text-vessel-danger" title={entry.error}>
          {entry.error}
        </span>
      )}
    </div>
  );
}

export function Timeline({ runId, entries }: { runId: string; entries: TimelineEntry[] }) {
  if (!entries.length) return null;
  return (
    // ROWS ON THE PANEL, NOT A BOX. The timeline is a list, and the two things
    // in it that are boxes — a permission ask and a question — are the ones a
    // person has to answer; a box around the whole list would put those inside
    // a second one and make every `read` look as important as they are.
    <div data-testid="agent-timeline" className="space-y-1.5">
      {entries.map((entry) => (
        <Row key={`${entry.kind}-${entry.key}-${entry.seq}`} runId={runId} entry={entry} />
      ))}
    </div>
  );
}

/**
 * A turn's working surface. `live` decides two things and nothing else: whether
 * the prose is shown here (while it streams) or by the assistant message that
 * replaced it (once the turn ended), and whether the footer animates.
 */
export function RunDetail({ run, live }: { run: RunView; live: boolean }) {
  // A turn that never ended here (a stream given up on) and did nothing has
  // nothing to show. A finished one always has its outcome row.
  const empty =
    !live &&
    !run.terminal &&
    !run.resumed &&
    !run.thinking &&
    run.timeline.length === 0 &&
    run.changes.length === 0 &&
    !run.plan &&
    !run.cost &&
    !run.ledger;
  if (empty) return null;

  return (
    <div
      data-testid="agent-run"
      data-run-id={run.runId}
      data-terminal={run.terminal}
      data-frames={run.frames}
      className="space-y-2"
    >
      {/* Only a resume from a cursor says anything: a replay from the start
          (the brief's run, opened after the server started it) just shows the
          whole turn, and a note about it reads like a glitch. */}
      {run.resumed && run.replayedFrom > 0 && (
        <p data-testid="agent-replayed" className="text-[0.6875rem] tabular-nums text-vessel-muted">
          Resumed from event {run.replayedFrom}
        </p>
      )}

      <ThinkingStrip text={run.thinking} />

      {/* ABOVE THE TIMELINE, ALWAYS. `plan_ready` arrives before the build
          turn's tool calls do, and the card is the last moment at which a
          person can still say "not that file". Under forty tool rows it would
          be a record of a decision rather than a chance to make one. */}
      <PlanCard plan={run.plan} />

      <Timeline runId={run.runId} entries={run.timeline} />

      {/* THE REVIEW, UNDER THE WORK AND ABOVE THE ANSWER. It is a summary of
          what the timeline just narrated, so it cannot sit above it; and it is
          the thing a person acts on, so it must not be below the prose that
          scrolls. */}
      <ChangesCard run={run} />

      {live && run.prose && <Markdown text={run.prose} />}

      {live && (
        <div className="flex items-center gap-1.5 text-xs text-vessel-muted">
          <Loader2 className="size-3.5 shrink-0 animate-spin text-vessel-dim" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate" data-testid="agent-phase">
            {run.phase ?? 'Working'}
          </span>
        </div>
      )}

      {/* HOW IT ENDED, once it has: the headline a reader looks for first. */}
      {!live && <TurnOutcome run={run} />}

      {/* THE COST IS ITS OWN CARD BECAUSE THERE ARE TWO NUMBERS. What used to
          be here was `$${run.cost.costUsd}` — the last `cost_update` frame,
          which is one STEP of the turn rather than the turn. See the card. */}
      <CostCard run={run} live={live} />
    </div>
  );
}
