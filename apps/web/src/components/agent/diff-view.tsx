/**
 * A unified diff, on a 260-pixel panel.
 *
 * NO DIFF LIBRARY, AND NO MONACO DIFF EDITOR. Both were considered and both are
 * the wrong shape here.
 *
 * A library (`diff`, `jsdiff`) would COMPUTE a diff we have already been given.
 * `docs/specs/stream-contract.md` § 6.6 is explicit that `unifiedDiff` is always
 * present on a `file_patch` and is "the field to render" — the API builds it
 * host-side from the tool call's own arguments, bounded at `MAX_PATCH_CHARS`,
 * because an unbounded one would arrive corrupted rather than large. Recomputing
 * it in the browser from `oldContent`/`newContent` would additionally be WRONG
 * for the common case: those two are the `edit` tool's `oldString`/`newString`,
 * which are a FRAGMENT of the file rather than the whole of it (see
 * `file-revert.ts`). There is nothing to compute. There is a diff to read.
 *
 * There is also a hard constraint underneath the taste: the web container
 * installs its `node_modules` at image build time and hot-reloads only
 * `apps/web/src`, so a new dependency is an image rebuild on a build host shared
 * with other agents. A parser is forty lines.
 *
 * Monaco's diff editor is the better EXPANDED view and is not cheap here. It
 * wants two models, a mounted editor and a width; the panel is 260 pixels, the
 * `oldContent` we hold is a fragment rather than a file, and mounting a second
 * Monaco instance per changed file inside a scrolling transcript is a cost paid
 * on every turn for a view most people glance at. Recorded as the thing to do
 * when the diff moves into the editor area, which is where it belongs.
 */

'use client';

import { cn } from '@/lib/utils';

export type DiffLineKind = 'add' | 'remove' | 'context' | 'hunk' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  /** The line WITHOUT its marker column, ready to render. */
  text: string;
}

/**
 * A unified diff, split into rendered lines.
 *
 * `---`/`+++` are META rather than remove/add, and getting that backwards is the
 * classic bug in a hand-rolled diff renderer: the file header would render as a
 * three-character deletion and an addition at the top of every patch. The `\`
 * marker ("\ No newline at end of file") is meta for the same reason, and the
 * `… patch truncated` sentinel the API appends when it cuts at `MAX_PATCH_CHARS`
 * is meta because it is prose rather than content.
 *
 * An empty diff answers an empty list, which the caller renders as "no textual
 * change" rather than as an empty box.
 */
export function parseUnifiedDiff(diff: string): DiffLine[] {
  if (!diff) return [];
  const out: DiffLine[] = [];
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('--- ') || raw.startsWith('+++ ') || raw.startsWith('diff --git')) {
      out.push({ kind: 'meta', text: raw });
      continue;
    }
    if (raw.startsWith('@@')) {
      out.push({ kind: 'hunk', text: raw });
      continue;
    }
    if (raw.startsWith('\\') || raw.startsWith('…')) {
      out.push({ kind: 'meta', text: raw });
      continue;
    }
    if (raw.startsWith('+')) {
      out.push({ kind: 'add', text: raw.slice(1) });
      continue;
    }
    if (raw.startsWith('-')) {
      out.push({ kind: 'remove', text: raw.slice(1) });
      continue;
    }
    out.push({ kind: 'context', text: raw.startsWith(' ') ? raw.slice(1) : raw });
  }
  // A trailing newline in the diff produces one empty context line that is not
  // a line of the file.
  if (out.length && out[out.length - 1].kind === 'context' && out[out.length - 1].text === '') {
    out.pop();
  }
  return out;
}

const MARKER: Record<DiffLineKind, string> = {
  add: '+',
  remove: '-',
  context: ' ',
  hunk: '',
  meta: '',
};

/**
 * How much of a patch is rendered before it is cut.
 *
 * The API already bounds the diff at 24 KB, which is a limit about a Redis
 * buffer and a 64 KB database row rather than about a person. Six hundred lines
 * of monospace at 12px is already far more than anybody reads in a side bar, and
 * a 24 KB patch is thousands of DOM nodes inside a scrolling transcript that
 * re-renders on every frame of a live turn.
 */
const MAX_RENDERED_LINES = 600;

export function DiffView({ diff }: { diff: string }) {
  const lines = parseUnifiedDiff(diff);
  if (lines.length === 0) {
    return (
      <p data-testid="agent-diff-empty" className="px-2 py-1 text-[0.6875rem] text-vessel-muted">
        No textual diff was carried for this change.
      </p>
    );
  }

  const shown = lines.slice(0, MAX_RENDERED_LINES);
  const cut = lines.length - shown.length;

  return (
    <div
      data-testid="agent-diff"
      data-lines={lines.length}
      // A grid, so every line is as wide as the longest one and a tinted line
      // keeps its tint when the patch is scrolled sideways.
      className="grid max-h-64 overflow-auto bg-vessel-bg py-1 font-mono text-xs leading-[1.5]"
    >
      {shown.map((line, index) => (
        <div
          // The index IS the identity: a diff is a fixed sequence of lines that
          // is replaced wholesale when the patch changes, never spliced.
          key={index}
          data-testid="agent-diff-line"
          data-kind={line.kind}
          className={cn(
            'whitespace-pre px-2',
            line.kind === 'add' && 'bg-vessel-ok/10 text-vessel-ok',
            line.kind === 'remove' && 'bg-vessel-danger/10 text-vessel-danger',
            line.kind === 'hunk' && 'bg-vessel-text/[0.06] text-vessel-muted',
            line.kind === 'meta' && 'text-vessel-muted',
            line.kind === 'context' && 'text-vessel-dim',
          )}
        >
          <span aria-hidden="true" className="select-none">
            {MARKER[line.kind]}
          </span>
          {line.text}
        </div>
      ))}
      {cut > 0 && (
        <div className="px-2 py-0.5 text-vessel-muted">… {cut} more lines</div>
      )}
    </div>
  );
}
