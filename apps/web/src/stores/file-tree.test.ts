/**
 * The file tree, patched rather than refetched — T089.
 *
 * The explorer used to answer every `file:created`, `file:deleted` and
 * `file:renamed` broadcast with `socket.emit('file:tree', {})`: a complete
 * re-listing of the container's filesystem, per event, for every connected
 * client, behind a capped `docker exec` scan. These are the functions that
 * replace it, and what they have to get right is not the happy path — it is the
 * three cases where a patch can silently lose a file:
 *
 *   · a create whose parent directory this client has never heard of;
 *   · a delete of a directory, which takes a subtree with it;
 *   · a rename, which is a remove and an insert of a REBASED subtree — every
 *     descendant's path and name move with the root.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import type { FileNode } from '@vessel/contract';

import { useWorkspaceStore } from './workspace';

const s = () => useWorkspaceStore.getState();

const file = (path: string, size = 10): FileNode => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  type: 'file',
  size,
});

const dir = (path: string, children: FileNode[] = []): FileNode => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  type: 'directory',
  children,
});

/** Every path in the tree, depth-first, for a compact assertion. */
function paths(nodes: readonly FileNode[]): string[] {
  const out: string[] = [];
  const walk = (level: readonly FileNode[]) => {
    for (const node of level) {
      out.push(node.path);
      if (node.children) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function seed() {
  s().setFileTree('/workspace', [
    dir('src', [file('src/app.ts'), file('src/util.js')]),
    dir('styles', [file('styles/main.css')]),
    file('README.md'),
  ]);
}

beforeEach(() => useWorkspaceStore.getState().reset());

describe('loading', () => {
  it('takes the root, the nodes and the truncation flag', () => {
    s().setFileTree('/workspace', [file('a.ts')], true);
    expect(s().treeRoot).toBe('/workspace');
    expect(s().treeLoaded).toBe(true);
    expect(s().treeTruncated).toBe(true);
    expect(paths(s().fileTree)).toEqual(['a.ts']);
  });

  it('ignores a patch that arrives before the tree does', () => {
    // A broadcast can beat the reply to `file:tree`. Inserting into an empty
    // tree would build a phantom tree of only the files that were touched.
    const before = s().fileTree;
    s().applyFileCreated('src/late.ts', 'file');
    expect(s().fileTree).toBe(before);
    expect(s().treeLoaded).toBe(false);
  });
});

describe('a file appears', () => {
  it('lands in its directory, folders first then alphabetical', () => {
    seed();
    s().applyFileCreated('src/aaa.ts', 'file', 3);

    const src = s().fileTree.find((n) => n.path === 'src')!;
    expect(src.children!.map((n) => n.path)).toEqual([
      'src/aaa.ts',
      'src/app.ts',
      'src/util.js',
    ]);
    expect(src.children!.find((n) => n.path === 'src/aaa.ts')!.size).toBe(3);
  });

  it('lands at the root, after the directories', () => {
    seed();
    s().applyFileCreated('LICENSE', 'file');
    expect(paths(s().fileTree)[0]).toBe('src');
    expect(s().fileTree.map((n) => n.path)).toEqual([
      'src',
      'styles',
      'LICENSE',
      'README.md',
    ]);
  });

  it('creates the directories it needs when it has never heard of them', () => {
    seed();
    // Another user made `src/a/b` and the file in one operation; this client
    // was told about the FILE. Dropping it because the parent is unknown loses
    // it until the next full refresh.
    s().applyFileCreated('src/deep/nested/thing.ts', 'file');

    expect(paths(s().fileTree)).toContain('src/deep');
    expect(paths(s().fileTree)).toContain('src/deep/nested');
    expect(paths(s().fileTree)).toContain('src/deep/nested/thing.ts');
    const deep = s().fileTree.find((n) => n.path === 'src')!.children!
      .find((n) => n.path === 'src/deep')!;
    expect(deep.type).toBe('directory');
  });

  it('is idempotent — the same broadcast twice is one file', () => {
    seed();
    s().applyFileCreated('src/new.ts', 'file');
    const after = s().fileTree;
    s().applyFileCreated('src/new.ts', 'file');
    expect(s().fileTree).toBe(after);
  });

  it('adds a directory with an empty children list, so it can be expanded', () => {
    seed();
    s().applyFileCreated('src/components', 'directory');
    const node = s().fileTree
      .find((n) => n.path === 'src')!
      .children!.find((n) => n.path === 'src/components')!;
    expect(node.type).toBe('directory');
    expect(node.children).toEqual([]);
  });
});

describe('a file goes', () => {
  it('is removed from its directory', () => {
    seed();
    s().applyFileDeleted('src/util.js');
    expect(paths(s().fileTree)).not.toContain('src/util.js');
    expect(paths(s().fileTree)).toContain('src/app.ts');
  });

  it('takes its whole subtree with it when it is a directory', () => {
    seed();
    s().applyFileDeleted('src');
    expect(paths(s().fileTree)).toEqual(['styles', 'styles/main.css', 'README.md']);
  });

  it('returns the SAME array for a path it does not hold', () => {
    seed();
    const before = s().fileTree;
    s().applyFileDeleted('nowhere/at/all.ts');
    // Identity, not equality: a new array would re-render the explorer for a
    // broadcast about a file this client has never listed.
    expect(s().fileTree).toBe(before);
  });
});

describe('a file moves', () => {
  it('changes its path and its name', () => {
    seed();
    s().applyFileRenamed('src/app.ts', 'src/main.ts');

    const src = s().fileTree.find((n) => n.path === 'src')!;
    const moved = src.children!.find((n) => n.path === 'src/main.ts')!;
    expect(moved.name).toBe('main.ts');
    expect(paths(s().fileTree)).not.toContain('src/app.ts');
  });

  it('moves to a different directory', () => {
    seed();
    s().applyFileRenamed('src/util.js', 'styles/util.js');

    expect(paths(s().fileTree)).not.toContain('src/util.js');
    const styles = s().fileTree.find((n) => n.path === 'styles')!;
    expect(styles.children!.map((n) => n.path)).toEqual([
      'styles/main.css',
      'styles/util.js',
    ]);
  });

  it('REBASES the whole subtree of a renamed directory', () => {
    s().setFileTree('/workspace', [
      dir('src', [dir('src/old', [file('src/old/a.ts'), dir('src/old/deep', [file('src/old/deep/b.ts')])])]),
    ]);

    s().applyFileRenamed('src/old', 'src/new');

    const all = paths(s().fileTree);
    expect(all).toEqual([
      'src',
      'src/new',
      'src/new/a.ts',
      'src/new/deep',
      'src/new/deep/b.ts',
    ]);
    // The names follow the paths — a relabel of the root alone would leave
    // `src/new/deep` called `deep` with children still claiming `src/old/…`.
    const deep = s().fileTree[0].children![0].children!.find(
      (n) => n.path === 'src/new/deep',
    )!;
    expect(deep.name).toBe('deep');
    expect(deep.children![0].path).toBe('src/new/deep/b.ts');
  });

  it('moves a directory out to the root', () => {
    seed();
    s().applyFileRenamed('src', 'source');
    expect(paths(s().fileTree)).toEqual([
      'source',
      'source/app.ts',
      'source/util.js',
      'styles',
      'styles/main.css',
      'README.md',
    ]);
  });

  it('ignores a rename of something it does not hold', () => {
    seed();
    const before = s().fileTree;
    s().applyFileRenamed('nowhere.ts', 'somewhere.ts');
    expect(s().fileTree).toBe(before);
  });
});

describe('ten events, one tree', () => {
  it('applies a whole generation’s worth of writes without a refetch', () => {
    seed();
    for (let i = 0; i < 10; i += 1) {
      s().applyFileCreated(`src/generated/file-${i}.ts`, 'file', i);
    }
    const generated = s().fileTree
      .find((n) => n.path === 'src')!
      .children!.find((n) => n.path === 'src/generated')!;
    expect(generated.children!.map((n) => n.name)).toEqual([
      'file-0.ts',
      'file-1.ts',
      'file-2.ts',
      'file-3.ts',
      'file-4.ts',
      'file-5.ts',
      'file-6.ts',
      'file-7.ts',
      'file-8.ts',
      'file-9.ts',
    ]);
  });
});
