import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeHarness } from './__fixtures__/testkit.js';
import { editTool } from './edit.js';
import {
  REPLACERS,
  blockAnchorReplacer,
  contextAwareReplacer,
  escapeNormalizedReplacer,
  indentationFlexibleReplacer,
  isDisproportionateMatch,
  lineTrimmedReplacer,
  multiOccurrenceReplacer,
  replace,
  trimmedBoundaryReplacer,
  whitespaceNormalizedReplacer,
} from './edit-replace.js';

const collect = (gen: Generator<string, void, unknown>): string[] => [...gen];

describe('replace: exact and ambiguous matches', () => {
  it('replaces a unique exact match', () => {
    expect(replace('one two three', 'two', '2')).toBe('one 2 three');
  });

  it('fails when the text is not found', () => {
    expect(() => replace('abc', 'zzz', 'y')).toThrow(
      'Could not find oldString in the file. It must match exactly, including whitespace, indentation, and line endings.',
    );
  });

  it('fails with the multiple-matches message when exact text is ambiguous', () => {
    expect(() => replace('a b a', 'a', 'x')).toThrow(
      'Found multiple matches for oldString. Provide more surrounding context to make the match unique.',
    );
  });

  it('replaceAll replaces every exact occurrence', () => {
    expect(replace('a b a', 'a', 'x', true)).toBe('x b x');
  });

  it('rejects identical strings and empty oldString', () => {
    expect(() => replace('abc', 'b', 'b')).toThrow('No changes to apply: oldString and newString are identical.');
    expect(() => replace('abc', '', 'b')).toThrow(/oldString cannot be empty when editing an existing file/);
  });

  it('replaceAll interprets $& and $$ in newString, the single path does not', () => {
    expect(replace('a b a', 'a', '[$&]', true)).toBe('[a] b [a]');
    expect(replace('a b a', 'a', '$$', true)).toBe('$ b $');
    expect(replace('a b a', 'a', '$1', true)).toBe('$1 b $1');
    expect(replace('a b', 'a', '[$&]')).toBe('[$&] b');
    expect(replace('a b', 'a', '$$')).toBe('$$ b');
  });

  it('keeps the chain in the documented order', () => {
    expect(REPLACERS.map((r) => r.name)).toEqual([
      'simpleReplacer',
      'lineTrimmedReplacer',
      'blockAnchorReplacer',
      'whitespaceNormalizedReplacer',
      'indentationFlexibleReplacer',
      'escapeNormalizedReplacer',
      'trimmedBoundaryReplacer',
      'contextAwareReplacer',
      'multiOccurrenceReplacer',
    ]);
  });
});

describe('replace: fuzzy matching', () => {
  it('line-trimmed: indentation drift between old and file', () => {
    const content = 'function a() {\n    if (x) {\n        y();\n    }\n}\n';
    const old = 'if (x) {\n    y();\n}';
    // the replacement text is inserted as given; the matched span's own indentation is not kept
    expect(replace(content, old, 'if (z) {\n    w();\n}')).toBe('function a() {\nif (z) {\n    w();\n}\n}\n');
  });

  it('line-trimmed: trailing whitespace and a trailing blank line in oldString', () => {
    const content = 'alpha  \nbeta\t\ngamma\n';
    expect(replace(content, 'alpha\nbeta\n', 'ALPHA\nBETA')).toBe('ALPHA\nBETA\ngamma\n');
  });

  it('whitespace-normalized: whole line with different inner spacing', () => {
    expect(replace('const   a  =  1;\n', 'const a = 1;', 'let a = 2;')).toBe('let a = 2;\n');
  });

  it('whitespace-normalized: substring of a line with different inner spacing', () => {
    expect(replace('x = foo(  a,   b );\n', 'foo( a, b )', 'bar()')).toBe('x = bar();\n');
  });

  it('escape-normalized: literal \\n in oldString matches a real newline', () => {
    const content = 'first\nsecond\nthird';
    expect(replace(content, 'first\\nsecond', 'X')).toBe('X\nthird');
  });

  it('escape-normalized: escaped quotes', () => {
    expect(replace("say 'hi' now", "say \\'hi\\' now", 'done')).toBe('done');
  });

  it('block anchor: anchors match and the middle lines are similar enough', () => {
    const content = [
      'function compute() {',
      '  const total = items.reduce((a, b) => a + b, 0);',
      '  return totl;',
      '}',
    ].join('\n');
    const old = [
      'function compute() {',
      '  const total = items.reduce((a,b) => a+b, 0);',
      '  return total;',
      '}',
    ].join('\n');
    expect(replace(content, old, 'function compute() {\n  return 0;\n}')).toBe('function compute() {\n  return 0;\n}');
  });

  it('block anchor: middle lines too different (similarity below 0.65) are not matched', () => {
    const content = ['start {', '  completely different body here', '  and more unrelated text', '}'].join('\n');
    const old = ['start {', '  const x = 1;', '  call(x);', '}'].join('\n');
    expect(() => replace(content, old, 'z')).toThrow(/Could not find oldString/);
  });

  it('block anchor: picks the best of several candidates', () => {
    const block = (body: string): string => ['if (ready) {', body, '  done();', '}'].join('\n');
    const content = [block('  prepare(alpha);'), 'gap', block('  prepare(beta);')].join('\n');
    const old = block('  prepare(beta)');
    expect(replace(content, old, 'REPLACED')).toBe([block('  prepare(alpha);'), 'gap', 'REPLACED'].join('\n'));
  });

  it('an ambiguous exact match falls through to a fuzzy candidate that is unique', () => {
    // 'foo' occurs twice so the exact replacer is skipped; the line-trimmed candidate '  foo' occurs once
    const content = 'x\n  foo\ny\nx\n\tfoo\ny\n';
    expect(replace(content, 'foo', 'bar')).toBe('x\nbar\ny\nx\n\tfoo\ny\n');
  });

  it('refuses a fuzzy match much larger than oldString', () => {
    expect(isDisproportionateMatch('a\nb\nc\nd', 'a')).toBe(true);
    expect(isDisproportionateMatch('a\nb', 'a\nb')).toBe(false);
    expect(isDisproportionateMatch('x'.repeat(2000), 'a\nb')).toBe(true);
    expect(isDisproportionateMatch('one line', 'x')).toBe(false);
  });
});

