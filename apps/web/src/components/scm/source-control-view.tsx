/**
 * The Source Control view.
 *
 * WHAT REPLACED THE PLACEHOLDER. The `case 'scm'` branch of the side bar said,
 * truthfully, that "git lives inside the workspace container. Until the hub
 * exposes status and diff events, `git` in the terminal is the whole of source
 * control here." T109 added the events; this is what asks for them.
 *
 * THREE GROUPS, BECAUSE GIT HAS THREE. Staged, changed and untracked are not a
 * presentation choice: a path can be staged AND changed at once, and a single
 * list with a checkbox cannot show that the version you staged is not the
 * version on disk. Each group's header carries the bulk action for that group,
 * because "stage all" belongs next to what it would stage.
 *
 * THE DIFF IS T099'S `DiffView`, UNCHANGED. It parses a unified diff and colours
 * it, which is exactly what `vcs:diff` carries; the agent panel and this panel
 * therefore render a patch identically, and a change to how a diff looks happens
 * once. Its own comment records why there is no Monaco diff editor here —
 * 260 pixels, and a second Monaco instance per file.
 *
 * PUSH IS ASKED ABOUT BEFORE IT IS OFFERED. `GET /workspaces/:id/scm` answers
 * `{pushConfigured, canPush}` WITHOUT attempting anything, and this panel reads
 * it on mount and whenever the workspace changes. T109 shipped the endpoint and
 * never read it, so the button was always enabled and every user on a
 * deployment with no GitHub App learned that by clicking and collecting a 503.
 *
 * A FAILED PROBE IS NOT PROOF. If the request itself fails — offline, a wedged
 * API, a 500 — the button stays ENABLED and the click reports the real error.
 * Disabling on a lost request would hide a working push behind a network blip,
 * which is a worse failure than the one this fixes.
 *
 * PUSH IS HTTP AND EVERYTHING ELSE IS THE SOCKET, and the split is not
 * arbitrary: the push needs a GitHub credential, the hub holds none, and the
 * API does. It is also the one operation whose failure has STRUCTURE — a list of
 * `path:line` findings — which is why it is the only one with its own error
 * component.
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Check, ChevronDown, ChevronRight, GitBranch, Minus, Plus, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

import type { VcsChange } from '@vessel/contract';

import { DiffView } from '@/components/agent/diff-view';
import { Button } from '@/components/ui/button';
import { useFileLocks } from '@/hooks/use-file-locks';
import { useRenderCount } from '@/hooks/use-render-count';
import {
  ScmPushError,
  getScmCapabilities,
  pushWorkspace,
  type ScmCapabilities,
  type ScmFinding,
  type ScmPushResult,
} from '@/lib/api-client';
import { cn } from '@/lib/utils';
import { useWorkspaceStore } from '@/stores/workspace';

import { useScmCommands } from './scm-commands';
import { SecretFindings } from './secret-findings';
import { useScm } from './use-scm';

/**
 * Put the caret on a line after opening its file.
 *
 * WHY THIS POLLS — the same reason `search-view.tsx`'s `revealMatch` does, and
 * the same code shape. Opening a file is asynchronous in a way this component
 * cannot observe: `openFile` emits `file:open` and `file:read`, and the bytes
 * arrive on `file:content` a round trip later, at which point the editor mounts
 * a model and the line finally exists. Revealing immediately scrolls an empty
 * buffer to line 1. It gives up after a second, and giving up means the file is
 * open at the top — which is where the explorer would have left it anyway.
 */
function revealLine(path: string, line: number): void {
  const deadline = Date.now() + 1000;
  const attempt = (): void => {
    const state = useWorkspaceStore.getState();
    const editor = state.editor;
    const model = editor?.getModel();
    if (editor && model && state.activePath === path && model.getLineCount() >= line) {
      editor.setPosition({ lineNumber: line, column: 1 });
      editor.revealLineInCenter(line);
      editor.focus();
      return;
    }
    if (Date.now() < deadline) window.setTimeout(attempt, 50);
  };
  attempt();
}

/** The one-letter badge every editor with this panel uses. */
const STATE_BADGE: Record<VcsChange['state'], string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  typechange: 'T',
  untracked: 'U',
  conflicted: '!',
};

