// file-patch.ts — a file change as a patch, built from what the tool call
// already told us.
//
// WHY HOST-SIDE AND NOT FROM THE AGENT. opencode has a real diff endpoint —
// `GET /session/:id/diff` returns `{ file, patch, additions, deletions, status }`
// per file — and T099 uses it for undo/redo, where the change has already
// happened and there is nothing else to read it from. It is the wrong source
// DURING a turn: it is per-session or per-message, not per tool call, so
// answering "what did this edit change" would mean an HTTP round trip after
// every write, returning every file the message touched, to find the one we
// already have both halves of.
//
// Because we do have both halves. An `edit` call's arguments ARE the patch:
// `{ filePath, oldString, newString }` is a before, an after and a path, sitting
// in the same event the `file_write` frame is derived from. A `write` call
// carries `{ filePath, content }` — the after, with no before, which is exactly
// right because a whole-file write is usually a creation.
//
// SIZE IS THE REASON THIS IS A SEPARATE EVENT. `stream-map.ts` truncates every
// tool input at 300 characters per key for precisely one reason recorded there:
// the `write` tool's input is the whole file, and forwarding it verbatim would
// put a copy of every generated file into the Redis replay buffer and into
// `generation_events`, whose rows truncate at 64KB — so the large ones would
// arrive corrupted rather than large. That limit has not moved. `file_patch`
// carries a BOUNDED diff (`MAX_PATCH_CHARS`) and says `truncated: true` when it
// cut, so a client renders what it has and fetches the file for the rest.

/** Ceiling on the unified diff a frame carries. Well under the 64KB row cap. */
export const MAX_PATCH_CHARS = 24_000;

/** Ceiling on a side of the change carried verbatim as `oldContent`/`newContent`. */
export const MAX_PATCH_CONTENT_CHARS = 12_000;

/**
 * Above this many lines on either side, the LCS table is not worth building.
 *
 * The table is O(old × new) cells, so 4,000 × 4,000 is sixteen million — enough
 * to stall the event loop the whole turn is streaming through. A file that big
 * gets a whole-file replacement hunk instead: less precise, still correct, and
 * it cannot make the driver the slow part of a run.
 */
export const MAX_DIFF_LINES = 4_000;

/** Lines of unchanged context on each side of a hunk. `diff -u`'s default. */
const CONTEXT_LINES = 3;

export interface FilePatch {
  path: string;
  unifiedDiff: string;
  oldContent?: string;
  newContent?: string;
  additions: number;
  deletions: number;
  change: 'created' | 'modified' | 'deleted';
  truncated?: boolean;
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  // A trailing newline yields a final '' that is not a line. Dropping it keeps
  // the counts honest: "one line, newline-terminated" is one line, not two.
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Longest common subsequence of two line arrays, as a list of edit ops.
 *
 * Classic O(n·m) table. Bounded by `MAX_DIFF_LINES` at the caller.
 */
function diffLines(
  oldLines: string[],
  newLines: string[],
): { op: ' ' | '-' | '+'; text: string }[] {
  const n = oldLines.length;
  const m = newLines.length;
  // lcs[i][j] = length of the LCS of oldLines[i..] and newLines[j..]
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        oldLines[i] === newLines[j]
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: { op: ' ' | '-' | '+'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ op: ' ', text: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ op: '-', text: oldLines[i]! });
      i += 1;
    } else {
      ops.push({ op: '+', text: newLines[j]! });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ op: '-', text: oldLines[i]! });
    i += 1;
  }
  while (j < m) {
    ops.push({ op: '+', text: newLines[j]! });
    j += 1;
  }
  return ops;
}

/** Group the op list into `@@` hunks with `CONTEXT_LINES` either side. */
function renderHunks(ops: { op: ' ' | '-' | '+'; text: string }[]): string[] {
  const changed = ops.map((o) => o.op !== ' ');
  const keep = new Array<boolean>(ops.length).fill(false);
  for (let k = 0; k < ops.length; k += 1) {
    if (!changed[k]) continue;
    for (let d = -CONTEXT_LINES; d <= CONTEXT_LINES; d += 1) {
      const idx = k + d;
      if (idx >= 0 && idx < ops.length) keep[idx] = true;
    }
  }

  const out: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  let k = 0;
  while (k < ops.length) {
    if (!keep[k]) {
      if (ops[k]!.op !== '+') oldLine += 1;
      if (ops[k]!.op !== '-') newLine += 1;
      k += 1;
      continue;
    }
    const startOld = oldLine;
    const startNew = newLine;
    const body: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    while (k < ops.length && keep[k]) {
      const { op, text } = ops[k]!;
      body.push(`${op}${text}`);
      if (op !== '+') {
        oldLine += 1;
        oldCount += 1;
      }
      if (op !== '-') {
        newLine += 1;
        newCount += 1;
      }
      k += 1;
    }
    out.push(
      `@@ -${oldCount === 0 ? startOld - 1 : startOld},${oldCount} ` +
        `+${newCount === 0 ? startNew - 1 : startNew},${newCount} @@`,
      ...body,
    );
  }
  return out;
}

