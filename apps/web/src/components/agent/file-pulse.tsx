/**
 * THE AGENT WRITES A FILE AND THE EDITOR NOTICES.
 *
 * A `file_write` frame says a path changed inside the container. Until now the
 * panel drew a chip and the editor showing that exact file went on displaying
 * the text it had loaded — which is the same defect T081 fixed for a HUMAN
 * collaborator's save (`file:written` carries no content, so the observer's tab
 * lied until somebody reopened it), arriving again through a different door. It
 * is worse from an agent: the agent writes forty files in a turn and the person
 * watching is looking at one of them.
 *
 * THE FOUR CASES, and each of them is a decision:
 *
 *   OPEN AND CLEAN — ask the hub for the bytes (`file:read`, which needs no
 *   lock; `file:content` is already wired to `setFileContent`), and put the
 *   caret back. `model.setValue` moves the cursor to the top and drops the
 *   selection, so the view state is saved BEFORE the read goes out and restored
 *   after the new text lands. Then the changed lines are highlighted for two
 *   seconds. Nothing scrolls: revealing the change would move the viewport of
 *   somebody who is reading a different part of the file, and the whole point
 *   of this hook is that the agent's work does not take the editor away.
 *
 *   OPEN AND DIRTY — DO NOT CLOBBER. `setFileContent` clears the dirty flag,
 *   which is exactly what would let the editor's own content-sync effect
 *   overwrite the model: the person's unsaved work would be gone with no
 *   gesture that could bring it back (the model is the only copy). So the read
 *   is not sent at all. A banner says the file changed on disk and offers the
 *   reload as a thing the person chooses — `reloadAfterAgentChange`, which is
 *   the same path with consent attached.
 *
 *   NOT OPEN — patch the explorer if the path is new (`applyFileCreated`, the
 *   T089 incremental patch; it is a no-op for a path the tree already has).
 *   Refetching the tree per write is what T089 removed: forty files written by
 *   a generation cost every connected browser forty capped `docker exec` scans
 *   and lost every expanded folder.
 *
 *   ANY OPEN FILE — pulse its tab, so a file that changed underneath a tab you
 *   are not looking at is still visible as having changed.
 *
 * WHERE IT IS MOUNTED, AND WHY IT IS ITS OWN COMPONENT. `<AgentFilePulse/>`,
 * rendered LAST inside `Workbench` — three constraints meet there and only that
 * position satisfies all three:
 *
 *   IT MUST OUTLIVE THE PANEL. The Agent view is unmounted every time somebody
 *   clicks Explorer while the turn keeps running (T102's rule 3), so a hook
 *   living there would miss the writes it exists for.
 *
 *   IT MUST RUN ITS EFFECTS LAST. React commits effects in tree order, so a
 *   component after `<EditorPanel/>` is guaranteed that `CodeEditor`'s
 *   content-sync effect has already called `setValue` — which is the call that
 *   destroys the caret this hook is putting back. Restoring first would restore
 *   into a model that is about to be replaced.
 *
 *   AND IT MUST NOT RE-RENDER THE WORKBENCH. This hook subscribes to
 *   `openFiles`, which changes on EVERY KEYSTROKE (`markFileDirty` writes a new
 *   record). Called directly in `Workbench`, that subscription re-rendered the
 *   activity bar, the side bar, the editor panel, the terminal panel, the
 *   status bar and the preview pane on every character typed — the exact
 *   arrangement `stores/render-isolation.test.tsx` exists to prevent. A
 *   component that renders `null` and has no children costs one function call
 *   instead.
 */

'use client';

import { useEffect, useRef } from 'react';

import { RotateCw, X } from 'lucide-react';
import type * as monacoNs from 'monaco-editor';

import { ClientEvents } from '@vessel/contract';

import {
  selectFileWrites,
  useAgentStore,
  type FileWriteSignal,
} from '@/stores/agent';
import {
  GROUP_IDS,
  selectOpenFiles,
  useWorkspaceStore,
  type GroupId,
} from '@/stores/workspace';

/** How long a changed region stays highlighted, and a tab stays pulsing. */
export const PULSE_MS = 2_000;

/** Give up waiting for a `file:content` that never came, so a hub that answered
 *  `file:error` does not leave a caret restore armed for the session. */
const READ_TIMEOUT_MS = 15_000;

const PULSE_CLASS = 'vessel-agent-write';
const STYLE_ID = 'vessel-agent-write-style';

/**
 * Reads this hook has asked for and not yet seen answered.
 *
 * MODULE STATE, not a ref, for the same reason the run stream is module state
 * in `stores/agent.ts`: the banner's Reload button starts one of these from
 * outside the component tree, and both halves have to be looking at the same
 * map. There is one workbench per page.
 */
const pending = new Map<
  string,
  { before: string; at: number; viewStates: Partial<Record<GroupId, unknown>> }
>();

