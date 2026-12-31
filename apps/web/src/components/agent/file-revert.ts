/**
 * REJECTING ONE FILE, AND THE FRAGMENT THAT MAKES IT NOT A ONE-LINER.
 *
 * The obvious implementation of "reject this file" is one line: write
 * `file_patch.oldContent` back through the hub's `file:write`. It is also a
 * data-loss bug, and the API's own source says so. From
 * `apps/api/src/services/controller/file-patch.ts`, building the patch for an
 * `edit` call:
 *
 *   > The tool's strings are a FRAGMENT of the file, not the whole of it, so the
 *   > hunk header's line numbers are relative to the fragment.
 *
 * `oldContent` is opencode's `oldString` — the few lines the edit replaced — and
 * `file:write` is a WHOLE-FILE save (`FileWritePayload = {path, content}`, and
 * the hub's `WriteFile` truncates). Writing a fragment back would therefore
 * delete every other line of the file, silently, in the name of undoing a
 * three-line change. `oldContent` is the whole file in exactly one case: a
 * `write` tool call, which the API reports as `change: 'created'` and which
 * carries no `oldContent` at all.
 *
 * SO A REJECT IS THE INVERSE EDIT, NOT A RESTORE.
 *
 *   created here   → `file:delete`. There was no file before this turn.
 *   otherwise      → take the file's CURRENT text, put `oldContent` back where
 *                    `newContent` is, newest patch first, and write the result.
 *
 * That degenerates to exactly "write `oldContent`" when the patch covers the
 * whole file (`current === newContent`), which is the case the task describes
 * and the case the unit test pins. It also handles the thing a turn actually
 * does: three `edit` calls against one file are three fragments, and undoing
 * them in arrival order would look for text a later edit has already replaced.
 *
 * AND IT REFUSES RATHER THAN GUESSES. If `newContent` is not in the file, or is
 * in it twice, or the patch says `truncated`, there is no safe substitution and
 * the change stays pending with a sentence saying why. A reject that half-works
 * is worse than one that did not happen: the file would be left in a state
 * neither the agent nor the user asked for.
 *
 * WHERE THE I/O LIVES. Here rather than in `stores/agent.ts`, for the reason
 * T103 gives for `file-pulse.tsx`: the reducer is a pure function of a frame,
 * and writing a file, deleting it and updating another store are not. The store
 * owns the REVIEW STATE (`reviewChange`); this module owns the socket.
 */

'use client';

import { ClientEvents, ServerEvents, type FileContentPayload } from '@vessel/contract';

import { useAgentStore, type FileChange } from '@/stores/agent';
import { useWorkspaceStore } from '@/stores/workspace';

/** How long a `file:read` for a file nobody has open may take before the reject
 *  gives up. The hub's own file-op timeout is the same order. */
const READ_TIMEOUT_MS = 15_000;

/**
 * The file as it was before this run touched it, or the reason there is no
 * answer.
 *
 * PURE, and exported, because it is the part of this module that can be wrong in
 * a way no browser test would catch: the substitution is what stands between a
 * reject and a truncated file.
 */
export function revertedContent(
  current: string,
  change: FileChange,
): { content: string } | { refused: string } {
  let text = current;
  // NEWEST FIRST. Patch 2 was applied to the text patch 1 produced, so undoing
  // patch 1 first would search for a fragment patch 2 has already rewritten.
  for (let i = change.patches.length - 1; i >= 0; i -= 1) {
    const patch = change.patches[i];
    if (patch.truncated) {
      return { refused: 'The patch was truncated, so the original is incomplete' };
    }
    if (patch.newContent === null) {
      return { refused: 'The patch did not carry the text it wrote' };
    }
    const before = patch.oldContent ?? '';
    // The whole-file case: the patch's "after" IS the file. This is the case the
    // task describes, and the write below is then literally `oldContent`.
    if (text === patch.newContent) {
      text = before;
      continue;
    }
    const at = text.indexOf(patch.newContent);
    if (at === -1) {
      return { refused: 'The file no longer contains what the agent wrote' };
    }
    if (text.indexOf(patch.newContent, at + patch.newContent.length) !== -1) {
      return { refused: 'What the agent wrote appears twice, so reverting it is ambiguous' };
    }
    text = text.slice(0, at) + before + text.slice(at + patch.newContent.length);
  }
  return { content: text };
}

/** Did this run CREATE the file? Only then is deleting it the way to undo it. */
export function createdByThisRun(change: FileChange): boolean {
  return change.patches.length > 0 && change.patches[0].change === 'created';
}

