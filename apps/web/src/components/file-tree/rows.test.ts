/**
 * The explorer's keyboard model — T089.
 *
 * Every rule here is a table, because that is what these rules are. "ArrowLeft
 * on an expanded folder collapses it; on a collapsed folder or a file it goes
 * to the parent; at the root it does nothing" is three cases and a boundary,
 * and checking it by mounting a component and dispatching KeyboardEvents would
 * be slower to write, slower to run and worse at saying which case broke.
 */

import { describe, expect, it } from 'vitest';

import type { FileNode } from '@vessel/contract';

import {
  keyAction,
  rangeBetween,
  typeAheadTarget,
  visibleRows,
  sortNodes,
} from './rows';

const file = (path: string): FileNode => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  type: 'file',
});
const dir = (path: string, children: FileNode[] = []): FileNode => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  type: 'directory',
  children,
});

const TREE: FileNode[] = [
  dir('src', [file('src/app.ts'), dir('src/deep', [file('src/deep/inner.ts')])]),
  dir('styles', [file('styles/main.css')]),
  file('README.md'),
  file('server.js'),
];

const rowsWith = (...expanded: string[]) => visibleRows(TREE, new Set(expanded));
const pathsOf = (rows: ReturnType<typeof visibleRows>) => rows.map((r) => r.node.path);

describe('what is on screen', () => {
  it('shows only the children of expanded folders', () => {
    expect(pathsOf(rowsWith())).toEqual(['src', 'styles', 'README.md', 'server.js']);
    // Folders first inside `src` too, so `deep` comes before `app.ts`.
    expect(pathsOf(rowsWith('src'))).toEqual([
      'src',
      'src/deep',
      'src/app.ts',
      'styles',
      'README.md',
      'server.js',
    ]);
    expect(pathsOf(rowsWith('src', 'src/deep'))).toEqual([
      'src',
      'src/deep',
      'src/deep/inner.ts',
      'src/app.ts',
      'styles',
      'README.md',
      'server.js',
    ]);
  });

  it('carries the depth and the parent, which is what indent and ArrowLeft need', () => {
    const rows = rowsWith('src', 'src/deep');
    expect(rows.find((r) => r.node.path === 'src/deep/inner.ts')).toMatchObject({
      depth: 2,
      parent: 'src/deep',
    });
    expect(rows.find((r) => r.node.path === 'README.md')).toMatchObject({
      depth: 0,
      parent: null,
    });
  });

  it('sorts folders first, then alphabetically', () => {
    expect(sortNodes([file('b.ts'), dir('z'), file('a.ts'), dir('a')]).map((n) => n.path)).toEqual([
      'a',
      'z',
      'a.ts',
      'b.ts',
    ]);
  });
});

describe('up and down', () => {
  const rows = rowsWith('src');

  it('moves one visible row at a time and stops at the ends', () => {
    expect(keyAction('ArrowDown', rows, 'src', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'src/deep',
    });
    expect(keyAction('ArrowUp', rows, 'src/app.ts', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'src/deep',
    });
    expect(keyAction('ArrowUp', rows, 'src', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'src',
    });
    expect(keyAction('ArrowDown', rows, 'server.js', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'server.js',
    });
  });

  it('starts at the top when nothing has focus', () => {
    expect(keyAction('ArrowDown', rows, null, new Set())).toEqual({
      kind: 'focus',
      path: 'src',
    });
  });

  it('Home and End go to the ends', () => {
    expect(keyAction('Home', rows, 'styles', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'src',
    });
    expect(keyAction('End', rows, 'src', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'server.js',
    });
  });
});

describe('right, which is the tree’s shape', () => {
  it('expands a closed folder', () => {
    expect(keyAction('ArrowRight', rowsWith(), 'src', new Set())).toEqual({
      kind: 'expand',
      path: 'src',
    });
  });

  it('steps INTO an open one — its first row, which is a folder before a file', () => {
    expect(keyAction('ArrowRight', rowsWith('src'), 'src', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'src/deep',
    });
  });

  it('does nothing on a file', () => {
    expect(keyAction('ArrowRight', rowsWith(), 'README.md', new Set())).toEqual({
      kind: 'none',
    });
  });

  it('does nothing in an open but empty folder', () => {
    const empty = visibleRows([dir('empty')], new Set(['empty']));
    expect(keyAction('ArrowRight', empty, 'empty', new Set(['empty']))).toEqual({
      kind: 'none',
    });
  });
});

