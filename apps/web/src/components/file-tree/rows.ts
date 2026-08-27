/**
 * The explorer's keyboard model, as data.
 *
 * A tree that can be driven from the keyboard has two parts: the list of rows
 * that are actually on screen, and the rule that says where a key sends you.
 * Both are pure functions here, taking the tree and the expanded set and
 * returning a row list or an ACTION — because "ArrowLeft on an expanded folder
 * collapses it, and on a collapsed one goes to its parent" is a claim you want
 * to test with a table, not by mounting a component and dispatching a KeyboardEvent.
 *
 * The row list is the other half of that: arrow keys move through what is
 * VISIBLE, not through the tree. A collapsed folder's children are not one
 * ArrowDown away, they are not anywhere, and flattening on every render against
 * the expanded set is what makes that automatic.
 */

import type { FileNode } from '@vessel/contract';

export interface TreeRow {
  node: FileNode;
  /** 0 for a root-level entry. Drives the indent and `aria-level`. */
  depth: number;
  /** The path of the containing directory, or null at the root. */
  parent: string | null;
}

/** Folders first, then alphabetical — the order every file explorer uses. */
export function sortNodes(nodes: readonly FileNode[]): FileNode[] {
  return [...nodes].sort((a, b) => {
    if (a.type === 'directory' && b.type !== 'directory') return -1;
    if (a.type !== 'directory' && b.type === 'directory') return 1;
    return a.name.localeCompare(b.name);
  });
}

/** Every row a user can see, top to bottom. */
export function visibleRows(
  nodes: readonly FileNode[],
  expanded: ReadonlySet<string>,
): TreeRow[] {
  const rows: TreeRow[] = [];

  const walk = (level: readonly FileNode[], depth: number, parent: string | null) => {
    for (const node of sortNodes(level)) {
      rows.push({ node, depth, parent });
      if (node.type === 'directory' && expanded.has(node.path) && node.children) {
        walk(node.children, depth + 1, node.path);
      }
    }
  };

  walk(nodes, 0, null);
  return rows;
}

export type TreeAction =
  | { kind: 'none' }
  | { kind: 'focus'; path: string }
  | { kind: 'expand'; path: string }
  | { kind: 'collapse'; path: string }
  | { kind: 'open'; path: string }
  | { kind: 'rename'; path: string }
  | { kind: 'delete' };

/**
 * What a key does.
 *
 * ArrowRight and ArrowLeft are the two that carry the tree's shape: right
 * expands a closed folder and descends into an open one, left collapses an open
 * folder and climbs out of anything else. On a FILE, right does nothing and left
 * goes to the parent — which is how you get out of a directory you have just
 * read without reaching for the mouse.
 */
export function keyAction(
  key: string,
  rows: readonly TreeRow[],
  focused: string | null,
  expanded: ReadonlySet<string>,
): TreeAction {
  if (rows.length === 0) return { kind: 'none' };

  const index = focused ? rows.findIndex((r) => r.node.path === focused) : -1;
  const row = index === -1 ? undefined : rows[index];

  switch (key) {
    case 'ArrowDown': {
      const next = index === -1 ? 0 : Math.min(index + 1, rows.length - 1);
      return { kind: 'focus', path: rows[next].node.path };
    }
    case 'ArrowUp': {
      const next = index <= 0 ? 0 : index - 1;
      return { kind: 'focus', path: rows[next].node.path };
    }
    case 'Home':
      return { kind: 'focus', path: rows[0].node.path };
    case 'End':
      return { kind: 'focus', path: rows[rows.length - 1].node.path };

    case 'ArrowRight': {
      if (!row) return { kind: 'focus', path: rows[0].node.path };
      if (row.node.type !== 'directory') return { kind: 'none' };
      if (!expanded.has(row.node.path)) return { kind: 'expand', path: row.node.path };
      // Already open: step into it, if it has anything in it.
      const child = rows[index + 1];
      return child && child.parent === row.node.path
        ? { kind: 'focus', path: child.node.path }
        : { kind: 'none' };
    }

    case 'ArrowLeft': {
      if (!row) return { kind: 'none' };
      if (row.node.type === 'directory' && expanded.has(row.node.path)) {
        return { kind: 'collapse', path: row.node.path };
      }
      return row.parent ? { kind: 'focus', path: row.parent } : { kind: 'none' };
    }

    case 'Enter':
      return row ? { kind: 'open', path: row.node.path } : { kind: 'none' };

    case 'F2':
      return row ? { kind: 'rename', path: row.node.path } : { kind: 'none' };

    case 'Delete':
      return row ? { kind: 'delete' } : { kind: 'none' };

    default:
      return { kind: 'none' };
  }
}

/** How long a type-ahead buffer survives without another keystroke. */
export const TYPE_AHEAD_TIMEOUT_MS = 800;

/**
 * The first row after the current one whose name starts with `prefix`, wrapping.
 *
 * Searching from the row AFTER the focused one is what makes pressing `s` twice
 * walk through `src`, `styles`, `server` rather than sticking on the first — and
 * the wrap is what makes the third press come back to `src`. A single repeated
 * character is deliberately NOT special-cased into "cycle": the buffer handles
 * it, because `ss` matches nothing and the buffer resets on the timeout.
 */
export function typeAheadTarget(
  rows: readonly TreeRow[],
  focused: string | null,
  prefix: string,
): string | null {
  if (!prefix) return null;
  const needle = prefix.toLowerCase();
  const from = focused ? rows.findIndex((r) => r.node.path === focused) : -1;

  for (let step = 1; step <= rows.length; step += 1) {
    const row = rows[(from + step + rows.length) % rows.length];
    if (row.node.name.toLowerCase().startsWith(needle)) return row.node.path;
  }
  return null;
}

/**
 * Every row between two paths, inclusive — a shift-click's range.
 *
 * It is a range over the VISIBLE rows, not over the tree, which is the only
 * definition that matches what the user sees themselves selecting.
 */
export function rangeBetween(
  rows: readonly TreeRow[],
  anchor: string,
  target: string,
): string[] {
  const a = rows.findIndex((r) => r.node.path === anchor);
  const b = rows.findIndex((r) => r.node.path === target);
  if (a === -1 || b === -1) return [target];
  const [from, to] = a <= b ? [a, b] : [b, a];
  return rows.slice(from, to + 1).map((r) => r.node.path);
}
