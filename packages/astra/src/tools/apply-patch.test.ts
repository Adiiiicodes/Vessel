import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeHarness } from './__fixtures__/testkit.js';
import { applyPatchTool } from './apply-patch.js';
import { deriveNewContents, parsePatch } from './patch.js';

const patch = (...body: string[]): string => ['*** Begin Patch', ...body, '*** End Patch'].join('\n');

describe('parsePatch', () => {
  it('parses add, delete and update hunks with moves and context (the "*** End of File" line ends the chunk but never sets the flag)', () => {
    const { hunks } = parsePatch(
      patch(
        '*** Add File: new.txt',
        '+one',
        '+two',
        '*** Delete File: old.txt',
        '*** Update File: a.ts',
        '*** Move to: b.ts',
        '@@ function f',
        ' keep',
        '-gone',
        '+added',
        '*** End of File',
      ),
    );
    expect(hunks).toEqual([
      { type: 'add', path: 'new.txt', contents: 'one\ntwo' },
      { type: 'delete', path: 'old.txt' },
      {
        type: 'update',
        path: 'a.ts',
        movePath: 'b.ts',
        chunks: [{ oldLines: ['keep', 'gone'], newLines: ['keep', 'added'], changeContext: 'function f' }],
      },
    ]);
  });

  it('unwraps a shell heredoc', () => {
    const text = `cat <<'EOF'\n${patch('*** Delete File: x')}\nEOF`;
    expect(parsePatch(text).hunks).toEqual([{ type: 'delete', path: 'x' }]);
  });

  it('requires the Begin/End markers in order', () => {
    expect(() => parsePatch('*** Delete File: x')).toThrow('Invalid patch format: missing Begin/End markers');
    expect(() => parsePatch('*** End Patch\n*** Begin Patch')).toThrow('Invalid patch format: missing Begin/End markers');
  });

  it('ignores lines it does not understand between hunks', () => {
    expect(parsePatch(patch('noise', '*** Delete File: x', 'more noise')).hunks).toHaveLength(1);
  });
});

describe('deriveNewContents (seekSequence passes)', () => {
  const apply = (original: string, oldLines: string[], newLines: string[]): string =>
    deriveNewContents('f.txt', [{ oldLines, newLines }], original).content;

  it('exact match', () => {
    expect(apply('a\nb\nc\n', ['b'], ['B'])).toBe('a\nB\nc\n');
  });

  it('ignores trailing whitespace, then surrounding whitespace', () => {
    expect(apply('a  \n  b\nc\n', ['a'], ['A'])).toBe('A\n  b\nc\n');
    expect(apply('a\n   b   \nc\n', ['b'], ['B'])).toBe('a\nB\nc\n');
  });

  it('folds typographic punctuation', () => {
    expect(apply('say “hi” — now\n', ['say "hi" - now'], ['done'])).toBe('done\n');
  });

  it('always ends with a newline and keeps a BOM', () => {
    expect(apply('a\nb', ['b'], ['c'])).toBe('a\nc\n');
    expect(deriveNewContents('f', [{ oldLines: ['a'], newLines: ['z'] }], '﻿a\n')).toEqual({ content: 'z\n', bom: true });
  });

  it('a pure addition appends at the end', () => {
    expect(apply('a\nb\n', [], ['tail'])).toBe('a\nb\ntail\n');
  });

  it('uses @@ context to skip earlier occurrences', () => {
    const out = deriveNewContents(
      'f',
      [{ oldLines: ['x'], newLines: ['y'], changeContext: 'second' }],
      'x\nfirst\nx\nsecond\nx\n',
    ).content;
    expect(out).toBe('x\nfirst\nx\nsecond\ny\n');
  });

  it('end-of-file anchors prefer the last occurrence', () => {
    const out = deriveNewContents('f', [{ oldLines: ['x'], newLines: ['y'], isEndOfFile: true }], 'x\nm\nx\n').content;
    expect(out).toBe('x\nm\ny\n');
  });

  it('retries without a trailing blank line', () => {
    expect(apply('a\nb\n', ['a', 'b', ''], ['A', 'B', ''])).toBe('A\nB\n');
  });

  it('fails with the context or the expected lines in the message', () => {
    expect(() => deriveNewContents('f.txt', [{ oldLines: ['x'], newLines: ['y'], changeContext: 'nope' }], 'x\n')).toThrow(
      "Failed to find context 'nope' in f.txt",
    );
    expect(() => apply('a\n', ['zzz', 'qqq'], [])).toThrow('Failed to find expected lines in f.txt:\nzzz\nqqq');
  });

  it('matches chunks sequentially: a later chunk only searches after the previous match', () => {
    const chunks = [
      { oldLines: ['a'], newLines: ['A1', 'A2'] },
      { oldLines: ['c'], newLines: ['C'] },
    ];
    expect(deriveNewContents('f', chunks, 'a\nb\nc\n').content).toBe('A1\nA2\nb\nC\n');
    expect(() => deriveNewContents('f', [...chunks].reverse(), 'a\nb\nc\n')).toThrow(/Failed to find expected lines/);
  });
});

