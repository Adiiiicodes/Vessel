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

import { Check, ChevronDown, ChevronRight, FilePlus2, FileText, FileX2, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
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
    return <FilePlus2 className="size-3.5 shrink-0 text-vessel-ok" aria-hidden="true" />;
  }
  if (change.change === 'deleted') {
    return <FileX2 className="size-3.5 shrink-0 text-vessel-danger" aria-hidden="true" />;
  }
  return <FileText className="size-3.5 shrink-0 text-vessel-muted" aria-hidden="true" />;
}

/** Keep and revert, per file: an icon each, tinted with what it will do. */
const REVIEW_BUTTON =
  'inline-flex size-6 shrink-0 items-center justify-center rounded-lg transition-colors disabled:opacity-40';

function ChangeRow({ runId, change, frozen }: { runId: string; change: FileChange; frozen: boolean }) {
  const [open, setOpen] = useState(false);
  const canReject = rejectable(change) && !frozen;

  return (
    // A ruled row of the card's list, not a box of its own.
    <div
      data-testid="agent-change"
      data-path={change.path}
      data-review={change.review}
      data-change={createdByThisRun(change) ? 'created' : change.change}
      className="py-1.5 last:pb-0"
    >
      <div className="flex items-center gap-1 text-xs">
        <button
          type="button"
          data-testid="agent-change-toggle"
          aria-expanded={open}
          aria-label={`${open ? 'Hide' : 'Show'} the diff for ${change.path}`}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-0.5 text-left text-vessel-dim transition-colors hover:text-vessel-text"
        >
          {open ? (
            <ChevronDown className="size-3.5 shrink-0 text-vessel-muted" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-vessel-muted" aria-hidden="true" />
          )}
          <ChangeIcon change={change} />
          <span className="min-w-0 flex-1 truncate font-mono" title={change.path}>
            {change.path}
          </span>
          <span className="shrink-0 text-[0.6875rem] tabular-nums">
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
              title="Keep this file and mark it reviewed"
              disabled={frozen}
              onClick={() => acceptFileChange(runId, change.path)}
              className={cn(REVIEW_BUTTON, 'text-vessel-ok enabled:hover:bg-vessel-ok/15')}
            >
              <Check className="size-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="agent-change-reject"
              aria-label={`Revert ${change.path}`}
              title={
                canReject
                  ? createdByThisRun(change)
                    ? 'Delete the file the agent created'
                    : 'Put this file back. The others are untouched.'
                  : 'This change cannot be reverted from the patch alone'
              }
              disabled={!canReject}
              onClick={() => rejectFileChange(runId, change.path)}
              className={cn(REVIEW_BUTTON, 'text-vessel-danger enabled:hover:bg-vessel-danger/15')}
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </>
        ) : (
          <span
            data-testid="agent-change-state"
            className={cn(
              'shrink-0 text-[0.6875rem] font-medium',
              change.review === 'rejected' ? 'text-vessel-danger' : 'text-vessel-ok',
            )}
          >
            {change.review === 'rejected' ? 'Reverted' : 'Kept'}
          </span>
        )}
      </div>

      {change.error && (
        <p data-testid="agent-change-error" className="pt-1 text-[0.6875rem] text-vessel-danger">
          {change.error}
        </p>
      )}

      {open && (
        <div className="mt-1.5 overflow-hidden rounded-lg">
          <DiffView diff={change.unifiedDiff} />
        </div>
      )}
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
      className="rounded-xl bg-vessel-raised p-3"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs">
        <span className="shrink-0 font-semibold text-vessel-text">Changes</span>
        <span className="shrink-0 tabular-nums text-vessel-muted">
          {run.changes.length} file{run.changes.length === 1 ? '' : 's'}
        </span>
        <span className="shrink-0 tabular-nums">
          <span className="text-vessel-ok">+{additions}</span>{' '}
          <span className="text-vessel-danger">−{deletions}</span>
        </span>

        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {pending > 0 && !frozen && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="agent-changes-accept-all"
              onClick={() => acceptAllFileChanges(run.runId)}
            >
              Accept all
            </Button>
          )}
          {canRevert && run.revertState !== 'undone' && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="agent-run-undo"
              busy={run.revertState === 'undoing'}
              title="Undo everything this turn wrote, through the agent's own snapshot"
              onClick={() => void undoRun(run.runId)}
            >
              {run.revertState === 'undoing' ? 'Undoing…' : 'Undo run'}
            </Button>
          )}
          {canRevert && run.revertState === 'undone' && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="agent-run-redo"
              title="Put the turn's changes back"
              onClick={() => void redoRun(run.runId)}
            >
              Redo
            </Button>
          )}
        </span>
      </div>

      {run.revertError && (
        <p data-testid="agent-revert-error" className="mt-1.5 text-xs text-vessel-danger">
          {run.revertError}
        </p>
      )}
      {run.revertState === 'undone' && (
        <p data-testid="agent-revert-note" className="mt-1.5 text-xs text-vessel-muted">
          This turn’s changes were undone.
        </p>
      )}

      <div className="mt-2 divide-y divide-vessel-line border-t border-vessel-line">
        {run.changes.map((change) => (
          <ChangeRow key={change.path} runId={run.runId} change={change} frozen={frozen} />
        ))}
      </div>
    </div>
  );
}