/** Tests only — the module outlives a React tree and vitest reuses it. */
export function resetFilePulse(): void {
  pending.clear();
}

// ─────────────────────────────────────────────────────────────────────────────
// The changed region
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The band of lines that differ, as a range in the NEW text.
 *
 * A line-level common-prefix / common-suffix scan rather than a diff: the
 * highlight is a two-second "here" and the cheapest honest answer to "where did
 * it change" is the span between the first line that stopped matching and the
 * last one. An insertion in the middle of a file gives exactly the inserted
 * lines; an edit spread through a file gives the band containing all of it,
 * which is the truth even if it is not the tightest possible one.
 *
 * Null when the two texts are identical — which is a real case: the hub answers
 * a `file:read` for a file the agent rewrote with identical bytes, and
 * highlighting the whole file for that would be a lie.
 */
export function changedLines(
  before: string,
  after: string,
): { from: number; to: number } | null {
  if (before === after) return null;
  const a = before.split('\n');
  const b = after.split('\n');

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const from = Math.min(start + 1, b.length);
  // A pure deletion leaves no new lines to point at, so the line the removal
  // happened AT is the answer.
  const to = Math.min(Math.max(from, endB + 1), b.length);
  return { from, to };
}

// ─────────────────────────────────────────────────────────────────────────────
// Monaco
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The highlight's stylesheet, injected once.
 *
 * A `<style>` in the head rather than a class in `globals.css`, which is how
 * `cursor-service.ts` does remote carets: a Monaco decoration takes a class
 * NAME and the rule has to exist somewhere by the time the decoration is
 * applied. Keeping it beside the code that names it means the two cannot drift.
 */
function ensurePulseStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.${PULSE_CLASS} {
  background: rgb(var(--vessel-accent-rgb) / 0.16);
  transition: background 400ms ease-out;
}
.${PULSE_CLASS}-margin {
  background: rgb(var(--vessel-accent-rgb) / 0.55);
  width: 2px !important;
  margin-left: 2px;
}
`;
  document.head.appendChild(style);
}

/**
 * The caret, the selection, the scroll offset and the folded regions of every
 * editor currently SHOWING `path`.
 *
 * Per GROUP, because the same file open on both sides of a split has two
 * independent cursors (T086) — one model, two view states. Kept here rather
 * than written through `setFileViewState` because the store's copy is the one a
 * TAB SWITCH restores, and overwriting it from a background refresh would move
 * the position the person left behind.
 */
function captureViewStates(path: string): Partial<Record<GroupId, unknown>> {
  const { groups, editors } = useWorkspaceStore.getState();
  const saved: Partial<Record<GroupId, unknown>> = {};
  for (const id of GROUP_IDS) {
    if (groups[id].activePath !== path) continue;
    const state = editors[id]?.saveViewState();
    if (state) saved[id] = state;
  }
  return saved;
}

function restoreViewStates(
  path: string,
  saved: Partial<Record<GroupId, unknown>>,
): void {
  const { groups, editors } = useWorkspaceStore.getState();
  for (const id of GROUP_IDS) {
    const state = saved[id];
    // The tab may have been switched away from while the read was in flight.
    // Restoring into whatever is showing now would move somebody else's caret.
    if (!state || groups[id].activePath !== path) continue;
    editors[id]?.restoreViewState(state as monacoNs.editor.ICodeEditorViewState);
  }
}

function highlight(path: string, range: { from: number; to: number } | null): void {
  if (!range) return;
  const { monaco, groups, editors } = useWorkspaceStore.getState();
  if (!monaco) return;

  for (const id of GROUP_IDS) {
    if (groups[id].activePath !== path) continue;
    const editor = editors[id];
    if (!editor?.createDecorationsCollection) continue;

    const collection = editor.createDecorationsCollection([
      {
        range: new monaco.Range(range.from, 1, range.to, 1),
        options: {
          isWholeLine: true,
          className: PULSE_CLASS,
          linesDecorationsClassName: `${PULSE_CLASS}-margin`,
        },
      },
    ]);
    window.setTimeout(() => collection.clear(), PULSE_MS);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Asking for the bytes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Ask the hub for a file's current content, remembering where the caret was.
 *
 * `file:read` needs no lock — the tab may be read-only and this still works —
 * and its `file:content` reply is already wired to `setFileContent` in
 * `use-workspace-socket.ts`. Nothing here touches the model directly: the
 * editor's own content-sync effect owns that, and this hook owns only the two
 * things that effect destroys, the caret and the decorations.
 */
function requestRefresh(path: string): void {
  const store = useWorkspaceStore.getState();
  const file = store.openFiles[path];
  if (!file) return;
  pending.set(path, {
    before: file.content,
    at: Date.now(),
    viewStates: captureViewStates(path),
  });
  // `fresh`: the hub's buffer for an open file does not see the agent's writes
  // by itself, so ask it to look at the disk before it answers.
  store.socket?.emit(ClientEvents.FileRead, { path, fresh: true });
}

/**
 * Take the agent's version of a file the browser has unsaved edits in.
 *
 * THE ONE PLACE UNSAVED WORK IS ALLOWED TO BE LOST, and it is behind a button
 * the person pressed. `setFileContent` clears the dirty flag, so the editor's
 * content-sync effect then replaces the model's text — which is the whole
 * intent of the word "Reload".
 */
export function reloadAfterAgentChange(path: string): void {
  useAgentStore.getState().clearStale(path);
  requestRefresh(path);
}

function apply(signal: FileWriteSignal): void {
  const agent = useAgentStore.getState();
  const store = useWorkspaceStore.getState();
  const file = store.openFiles[signal.path];

  if (!file) {
    // Not open: the explorer is the only surface that can say anything. A path
    // the tree already has is a no-op, so this is safe on every write.
    store.applyFileCreated(signal.path, 'file');
    return;
  }

  agent.notePulse(signal.path, signal.id);
  window.setTimeout(
    () => useAgentStore.getState().clearPulse(signal.path, signal.id),
    PULSE_MS,
  );

  if (file.dirty) {
    agent.markStale(signal.path, signal.runId);
    return;
  }

  requestRefresh(signal.path);
}

// ─────────────────────────────────────────────────────────────────────────────
// The hook
// ─────────────────────────────────────────────────────────────────────────────

export function useAgentFilePulse(): void {
  const writes = useAgentStore(selectFileWrites);
  const openFiles = useWorkspaceStore(selectOpenFiles);
  /**
   * The last signal id acted on.
   *
   * The queue is drained BY ID, not by length, and the difference is one read
   * per write instead of one per write per frame: the array is a new reference
   * on every append, so this effect re-runs for all of them and a hook that
   * walked the whole list would ask for the first file again each time.
   *
   * A hook mounting on top of a queue that already has entries DOES handle
   * them, which is right rather than tolerated — a workbench that has just
   * mounted has no idea what is on disk either.
   */
  const handled = useRef(0);

  useEffect(() => {
    ensurePulseStyle();
  }, []);

  useEffect(() => {
    // ONE READ PER PATH PER BATCH. A turn that writes the same file twice in
    // quick succession produces two signals; two `file:read` frames for the
    // same path answer with the same bytes.
    const seen = new Set<string>();
    for (const signal of writes) {
      if (signal.id <= handled.current) continue;
      handled.current = signal.id;
      if (seen.has(signal.path)) continue;
      seen.add(signal.path);
      apply(signal);
    }
  }, [writes]);

  // The other half: the bytes came back. `openFiles` changes identity on any
  // file's update, which is why the loop checks the content rather than trusting
  // the notification.
  useEffect(() => {
    if (pending.size === 0) return;
    const now = Date.now();
    for (const [path, entry] of [...pending]) {
      const file = openFiles[path];
      if (!file) {
        pending.delete(path);
        continue;
      }
      if (file.content === entry.before) {
        if (now - entry.at > READ_TIMEOUT_MS) pending.delete(path);
        continue;
      }
      pending.delete(path);
      restoreViewStates(path, entry.viewStates);
      highlight(path, changedLines(entry.before, file.content));
    }
  }, [openFiles]);
}

/**
 * The hook, as something the workbench can place. Renders nothing, ever.
 *
 * See the header: its position in the tree is what orders its effects against
 * the editor's, and its being a leaf is what keeps a keystroke from re-rendering
 * the whole shell.
 */
export function AgentFilePulse(): null {
  useAgentFilePulse();
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// The banner
// ─────────────────────────────────────────────────────────────────────────────

/**
 * "The agent changed this file on disk."
 *
 * Rendered by the editor panel beside the lock banner, because that is where a
 * statement about the file in front of you belongs. It appears only for a file
 * with unsaved edits — a clean file was refreshed silently and needs no
 * sentence — and it does not block editing: the person can keep typing, save
 * over the agent's version, or take it.
 */
export function AgentChangeBanner({ path }: { path: string | null }) {
  const stale = useAgentStore((s) => (path ? s.stale[path] : undefined));
  if (!path || !stale) return null;

  return (
    <div
      data-testid="agent-file-stale"
      data-path={path}
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-vessel-line bg-vessel-warn/10 px-3 py-1.5 text-xs text-vessel-warn"
    >
      <span className="min-w-0 flex-1 truncate">
        This file changed on disk. Your unsaved edits are still here.
      </span>
      <button
        type="button"
        data-testid="agent-file-reload"
        onClick={() => reloadAfterAgentChange(path)}
        className="flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 font-medium transition-colors hover:bg-vessel-text/[0.06]"
      >
        <RotateCw className="size-3.5" aria-hidden="true" />
        Reload
      </button>
      <button
        type="button"
        data-testid="agent-file-dismiss"
        aria-label="Dismiss"
        onClick={() => useAgentStore.getState().clearStale(path)}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-vessel-text/[0.06]"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