/** New paths are green, changed ones amber, and what is gone or stuck is rose. */
const STATE_TONE: Record<VcsChange['state'], string> = {
  added: 'text-vessel-ok',
  modified: 'text-vessel-warn',
  deleted: 'text-vessel-danger',
  renamed: 'text-vessel-warn',
  copied: 'text-vessel-ok',
  typechange: 'text-vessel-warn',
  untracked: 'text-vessel-ok',
  conflicted: 'text-vessel-danger',
};

function ChangeRow({
  change,
  staged,
  selected,
  onSelect,
  onToggle,
}: {
  change: VcsChange;
  staged: boolean;
  selected: boolean;
  onSelect(): void;
  onToggle(): void;
}): React.ReactElement {
  const name = change.path.slice(change.path.lastIndexOf('/') + 1);
  const dir = change.path.slice(0, Math.max(0, change.path.lastIndexOf('/')));
  const conflicted = change.state === 'conflicted';

  return (
    // The `li` is the row, so the tint runs under the stage button and the
    // status letter as well as the name. The button inside it is the part that
    // selects.
    <li className="list-row group h-7 gap-1 p-0 pr-1.5" data-active={selected}>
      <button
        type="button"
        data-testid={`scm-file-${staged ? 'staged' : 'unstaged'}-${change.path}`}
        onClick={onSelect}
        // `pl-6` puts a file's name under its group's label, past the chevron.
        className="flex h-full min-w-0 flex-1 items-baseline gap-x-2 rounded-md py-1 pl-6 text-left"
      >
        <span className="min-w-0 truncate">{name}</span>
        <span className="min-w-0 flex-1 truncate text-[0.6875rem] text-vessel-muted group-data-[active=true]:text-vessel-dim">{dir}</span>
      </button>
      {/*
        A CONFLICT HAS NO STAGE BUTTON. Its `xy` is a merge state, and offering
        "stage" for a file that has to be resolved first is a button that
        records the conflict markers as the resolution.
      */}
      {!conflicted && (
        <button
          type="button"
          data-testid={`scm-toggle-${staged ? 'unstage' : 'stage'}-${change.path}`}
          aria-label={`${staged ? 'Unstage' : 'Stage'} ${change.path}`}
          title={staged ? 'Unstage' : 'Stage'}
          onClick={onToggle}
          className="icon-btn size-6 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
        >
          {staged ? (
            <Minus className="size-3.5" aria-hidden="true" />
          ) : (
            <Plus className="size-3.5" aria-hidden="true" />
          )}
        </button>
      )}
      <span
        aria-label={change.state}
        title={change.from ? `${change.state} from ${change.from}` : change.state}
        className={cn('w-4 shrink-0 text-center font-mono text-xs', STATE_TONE[change.state])}
      >
        {STATE_BADGE[change.state]}
      </span>
    </li>
  );
}

