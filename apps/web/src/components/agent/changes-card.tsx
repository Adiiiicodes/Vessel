/**
 * WHAT THE TURN DID TO THE REPOSITORY, ONE FILE AT A TIME.
 *
 * The timeline already says the agent wrote `app/layout.tsx`. This says WHAT it
 * wrote there, and — the part that makes it a review rather than a report — it
 * offers a way to disagree with one file without throwing away the other eleven.
 *
 * GROUPED BY PATH, NOT ONE ROW PER EVENT. A turn that edits a file three times
 * emits three `file_patch` frames; three rows would ask the user to reason about
 * an intermediate state of a file that existed for four hundred milliseconds.
 * One row per path, with the patches kept in arrival order underneath it,
 * because that is what a reject has to replay backwards.
 *
 * TWO GESTURES, AND THEY ARE NOT SYMMETRICAL.
 *
 *   ACCEPT touches nothing. The agent already wrote the file; accepting is the
 *   user saying they looked at it, and its only effect is that the row stops
 *   asking. Making Accept write the file back would be a second write of bytes
 *   that are already there, which is how a "review" tool corrupts a file it was
 *   asked to leave alone.
 *
 *   REJECT is real work and it is per file: the inverse edit, through the hub,
 *   plus the open editor. `file-revert.ts` has the whole argument, including why
 *   it is not "write `oldContent` back".
 *
 * AND ONE BUTTON FOR THE WHOLE RUN. Undo is not eleven rejects: it is
 * `POST /runs/:id/undo`, which reverts the agent's own git snapshot of the turn
 * (§ 6.7) — the only mechanism that can put back a file the patch stream could
 * not describe, because a `patch`/`multiedit` call is deliberately never
 * reconstructed host-side. It is offered only once the turn is over, because
 * opencode refuses to revert a busy session and is right to.
 */

'use client';

import { useState } from 'react';