/**
 * A unified diff of two strings, with the `---`/`+++` header a patch tool wants.
 *
 * Returns an empty string when nothing changed, which the caller reads as "there
 * is no patch to emit" rather than "here is an empty patch".
 */
export function buildUnifiedDiff(path: string, oldText: string, newText: string): string {
  if (oldText === newText) return '';
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  const header = `--- a/${path}\n+++ b/${path}`;
  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES) {
    // Too big to align line by line. Say what happened in the coarsest honest
    // form — the whole file, out and in — rather than guessing at hunks.
    return (
      `${header}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n` +
      `${oldLines.map((l) => `-${l}`).join('\n')}\n${newLines.map((l) => `+${l}`).join('\n')}`
    );
  }
  const hunks = renderHunks(diffLines(oldLines, newLines));
  if (hunks.length === 0) return '';
  return `${header}\n${hunks.join('\n')}`;
}

function countLines(diff: string, prefix: '+' | '-'): number {
  let n = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith(prefix) && !line.startsWith(`${prefix}${prefix}${prefix}`)) n += 1;
  }
  return n;
}

function clip(text: string): { value: string; clipped: boolean } {
  return text.length > MAX_PATCH_CONTENT_CHARS
    ? { value: text.slice(0, MAX_PATCH_CONTENT_CHARS), clipped: true }
    : { value: text, clipped: false };
}

/**
 * Build the patch for one completed write-tool call, or null when its arguments
 * do not describe a change we can express.
 *
 * The two shapes that matter, both from opencode's own tool schemas:
 *   `edit`  — `{ filePath, oldString, newString }`. A real before and after.
 *   `write` — `{ filePath, content }`. The after only; treated as a creation,
 *             because that is what a whole-file write of a file the model did
 *             not first read almost always is. Getting `change` wrong here
 *             costs a label in a UI, and reading the file back to be sure would
 *             cost an HTTP round trip per write.
 *
 * A `patch`/`multiedit` call is deliberately NOT reconstructed: its arguments are
 * a list of edits against content we do not have, and a wrong patch is worse
 * than none. Those files still get their `file_write`.
 */
export function buildFilePatch(
  toolName: string,
  input: Record<string, unknown>,
  path: string,
): FilePatch | null {
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

  if (toolName === 'edit') {
    const oldText = str(input['oldString']);
    const newText = str(input['newString']);
    if (oldText === undefined || newText === undefined) return null;
    // The tool's strings are a FRAGMENT of the file, not the whole of it, so the
    // hunk header's line numbers are relative to the fragment. That is stated
    // rather than faked: inventing absolute positions would need the file, and
    // the fragment is what tells a reader what changed.
    const unifiedDiff = buildUnifiedDiff(path, oldText, newText);
    if (!unifiedDiff) return null;
    const oldClip = clip(oldText);
    const newClip = clip(newText);
    const bounded =
      unifiedDiff.length > MAX_PATCH_CHARS
        ? `${unifiedDiff.slice(0, MAX_PATCH_CHARS)}\n… patch truncated`
        : unifiedDiff;
    return {
      path,
      unifiedDiff: bounded,
      oldContent: oldClip.value,
      newContent: newClip.value,
      additions: countLines(unifiedDiff, '+'),
      deletions: countLines(unifiedDiff, '-'),
      change: 'modified',
      ...(bounded !== unifiedDiff || oldClip.clipped || newClip.clipped
        ? { truncated: true }
        : {}),
    };
  }

  if (toolName === 'write') {
    const content = str(input['content']);
    if (content === undefined) return null;
    const unifiedDiff = buildUnifiedDiff(path, '', content);
    if (!unifiedDiff) return null;
    const newClip = clip(content);
    const bounded =
      unifiedDiff.length > MAX_PATCH_CHARS
        ? `${unifiedDiff.slice(0, MAX_PATCH_CHARS)}\n… patch truncated`
        : unifiedDiff;
    return {
      path,
      unifiedDiff: bounded,
      newContent: newClip.value,
      additions: countLines(unifiedDiff, '+'),
      deletions: 0,
      change: 'created',
      ...(bounded !== unifiedDiff || newClip.clipped ? { truncated: true } : {}),
    };
  }

  return null;
}

/**
 * One entry of opencode's `GET /session/:id/diff` response, turned into the same
 * shape. Used by undo/redo, where the change is already on disk and the agent's
 * own snapshot diff is the only source that knows what moved.
 */
export function filePatchFromSnapshot(entry: {
  file?: string | undefined;
  patch?: string | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
  status?: string | undefined;
}): FilePatch | null {
  const path = entry.file;
  if (!path) return null;
  const raw = entry.patch ?? '';
  const truncated = raw.length > MAX_PATCH_CHARS;
  const change =
    entry.status === 'added' ? 'created' : entry.status === 'deleted' ? 'deleted' : 'modified';
  return {
    path,
    unifiedDiff: truncated ? `${raw.slice(0, MAX_PATCH_CHARS)}\n… patch truncated` : raw,
    additions: entry.additions ?? countLines(raw, '+'),
    deletions: entry.deletions ?? countLines(raw, '-'),
    change,
    ...(truncated ? { truncated: true } : {}),
  };
}