describe('left, which is the way out', () => {
  it('collapses an open folder', () => {
    expect(keyAction('ArrowLeft', rowsWith('src'), 'src', new Set(['src']))).toEqual({
      kind: 'collapse',
      path: 'src',
    });
  });

  it('climbs to the parent from a file', () => {
    expect(keyAction('ArrowLeft', rowsWith('src'), 'src/app.ts', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'src',
    });
  });

  it('climbs to the parent from a CLOSED folder, rather than doing nothing', () => {
    const rows = rowsWith('src');
    expect(keyAction('ArrowLeft', rows, 'src/deep', new Set(['src']))).toEqual({
      kind: 'focus',
      path: 'src',
    });
  });

  it('does nothing at the root', () => {
    expect(keyAction('ArrowLeft', rowsWith(), 'README.md', new Set())).toEqual({
      kind: 'none',
    });
  });
});

describe('the other keys', () => {
  const rows = rowsWith();

  it('Enter opens, F2 renames, Delete deletes', () => {
    expect(keyAction('Enter', rows, 'README.md', new Set())).toEqual({
      kind: 'open',
      path: 'README.md',
    });
    expect(keyAction('F2', rows, 'README.md', new Set())).toEqual({
      kind: 'rename',
      path: 'README.md',
    });
    expect(keyAction('Delete', rows, 'README.md', new Set())).toEqual({ kind: 'delete' });
  });

  it('does nothing at all with an empty tree', () => {
    expect(keyAction('ArrowDown', [], null, new Set())).toEqual({ kind: 'none' });
  });

  it('ignores keys it does not own', () => {
    expect(keyAction('PageDown', rows, 'src', new Set())).toEqual({ kind: 'none' });
  });
});

describe('type-ahead', () => {
  const rows = rowsWith('src'); // src, src/app.ts, src/deep, styles, README.md, server.js

  it('finds the next match AFTER the focused row, so a repeated letter walks', () => {
    expect(typeAheadTarget(rows, null, 's')).toBe('src');
    // From `src`, the next NAME starting with s is `styles` — `app.ts` and
    // `deep` are skipped, which is the whole point of searching by name.
    expect(typeAheadTarget(rows, 'src', 's')).toBe('styles');
    expect(typeAheadTarget(rows, 'styles', 's')).toBe('server.js');
  });

  it('is case-insensitive and matches on the NAME, not the path', () => {
    expect(typeAheadTarget(rows, null, 'r')).toBe('README.md');
    expect(typeAheadTarget(rows, null, 'READ')).toBe('README.md');
    // `src/app.ts` is matched by `a`, not by `src`.
    expect(typeAheadTarget(rows, null, 'a')).toBe('src/app.ts');
  });

  it('takes more than one character', () => {
    expect(typeAheadTarget(rows, null, 'se')).toBe('server.js');
    expect(typeAheadTarget(rows, null, 'st')).toBe('styles');
  });

  it('wraps around the end of the list', () => {
    expect(typeAheadTarget(rows, 'server.js', 's')).toBe('src');
  });

  it('answers nothing for a prefix nothing starts with', () => {
    expect(typeAheadTarget(rows, null, 'zzz')).toBeNull();
    expect(typeAheadTarget(rows, null, '')).toBeNull();
  });
});

describe('a shift-selection', () => {
  const rows = rowsWith('src');

  it('is every VISIBLE row between the two, inclusive, in either direction', () => {
    expect(rangeBetween(rows, 'src/app.ts', 'styles')).toEqual(['src/app.ts', 'styles']);
    expect(rangeBetween(rows, 'styles', 'src/app.ts')).toEqual(['src/app.ts', 'styles']);
    expect(rangeBetween(rows, 'src', 'src/app.ts')).toEqual([
      'src',
      'src/deep',
      'src/app.ts',
    ]);
  });

  it('does not reach into a collapsed folder', () => {
    // `src/deep/inner.ts` is not on screen, so it is not in the range even
    // though it lies between the two in the TREE.
    expect(rangeBetween(rows, 'src', 'styles')).not.toContain('src/deep/inner.ts');
  });

  it('falls back to the target when the anchor is gone', () => {
    expect(rangeBetween(rows, 'deleted.ts', 'styles')).toEqual(['styles']);
  });
});