describe('individual replacers', () => {
  it('lineTrimmed yields the file span, not the search text', () => {
    expect(collect(lineTrimmedReplacer('  a\n  b\nc', 'a\nb'))).toEqual(['  a\n  b']);
  });

  it('blockAnchor needs at least three lines', () => {
    expect(collect(blockAnchorReplacer('a\nb', 'a\nb'))).toEqual([]);
  });

  it('blockAnchor scores blank middle lines as 0, so a blank-only middle never matches', () => {
    expect(collect(blockAnchorReplacer('top\n\nbottom', 'top\n\nbottom'))).toEqual([]);
  });

  it('indentationFlexible matches blocks that differ only by common indentation', () => {
    expect(collect(indentationFlexibleReplacer('    a\n      b\nz', 'a\n  b'))).toEqual(['    a\n      b']);
  });

  it('escapeNormalized yields the unescaped text and matching blocks', () => {
    expect(collect(escapeNormalizedReplacer('p\nq', 'p\\nq'))).toEqual(['p\nq', 'p\nq']);
  });

  it('trimmedBoundary only runs for untrimmed input', () => {
    expect(collect(trimmedBoundaryReplacer('foo bar', 'foo bar'))).toEqual([]);
    expect(collect(trimmedBoundaryReplacer('xx foo bar yy', '\n foo bar \n'))).toEqual(['foo bar']);
  });

  it('contextAware needs the same line count and half of the middle lines equal', () => {
    const content = 'start\nsame\nchanged one\nend';
    expect(collect(contextAwareReplacer(content, 'start\nsame\nchanged two\nend'))).toEqual([content]);
    expect(collect(contextAwareReplacer(content, 'start\nnope\nchanged two\nend'))).toEqual([]);
    expect(collect(contextAwareReplacer(content, 'start\nend'))).toEqual([]);
  });

  it('multiOccurrence yields once per exact occurrence', () => {
    expect(collect(multiOccurrenceReplacer('a a a', 'a'))).toEqual(['a', 'a', 'a']);
  });

  it('whitespaceNormalized handles multi-line blocks', () => {
    expect(collect(whitespaceNormalizedReplacer('a  b\nc   d\ne', 'a b\nc d'))).toContain('a  b\nc   d');
  });
});