function Group({
  id,
  label,
  changes,
  staged,
  selectedPath,
  onSelect,
  onToggle,
  onToggleAll,
}: {
  id: string;
  label: string;
  changes: VcsChange[];
  staged: boolean;
  selectedPath: string | null;
  onSelect(path: string): void;
  onToggle(path: string): void;
  onToggleAll(paths: string[]): void;
}): React.ReactElement | null {
  const [open, setOpen] = useState(true);
  if (changes.length === 0) return null;

  return (
    <section data-testid={`scm-group-${id}`}>
      <header className="view-header sticky top-0 z-10 gap-1 px-1.5">
        <button
          type="button"
          aria-label={label}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex h-7 min-w-0 flex-1 items-center gap-x-1 rounded-md px-1.5 text-left transition-colors hover:text-vessel-text"
        >
          <ChevronRight
            className={cn(
              'size-3.5 shrink-0 transition-transform duration-200 ease-spring',
              open && 'rotate-90',
            )}
            aria-hidden="true"
          />
          <span className="truncate">{label}</span>
        </button>
        {/* The bulk action lives next to what it would act on. */}
        <button
          type="button"
          data-testid={`scm-${staged ? 'unstage' : 'stage'}-all-${id}`}
          aria-label={`${staged ? 'Unstage' : 'Stage'} all ${label.toLowerCase()}`}
          title={staged ? 'Unstage all' : 'Stage all'}
          onClick={() =>
            onToggleAll(changes.filter((c) => c.state !== 'conflicted').map((c) => c.path))
          }
          className="icon-btn size-6"
        >
          {staged ? (
            <Minus className="size-3.5" aria-hidden="true" />
          ) : (
            <Plus className="size-3.5" aria-hidden="true" />
          )}
        </button>
        <span className="chip mr-1.5 shrink-0 tabular-nums">{changes.length}</span>
      </header>
      {open && (
        <ul className="px-1.5 py-1">
          {changes.map((change) => (
            <ChangeRow
              key={change.path}
              change={change}
              staged={staged}
              selected={selectedPath === change.path}
              onSelect={() => onSelect(change.path)}
              onToggle={() => onToggle(change.path)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

export function SourceControlView(): React.ReactElement {
  useRenderCount('source-control-view');

  const scm = useScm();
  const { openFile } = useFileLocks();
  const workspaceId = useWorkspaceStore((s) => s.workspaceId);

  const messageRef = useRef<HTMLTextAreaElement>(null);
  const [clearedFor, setClearedFor] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [newBranch, setNewBranch] = useState('');
  const [showBranches, setShowBranches] = useState(false);
  const [pushing, setPushing] = useState(false);
  // Whether the mutation in flight is the commit THIS panel sent. `scm.busy` is
  // true for a stage or a checkout as well, and those only disable the Commit
  // button; it becomes a progress indicator for the one thing it started.
  // Cleared during render for the reason given at `clearedFor` below.
  const [committing, setCommitting] = useState(false);
  if (committing && !scm.busy) setCommitting(false);
  const [findings, setFindings] = useState<{ message: string; list: ScmFinding[] } | null>(null);
  /**
   * What this deployment and this caller can do, asked without pushing.
   *
   * IT CARRIES THE ID IT IS ABOUT, so switching workspace needs no reset in the
   * effect body — an answer for the previous workspace simply stops matching.
   * (`react-hooks/set-state-in-effect` refuses the reset, and it is right to:
   * clearing here renders once with the stale answer before clearing it.)
   *
   * NULL MEANS "NOT ANSWERED", and it covers the in-flight request and the
   * failed one alike, on purpose: every read of it treats unknown as allowed.
   */
  const [capabilities, setCapabilities] = useState<{
    workspaceId: string;
    caps: ScmCapabilities;
  } | null>(null);

  useEffect(() => {
    if (!workspaceId) return;
    // The reply for a workspace this panel has already moved off is dropped,
    // the same rule `vcs:diff` follows: a slow answer for the old id would
    // disable a button belonging to a different repository.
    let live = true;
    void getScmCapabilities(workspaceId)
      .then((caps) => {
        if (live) setCapabilities({ workspaceId, caps });
      })
      .catch(() => {
        // FAIL OPEN. A probe that did not come back has said nothing about
        // whether a push would work, so the button is left to find out.
      });
    return () => {
      live = false;
    };
  }, [workspaceId]);

  /** Why Push is disabled, or null when it is not. */
  const pushBlocked = useMemo(
    () =>
      capabilities && capabilities.workspaceId === workspaceId
        ? pushBlockedBecause(capabilities.caps)
        : null,
    [capabilities, workspaceId],
  );

  const status = scm.status;
  const stagedCount = status?.staged.length ?? 0;

  const reveal = useCallback(
    (path: string, line: number) => {
      openFile(path);
      revealLine(path, line);
    },
    [openFile],
  );

  const onSelect = useCallback(
    (path: string, staged: boolean) => {
      openFile(path);
      scm.select(path, staged);
    },
    [openFile, scm],
  );

  const push = useCallback(async (): Promise<void> => {
    if (!workspaceId || pushing) return;
    // The palette entry reaches this function without passing the button, so
    // the refusal is repeated here rather than left to `disabled`.
    if (pushBlocked) {
      toast.error('Pushing is not available here', { description: pushBlocked });
      return;
    }
    setPushing(true);
    setFindings(null);
    try {
      const result: ScmPushResult = await pushWorkspace(workspaceId);
      toast.success(`Pushed ${result.branch} to ${result.remote}`, {
        description: `${result.remoteRef} at ${result.sha.slice(0, 7)}`,
      });
      scm.refresh();
    } catch (err) {
      // FINDINGS, WHATEVER THE CODE. `SECRET_SCAN_TOO_LARGE` carries the lines
      // the scan did read before it ran out of diff, and they are as worth
      // showing as any other — a list with somewhere to click, not a toast that
      // disappears.
      if (err instanceof ScmPushError && err.findings && err.findings.length > 0) {
        setFindings({ message: err.message, list: err.findings });
        return;
      }
      if (err instanceof ScmPushError) {
        toast.error(pushErrorTitle(err.code), { description: err.message });
        return;
      }
      toast.error('The push could not be sent', {
        description: err instanceof Error ? err.message : 'Unknown error',
      });
    } finally {
      setPushing(false);
    }
  }, [workspaceId, pushing, pushBlocked, scm]);

  // THE COMMIT BOX CLEARS ONLY AFTER THE COMMIT LANDS. Clearing on click would
  // lose the message on a refusal (`nothing_staged` is the common one), and
  // retyping a paragraph is not a thing to ask twice.
  //
  // ADJUSTED DURING RENDER, not in an effect. React documents this exact shape
  // for "a piece of state that has to reset when something else changes"
  // (react.dev, "You Might Not Need an Effect"), and the effect version is what
  // `react-hooks/set-state-in-effect` refuses: it renders the stale message
  // once, commits it to the DOM, then renders again with it gone.
  //
  // STATE and not a ref — `react-hooks/refs` refuses reading or writing
  // `.current` during render, and correctly: React re-runs the render it
  // interrupts here, so a value that must survive that re-run has to be state.
  // It holds the sha this box was last cleared for, so a second render for the
  // same commit does nothing and a NEW message typed afterwards is not undone.
  if (scm.lastCommit && clearedFor !== scm.lastCommit.sha) {
    setClearedFor(scm.lastCommit.sha);
    if (message !== '') setMessage('');
  }

  // The palette's entries, live for as long as this panel is. See
  // `scm-commands.ts` for why "Show Source Control" is not among them.
  useScmCommands(
    useMemo(
      () => ({
        api: scm,
        push: () => void push(),
        focusMessage: () => messageRef.current?.focus(),
      }),
      [scm, push],
    ),
  );

  const branchLabel = useMemo(() => {
    if (!status) return '…';
    if (!status.repository) return 'no repository';
    if (!status.branch) return 'detached HEAD';
    const ahead = status.ahead > 0 ? `↑${status.ahead}` : '';
    const behind = status.behind > 0 ? `↓${status.behind}` : '';
    return `${status.branch}${ahead || behind ? ` ${ahead}${behind}` : ''}`;
  }, [status]);

  if (!scm.ready) {
    return (
      <Shell>
        <Empty>Not connected to this workspace.</Empty>
      </Shell>
    );
  }

  if (status && !status.repository) {
    return (
      <Shell>
        <Empty>
          This workspace&rsquo;s <code className="font-mono">/app</code> is not a git repository, so
          there is nothing to track. Run <code className="font-mono">git init</code> in the terminal
          to start one.
        </Empty>
      </Shell>
    );
  }

  return (
    <Shell>
      {/* ── the branch row ── */}
      <div className="flex items-center gap-x-1 px-2 pt-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="scm-branch"
          aria-label="Switch branch"
          aria-expanded={showBranches}
          onClick={() => setShowBranches((v) => !v)}
          className="min-w-0 flex-1 justify-start gap-x-1.5 px-3 font-medium"
        >
          <GitBranch className="size-3.5 text-vessel-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-left">{branchLabel}</span>
          <ChevronDown
            className={cn(
              'size-3.5 text-vessel-muted transition-transform duration-200 ease-spring',
              showBranches && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </Button>
        <button
          type="button"
          data-testid="scm-refresh"
          aria-label="Refresh"
          title="Refresh"
          onClick={scm.refresh}
          className="icon-btn"
        >
          <RefreshCw className="size-4" aria-hidden="true" />
        </button>
      </div>

      {showBranches && (
        <div
          data-testid="scm-branch-list"
          className="mt-2 border-y border-vessel-line px-1.5 py-1.5"
        >
          <ul className="max-h-40 overflow-y-auto">
            {(scm.branches?.branches ?? []).map((branch) => (
              <li key={branch.name}>
                <button
                  type="button"
                  data-testid={`scm-branch-${branch.name}`}
                  data-active={branch.current}
                  onClick={() => {
                    scm.checkout(branch.name);
                    setShowBranches(false);
                  }}
                  className="list-row"
                >
                  <Check
                    className={cn('size-3.5 shrink-0', !branch.current && 'invisible')}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 truncate">{branch.name}</span>
                  {branch.upstream && (
                    <span className="min-w-0 truncate text-[0.6875rem] text-vessel-muted">
                      {branch.upstream}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
          <form
            className="mt-1.5 flex items-center gap-x-1.5 px-0.5 pb-0.5"
            onSubmit={(event) => {
              event.preventDefault();
              scm.checkout(newBranch, true);
              setNewBranch('');
              setShowBranches(false);
            }}
          >
            <input
              data-testid="scm-new-branch"
              aria-label="New branch name"
              placeholder="New branch name"
              value={newBranch}
              onChange={(event) => setNewBranch(event.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="chrome-input min-w-0 flex-1"
            />
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              data-testid="scm-create-branch"
              disabled={!newBranch.trim()}
            >
              Create
            </Button>
          </form>
        </div>
      )}

      {/* ── the commit box ── */}
      <div className="flex flex-col gap-y-2 p-2">
        <textarea
          ref={messageRef}
          data-testid="scm-message"
          aria-label="Commit message"
          placeholder={status?.unborn ? 'Message (initial commit)' : 'Message'}
          rows={2}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          className="field resize-none"
        />
        <div className="flex items-center gap-x-1.5">
          <Button
            type="button"
            size="sm"
            data-testid="scm-commit"
            onClick={() => {
              setCommitting(true);
              scm.commit(message);
            }}
            // Disabled on an EMPTY INDEX as well as an empty message: git would
            // refuse it, and a button that always produces an error banner is a
            // button people stop reading.
            disabled={!message.trim() || stagedCount === 0 || scm.busy}
            busy={committing}
            className="min-w-0 flex-1"
          >
            {committing ? 'Committing…' : `Commit${stagedCount > 0 ? ` (${stagedCount})` : ''}`}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="scm-push"
            title={pushBlocked ?? 'Push to the remote'}
            onClick={() => void push()}
            disabled={pushing || pushBlocked !== null}
            busy={pushing}
          >
            {pushing ? 'Pushing…' : 'Push'}
          </Button>
        </div>
        {/*
          THE SENTENCE, NOT JUST THE GREY BUTTON. A disabled control with no
          reason beside it is the same dead end as the 503, one click earlier.
        */}
        {pushBlocked && (
          <p
            data-testid="scm-push-blocked"
            role="status"
            className="px-1 text-[0.6875rem] leading-relaxed text-vessel-muted"
          >
            {pushBlocked}
          </p>
        )}
      </div>

      {findings && (
        <SecretFindings
          findings={findings.list}
          message={findings.message}
          onReveal={reveal}
          onDismiss={() => setFindings(null)}
        />
      )}

      {scm.error && (
        <p
          data-testid="scm-error"
          role="status"
          className="mx-2 mb-2 rounded-xl bg-vessel-danger/10 px-3 py-2 text-xs leading-relaxed text-vessel-danger"
        >
          {scm.error.message}
        </p>
      )}

      {/* ── the file lists ── */}
      <div
        className="min-h-0 flex-1 overflow-y-auto border-t border-vessel-line pb-2"
        data-testid="scm-changes"
      >
        <Group
          id="staged"
          label="Staged changes"
          changes={status?.staged ?? []}
          staged
          selectedPath={scm.selected?.staged ? scm.selected.path : null}
          onSelect={(path) => onSelect(path, true)}
          onToggle={(path) => scm.unstage([path])}
          onToggleAll={scm.unstage}
        />
        <Group
          id="changes"
          label="Changes"
          changes={status?.unstaged ?? []}
          staged={false}
          selectedPath={scm.selected && !scm.selected.staged ? scm.selected.path : null}
          onSelect={(path) => onSelect(path, false)}
          onToggle={(path) => scm.stage([path])}
          onToggleAll={scm.stage}
        />
        <Group
          id="untracked"
          label="Untracked"
          changes={status?.untracked ?? []}
          staged={false}
          selectedPath={scm.selected && !scm.selected.staged ? scm.selected.path : null}
          onSelect={(path) => onSelect(path, false)}
          onToggle={(path) => scm.stage([path])}
          onToggleAll={scm.stage}
        />

        {status &&
          status.staged.length === 0 &&
          status.unstaged.length === 0 &&
          status.untracked.length === 0 && (
            <Empty>
              {status.unborn
                ? 'Nothing has been committed yet, and nothing has changed.'
                : 'Nothing has changed since the last commit.'}
            </Empty>
          )}

        {scm.selected && (
          <div data-testid="scm-diff" className="mt-2">
            <h3 className="flex items-baseline gap-x-2 px-3 pb-1.5">
              <span className="shrink-0 text-xs font-semibold text-vessel-dim">
                {scm.selected.staged ? 'Staged diff' : 'Diff'}
              </span>
              <span className="min-w-0 truncate font-mono text-[0.6875rem] text-vessel-muted">
                {scm.selected.path}
              </span>
            </h3>
            {scm.diff ? (
              scm.diff.binary ? (
                <p className="px-3 text-xs text-vessel-muted">
                  This is a binary file, so there is no textual diff.
                </p>
              ) : (
                <>
                  {/* T099's renderer, unchanged: one patch, one look. */}
                  <DiffView diff={scm.diff.diff} />
                  {scm.diff.truncated && (
                    <p className="px-3 pt-1.5 text-[0.6875rem] text-vessel-muted">
                      This patch was cut at the server&rsquo;s size limit.
                    </p>
                  )}
                </>
              )
            ) : (
              <p className="px-3 text-xs text-vessel-muted">Loading…</p>
            )}
          </div>
        )}
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div className="flex h-full flex-col bg-vessel-surface" data-testid="source-control-view">
      <header className="view-header">Source control</header>
      {children}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <p data-testid="scm-empty" className="px-3 py-6 text-xs leading-relaxed text-vessel-muted">
      {children}
    </p>
  );
}

/**
 * Why the Push button is off, in words somebody can act on — or null.
 *
 * UNKNOWN IS ALLOWED, and its caller is the one that enforces that: an
 * unanswered probe never reaches this function, and the push is left to report
 * its own error.
 */
function pushBlockedBecause(caps: ScmCapabilities): string | null {
  if (!caps.pushConfigured) {
    return 'Pushing is off on this deployment: no GitHub App is configured for it. Commits are safe in the workspace. Ask whoever runs this deployment to add one.';
  }
  if (!caps.canPush) {
    return 'Only the owner of this workspace can push it. Commit here and ask them to push.';
  }
  return null;
}

/**
 * A push failure's headline.
 *
 * The CODE picks the sentence, not the status: a 503 from a missing GitHub App
 * and a 503 from a wedged API want completely different words, and only the code
 * tells them apart.
 */
function pushErrorTitle(code: string): string {
  switch (code) {
    case 'GITHUB_NOT_CONFIGURED':
      return 'This deployment has no GitHub App';
    case 'GITHUB_NOT_CONNECTED':
      return 'Connect your GitHub account first';
    case 'NOT_WORKSPACE_OWNER':
      return 'Only the owner can push this workspace';
    case 'NO_REMOTE':
      return 'This workspace has no remote';
    case 'NOTHING_TO_PUSH':
      return 'There is nothing to push yet';
    case 'SECRET_SCAN_UNAVAILABLE':
      return 'The secret scan could not run';
    case 'SECRET_SCAN_TOO_LARGE':
      return 'The secret scan could not read the whole change-set';
    default:
      return 'The push failed';
  }
}