describe('apply_patch tool', () => {
  const run = (h: ReturnType<typeof makeHarness>, text: string): ReturnType<typeof applyPatchTool.run> =>
    applyPatchTool.run({ patchText: text }, h.ctx);

  it('adds, updates, moves and deletes in one call and summarises them', async () => {
    const h = makeHarness();
    await writeFile(path.join(h.dir, 'u.txt'), 'one\ntwo\nthree\n');
    await writeFile(path.join(h.dir, 'm.txt'), 'move me\n');
    await writeFile(path.join(h.dir, 'd.txt'), 'bye\n');
    const result = await run(
      h,
      patch(
        '*** Add File: sub/new.txt',
        '+hello',
        '*** Update File: u.txt',
        '@@',
        ' one',
        '-two',
        '+TWO',
        '*** Update File: m.txt',
        '*** Move to: moved/m2.txt',
        '@@',
        '-move me',
        '+moved',
        '*** Delete File: d.txt',
      ),
    );
    expect(result.output).toBe('Success. Updated the following files:\nA sub/new.txt\nM u.txt\nM moved/m2.txt\nD d.txt');
    expect(result.title).toBe(result.output);
    expect(await readFile(path.join(h.dir, 'sub', 'new.txt'), 'utf8')).toBe('hello\n');
    expect(await readFile(path.join(h.dir, 'u.txt'), 'utf8')).toBe('one\nTWO\nthree\n');
    expect(await readFile(path.join(h.dir, 'moved', 'm2.txt'), 'utf8')).toBe('moved\n');
    expect(existsSync(path.join(h.dir, 'm.txt'))).toBe(false);
    expect(existsSync(path.join(h.dir, 'd.txt'))).toBe(false);

    expect(h.asks).toHaveLength(1);
    expect(h.asks[0]).toMatchObject({
      permission: 'edit',
      patterns: ['sub/new.txt', 'u.txt', 'm.txt', 'd.txt'],
      always: ['*'],
    });
    // file.edited for everything that still exists, watcher events for every change
    expect(h.edited.map((f) => path.relative(h.dir, f).replaceAll('\\', '/'))).toEqual(['sub/new.txt', 'u.txt', 'moved/m2.txt']);
    expect(h.watcher.map((w) => `${w.event}:${path.relative(h.dir, w.file).replaceAll('\\', '/')}`)).toEqual([
      'add:sub/new.txt',
      'change:u.txt',
      'unlink:m.txt',
      'add:moved/m2.txt',
      'unlink:d.txt',
    ]);
  });

  it('verifies everything before writing anything', async () => {
    const h = makeHarness();
    await writeFile(path.join(h.dir, 'ok.txt'), 'a\n');
    await expect(
      run(h, patch('*** Update File: ok.txt', '@@', '-a', '+b', '*** Update File: missing.txt', '@@', '-x', '+y')),
    ).rejects.toThrow(`apply_patch verification failed: Failed to read file to update: ${path.join(h.dir, 'missing.txt')}`);
    expect(await readFile(path.join(h.dir, 'ok.txt'), 'utf8')).toBe('a\n');
    expect(h.asks).toHaveLength(0);
  });

  it('wraps parser and matcher errors in the verification message', async () => {
    const h = makeHarness();
    await writeFile(path.join(h.dir, 'f.txt'), 'a\n');
    await expect(run(h, 'garbage')).rejects.toThrow(
      'apply_patch verification failed: Error: Invalid patch format: missing Begin/End markers',
    );
    await expect(run(h, patch('*** Update File: f.txt', '@@', '-zzz', '+y'))).rejects.toThrow(
      `apply_patch verification failed: Error: Failed to find expected lines in ${path.join(h.dir, 'f.txt')}:\nzzz`,
    );
  });

  it('distinguishes an empty patch from one without hunks', async () => {
    const h = makeHarness();
    await expect(run(h, '*** Begin Patch\n*** End Patch')).rejects.toThrow('patch rejected: empty patch');
    await expect(run(h, patch('just text'))).rejects.toThrow('apply_patch verification failed: no hunks found');
    await expect(applyPatchTool.run({ patchText: '' }, h.ctx)).rejects.toThrow('patchText is required');
  });

  it('refuses to delete a missing file', async () => {
    const h = makeHarness();
    await expect(run(h, patch('*** Delete File: nope.txt'))).rejects.toThrow(/^apply_patch verification failed: /);
  });

  it('asks external_directory for paths outside the instance', async () => {
    const h = makeHarness();
    const other = makeHarness();
    await mkdir(other.dir, { recursive: true });
    await run(h, patch(`*** Add File: ${path.join(other.dir, 'x.txt').replaceAll('\\', '/')}`, '+x'));
    expect(h.asks.map((a) => a.permission)).toEqual(['external_directory', 'edit']);
  });

  it('reports the metadata the UI renders', async () => {
    const h = makeHarness();
    const result = await run(h, patch('*** Add File: n.txt', '+a', '+b'));
    const files = result.metadata['files'] as Array<Record<string, unknown>>;
    expect(files[0]).toMatchObject({ relativePath: 'n.txt', type: 'add', additions: 2, deletions: 0 });
    expect(result.metadata['diagnostics']).toEqual({});
    expect(String(result.metadata['diff'])).toContain('+a');
  });
});