describe('edit tool', () => {
  const run = async (
    h: ReturnType<typeof makeHarness>,
    args: Record<string, unknown>,
  ): Promise<Awaited<ReturnType<typeof editTool.run>>> => editTool.run(args, h.ctx);

  it('edits a file without any prior read and reports the standard output', async () => {
    const h = makeHarness();
    const file = path.join(h.dir, 'hello.txt');
    await writeFile(file, 'hi');
    const result = await run(h, { filePath: file, oldString: 'hi', newString: 'hello' });
    expect(result.output).toBe('Edit applied successfully.');
    expect(result.title).toBe('hello.txt');
    expect(await readFile(file, 'utf8')).toBe('hello');
    expect(h.edited).toEqual([file]);
    expect(h.watcher).toEqual([{ file, event: 'change' }]);
    expect(h.asks).toHaveLength(1);
    expect(h.asks[0]).toMatchObject({ permission: 'edit', patterns: ['hello.txt'], always: ['*'] });
    expect(String(h.asks[0]?.metadata['diff'])).toContain('-hi');
    const metadata = result.metadata as { diff: string; filediff: { additions: number; deletions: number }; diagnostics: object };
    expect(metadata.filediff).toMatchObject({ file, additions: 1, deletions: 1 });
    expect(metadata.diagnostics).toEqual({});
    expect(h.metadataCalls).toHaveLength(1);
  });

  it('resolves relative paths against the working directory', async () => {
    const h = makeHarness();
    await writeFile(path.join(h.dir, 'a.txt'), 'x');
    await run(h, { filePath: 'a.txt', oldString: 'x', newString: 'y' });
    expect(await readFile(path.join(h.dir, 'a.txt'), 'utf8')).toBe('y');
  });

  it('keeps CRLF line endings when the model writes LF', async () => {
    const h = makeHarness();
    const file = path.join(h.dir, 'crlf.txt');
    await writeFile(file, 'a\r\nb\r\nc\r\n');
    await run(h, { filePath: file, oldString: 'a\nb', newString: 'A\nB\nB2' });
    expect(await readFile(file, 'utf8')).toBe('A\r\nB\r\nB2\r\nc\r\n');
  });

  it('keeps a UTF-8 BOM', async () => {
    const h = makeHarness();
    const file = path.join(h.dir, 'bom.txt');
    await writeFile(file, '﻿hello world');
    await run(h, { filePath: file, oldString: 'world', newString: 'there' });
    expect(await readFile(file, 'utf8')).toBe('﻿hello there');
  });

  it('replaceAll replaces every occurrence and interprets $&', async () => {
    const h = makeHarness();
    const file = path.join(h.dir, 'r.txt');
    await writeFile(file, 'a-a-a');
    await run(h, { filePath: file, oldString: 'a', newString: '<$&>', replaceAll: true });
    expect(await readFile(file, 'utf8')).toBe('<a>-<a>-<a>');
  });

  it('an empty oldString creates a new file (and refuses an existing one)', async () => {
    const h = makeHarness();
    const file = path.join(h.dir, 'nested', 'new.txt');
    const created = await run(h, { filePath: file, oldString: '', newString: 'fresh' });
    expect(created.output).toBe('Edit applied successfully.');
    expect(await readFile(file, 'utf8')).toBe('fresh');
    expect(h.watcher).toEqual([{ file, event: 'add' }]);
    await expect(run(h, { filePath: file, oldString: '', newString: 'again' })).rejects.toThrow(
      /oldString cannot be empty when editing an existing file/,
    );
  });

  it('rejects identical strings, missing files and directories', async () => {
    const h = makeHarness();
    await expect(run(h, { filePath: path.join(h.dir, 'x'), oldString: 'a', newString: 'a' })).rejects.toThrow(
      'No changes to apply: oldString and newString are identical.',
    );
    await expect(run(h, { filePath: path.join(h.dir, 'missing.txt'), oldString: 'a', newString: 'b' })).rejects.toThrow(
      `File ${path.join(h.dir, 'missing.txt')} not found`,
    );
    await mkdir(path.join(h.dir, 'd'));
    await expect(run(h, { filePath: path.join(h.dir, 'd'), oldString: 'a', newString: 'b' })).rejects.toThrow(
      `Path is a directory, not a file: ${path.join(h.dir, 'd')}`,
    );
  });

  it('does not write when the permission ask rejects', async () => {
    const h = makeHarness({
      ask: async (request) => {
        if (request.permission === 'edit') throw new Error('denied');
      },
    });
    const file = path.join(h.dir, 'p.txt');
    await writeFile(file, 'keep');
    await expect(run(h, { filePath: file, oldString: 'keep', newString: 'lost' })).rejects.toThrow('denied');
    expect(await readFile(file, 'utf8')).toBe('keep');
    expect(h.edited).toEqual([]);
  });

  it('asks external_directory first for a file outside the instance', async () => {
    const h = makeHarness();
    const other = makeHarness();
    const file = path.join(other.dir, 'o.txt');
    await writeFile(file, 'a');
    await run(h, { filePath: file, oldString: 'a', newString: 'b' });
    expect(h.asks.map((a) => a.permission)).toEqual(['external_directory', 'edit']);
    expect(h.asks[0]?.patterns).toEqual([path.join(other.dir, '*').replaceAll('\\', '/')]);
  });

  it('serialises concurrent edits of the same file', async () => {
    const h = makeHarness();
    const file = path.join(h.dir, 'c.txt');
    await writeFile(file, 'one two three');
    await Promise.all([
      run(h, { filePath: file, oldString: 'one', newString: '1' }),
      run(h, { filePath: file, oldString: 'two', newString: '2' }),
      run(h, { filePath: file, oldString: 'three', newString: '3' }),
    ]);
    expect(await readFile(file, 'utf8')).toBe('1 2 3');
  });

  it('reports invalid arguments with the model-visible text', async () => {
    const h = makeHarness();
    await expect(run(h, { oldString: 'a', newString: 'b' })).rejects.toThrow(
      'The edit tool was called with invalid arguments: SchemaError(Missing key\n  at ["filePath"]).\nPlease rewrite the input so it satisfies the expected schema.',
    );
  });
});