/** Can `rejectFileChange` do anything at all with this one? */
export function rejectable(change: FileChange): boolean {
  if (change.review !== 'pending') return false;
  if (createdByThisRun(change)) return true;
  return (
    change.patches.length > 0 &&
    change.patches.every((patch) => !patch.truncated && patch.newContent !== null)
  );
}

function findChange(runId: string, path: string): FileChange | null {
  return useAgentStore.getState().runs[runId]?.changes.find((c) => c.path === path) ?? null;
}

/** Keep it — mark it reviewed and stop offering it. Touches no file, by design:
 *  the agent already wrote it, and Accept is the user saying they looked. */
export function acceptFileChange(runId: string, path: string): void {
  useAgentStore.getState().reviewChange(runId, path, 'accepted');
}

/** Every pending file of a run, at once. Answers how many it marked. */
export function acceptAllFileChanges(runId: string): number {
  const run = useAgentStore.getState().runs[runId];
  if (!run) return 0;
  const pending = run.changes.filter((change) => change.review === 'pending');
  for (const change of pending) acceptFileChange(runId, change.path);
  return pending.length;
}

/**
 * Put ONE file back the way it was, and leave every other file this turn wrote
 * exactly as it is.
 */
export function rejectFileChange(runId: string, path: string): void {
  const found = findChange(runId, path);
  if (!found || found.review !== 'pending') return;
  const change = found;

  const socket = useWorkspaceStore.getState().socket;
  if (!socket?.connected) {
    useAgentStore
      .getState()
      .reviewChange(runId, path, 'pending', 'Not connected to the workspace');
    return;
  }

  if (createdByThisRun(change)) {
    // No before to restore. `file:delete` is the inverse of a creation, and the
    // hub's `file:deleted` broadcast is what closes the tab and patches the
    // tree — the same path a person deleting it in the explorer takes.
    socket.emit(ClientEvents.FileDelete, { path });
    useAgentStore.getState().reviewChange(runId, path, 'rejected');
    return;
  }

  const open = useWorkspaceStore.getState().openFiles[path];
  if (open) {
    writeBack(runId, change, open.content);
    return;
  }

  // NOT OPEN, so nothing in this browser knows what is in it. `file:read` needs
  // no lock (the hub's `fileGate` checks workspace membership and nothing else),
  // and the reply for a file no tab has open is dropped by the store's own
  // handler — `setFileContent` is a no-op for an unknown path — so this listens
  // for it directly rather than opening a tab the user did not ask for.
  let settled = false;

  const onContent = (payload: FileContentPayload): void => {
    if (settled || payload?.path !== path || typeof payload.content !== 'string') return;
    settled = true;
    window.clearTimeout(timer);
    socket.off(ServerEvents.FileContent, onContent);
    writeBack(runId, change, payload.content);
  };

  const timer = window.setTimeout(() => {
    if (settled) return;
    settled = true;
    socket.off(ServerEvents.FileContent, onContent);
    useAgentStore
      .getState()
      .reviewChange(runId, path, 'pending', 'The workspace did not answer with the file');
  }, READ_TIMEOUT_MS);

  socket.on(ServerEvents.FileContent, onContent);
  socket.emit(ClientEvents.FileRead, { path });
}

/**
 * ONE `file:write`, and the open editor told about it.
 *
 * The write is the container's copy; `setFileContent` is the browser's. Both are
 * needed and neither is enough: `file:written` comes back with a revision and no
 * content, so a tab left to it alone would go on showing the agent's version of
 * a file that no longer has it.
 *
 * A DIRTY TAB IS NOT OVERWRITTEN — the same refusal `file-pulse.tsx` makes, for
 * the same reason: `setFileContent` clears the dirty flag, which is what lets
 * the editor's content-sync effect replace the model, and the model is the only
 * copy of unsaved work. The file on disk still goes back; the person keeps their
 * text and gets the banner.
 */
function writeBack(runId: string, change: FileChange, current: string): void {
  const store = useWorkspaceStore.getState();
  const socket = store.socket;
  if (!socket?.connected) {
    useAgentStore.getState().reviewChange(runId, change.path, 'pending', 'Not connected to the workspace');
    return;
  }

  const result = revertedContent(current, change);
  if ('refused' in result) {
    useAgentStore.getState().reviewChange(runId, change.path, 'pending', result.refused);
    return;
  }

  socket.emit(ClientEvents.FileWrite, { path: change.path, content: result.content });

  const open = store.openFiles[change.path];
  if (open) {
    if (open.dirty) useAgentStore.getState().markStale(change.path, runId);
    else store.setFileContent(change.path, result.content, open.revision);
  }

  useAgentStore.getState().reviewChange(runId, change.path, 'rejected');
}