import {
  Check,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FileText,
  FileX2,
  Undo2,
  Redo2,
  X,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { useAgentStore, type FileChange, type RunView } from '@/stores/agent';

import { DiffView } from './diff-view';
import {
  acceptAllFileChanges,
  acceptFileChange,
  createdByThisRun,
  rejectFileChange,
  rejectable,
} from './file-revert';

function ChangeIcon({ change }: { change: FileChange }) {
  if (createdByThisRun(change)) {
    return <FilePlus2 className="size-3 shrink-0 text-vessel-ok" aria-hidden="true" />;
  }
  if (change.change === 'deleted') {
    return <FileX2 className="size-3 shrink-0 text-vessel-danger" aria-hidden="true" />;
  }
  return <FileText className="size-3 shrink-0 text-vessel-accent" aria-hidden="true" />;
}

function ChangeRow({ runId, change, frozen }: { runId: string; change: FileChange; frozen: boolean }) {
  const [open, setOpen] = useState(false);
  const canReject = rejectable(change) && !frozen;

  return (
    <div
      data-testid="agent-change"
      data-path={change.path}
      data-review={change.review}
      data-change={createdByThisRun(change) ? 'created' : change.change}
      className="rounded border border-white/[0.05] bg-white/[0.02]"
    >
      <div className="flex items-center gap-1.5 px-1.5 py-1 text-[11px]">
        <button
          type="button"
          data-testid="agent-change-toggle"
          aria-expanded={open}
          aria-label={`${open ? 'Hide' : 'Show'} the diff for ${change.path}`}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-vessel-text"
        >
          {open ? (
            <ChevronDown className="size-3 shrink-0 text-vessel-muted" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-vessel-muted" aria-hidden="true" />
          )}
          <ChangeIcon change={change} />
          <span className="min-w-0 flex-1 truncate font-mono text-vessel-text" title={change.path}>
            {change.path}
          </span>
          <span className="shrink-0 tabular-nums text-[10px]">
            <span className="text-vessel-ok">+{change.additions}</span>{' '}
            <span className="text-vessel-danger">−{change.deletions}</span>
          </span>
        </button>

        {change.review === 'pending' ? (
          <>
            <button
              type="button"
              data-testid="agent-change-accept"
              aria-label={`Keep the changes to ${change.path}`}
              title="Keep — mark reviewed"
              disabled={frozen}
              onClick={() => acceptFileChange(runId, change.path)}
              className="shrink-0 rounded p-0.5 text-vessel-ok hover:bg-vessel-ok/15 disabled:opacity-40"
            >
              <Check className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="agent-change-reject"
              aria-label={`Revert ${change.path}`}
              title={
                canReject
                  ? createdByThisRun(change)
                    ? 'Delete the file the agent created'
                    : 'Put this file back — the others are untouched'
                  : 'This change cannot be reverted from the patch alone'
              }
              disabled={!canReject}
              onClick={() => rejectFileChange(runId, change.path)}
              className="shrink-0 rounded p-0.5 text-vessel-danger hover:bg-vessel-danger/15 disabled:opacity-30"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </>
        ) : (
          <span
            data-testid="agent-change-state"
            className={cn(
              'shrink-0 text-[10px]',
              change.review === 'rejected' ? 'text-vessel-danger' : 'text-vessel-ok',
            )}
          >
            {change.review === 'rejected' ? 'reverted' : 'kept'}
          </span>
        )}
      </div>

      {change.error && (
        <p data-testid="agent-change-error" className="px-2 pb-1 text-[10px] text-vessel-danger">
          {change.error}
        </p>
      )}

      {open && <DiffView diff={change.unifiedDiff} />}
    </div>
  );
}

export function ChangesCard({ run }: { run: RunView }) {
  const undoRun = useAgentStore((s) => s.undoRun);
  const redoRun = useAgentStore((s) => s.redoRun);

  if (run.changes.length === 0) return null;

  const pending = run.changes.filter((change) => change.review === 'pending').length;
  const additions = run.changes.reduce((n, change) => n + change.additions, 0);
  const deletions = run.changes.reduce((n, change) => n + change.deletions, 0);
  // An undone run's per-file gestures are meaningless: every file has already
  // been put back, and a reject would try to invert an edit that is no longer
  // on disk.
  const frozen = run.revertState === 'undone' || run.revertState === 'undoing';
  // § 6.7: opencode answers 409 on a busy session, and the route catches it
  // first so the answer names the run. Not offering it is better than offering
  // it and explaining the 409.
  const canRevert = run.terminal;

  return (
    <div
      data-testid="agent-changes"
      data-files={run.changes.length}
      data-pending={pending}
      data-revert-state={run.revertState}
      className="rounded-lg border border-white/[0.06] bg-white/[0.02]"
    >
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-2 py-1.5 text-[11px]">
        <span className="shrink-0 font-medium text-vessel-text">Changes</span>
        <span className="shrink-0 tabular-nums text-vessel-muted">
          {run.changes.length} file{run.changes.length === 1 ? '' : 's'}
        </span>
        <span className="shrink-0 tabular-nums text-[10px]">
          <span className="text-vessel-ok">+{additions}</span>{' '}
          <span className="text-vessel-danger">−{deletions}</span>
        </span>

        <span className="ml-auto flex shrink-0 items-center gap-1">
          {pending > 0 && !frozen && (
            <button
              type="button"
              data-testid="agent-changes-accept-all"
              onClick={() => acceptAllFileChanges(run.runId)}
              className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-vessel-text hover:bg-white/[0.1]"
            >
              Accept all
            </button>
          )}
          {canRevert && run.revertState !== 'undone' && (
            <button
              type="button"
              data-testid="agent-run-undo"
              disabled={run.revertState === 'undoing'}
              title="Undo everything this turn wrote, through the agent's own snapshot"
              onClick={() => void undoRun(run.runId)}
              className="flex items-center gap-1 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-vessel-text hover:bg-white/[0.1] disabled:opacity-50"
            >
              <Undo2 className="size-2.5" aria-hidden="true" />
              {run.revertState === 'undoing' ? 'Undoing…' : 'Undo run'}
            </button>
          )}
          {canRevert && run.revertState === 'undone' && (
            <button
              type="button"
              data-testid="agent-run-redo"
              title="Put the turn's changes back"
              onClick={() => void redoRun(run.runId)}
              className="flex items-center gap-1 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-vessel-text hover:bg-white/[0.1]"
            >
              <Redo2 className="size-2.5" aria-hidden="true" />
              Redo
            </button>
          )}
        </span>
      </div>

      {run.revertError && (
        <p data-testid="agent-revert-error" className="px-2 pb-1 text-[10px] text-vessel-danger">
          {run.revertError}
        </p>
      )}
      {run.revertState === 'undone' && (
        <p data-testid="agent-revert-note" className="px-2 pb-1 text-[10px] text-vessel-muted">
          This turn’s changes were undone.
        </p>
      )}

      <div className="space-y-0.5 border-t border-white/[0.06] p-1">
        {run.changes.map((change) => (
          <ChangeRow key={change.path} runId={run.runId} change={change} frozen={frozen} />
        ))}
      </div>
    </div>
  );
}
