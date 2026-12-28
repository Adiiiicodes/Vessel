import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PermissionDeniedError, PermissionRejectedError } from '../../permission/errors.js';
import { editTool } from '../edit.js';
import { createReadTool } from '../read.js';
import { makeHarness, toolMessage, type Harness } from '../__fixtures__/testkit.js';
import { writeTool } from '../write.js';
import { MAX_EDITS, createMultiEditTool } from './multiedit.js';
import { MAX_READ_MANY_BYTES, MAX_READ_PATHS, createReadManyTool } from './read-many.js';
import { MAX_WRITE_FILES, createWriteFilesTool } from './write-files.js';
import { MAX_BATCH_CHARS } from './files.js';
import { multiTools } from './index.js';

const put = async (h: Harness, rel: string, content: string): Promise<string> => {
  const file = path.join(h.dir, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
};
const text = (file: string): Promise<string> => readFile(file, 'utf8');

/** edit/write ask `edit` with the worktree-relative path; a rule that denies `secret/*` throws like the real ask does */
const denySecret = (request: { permission: string; patterns: string[] }): Promise<void> => {
  if (request.permission === 'edit' && request.patterns.some((p) => p.split(path.sep).join('/').startsWith('secret/'))) {
    return Promise.reject(new PermissionDeniedError([{ permission: 'edit', pattern: 'secret/*', action: 'deny' }]));
  }
  return Promise.resolve();
};

describe('multiTools', () => {
  it('three tools, fresh per call, each with an array parameter and a schema', () => {
    const a = multiTools();
    expect(a.map((t) => t.id).sort()).toEqual(['multiedit', 'read_many', 'write_files']);
    expect(multiTools()[0]).not.toBe(a[0]);
    for (const tool of a) expect(tool.description.length).toBeGreaterThan(100);
    expect(JSON.stringify(a.find((t) => t.id === 'multiedit')?.jsonSchema)).toContain('"edits"');
  });
});

describe('multiedit', () => {
  it('applies many edits across files in one call, one ask per file, events per file', async () => {
    const h = makeHarness();
    const a = await put(h, 'a.ts', 'one\ntwo\nthree\n');
    const b = await put(h, 'src/b.ts', 'alpha\nbeta\n');
    const result = await createMultiEditTool().run(
      { edits: [{ filePath: a, oldString: 'one', newString: '1' }, { filePath: b, oldString: 'beta', newString: 'BETA' }, { filePath: a, oldString: 'three', newString: '3' }] },
      h.ctx,
    );
    expect(await text(a)).toBe('1\ntwo\n3\n');
    expect(await text(b)).toBe('alpha\nBETA\n');
    expect(result.output).toContain('3 of 3 edits applied across 2 of 2 files');
    expect(h.asks.map((x) => [x.permission, x.patterns])).toEqual([['edit', ['a.ts']], ['edit', [path.join('src', 'b.ts')]]]);
    expect(h.edited).toEqual([a, b]);
    expect(h.watcher.map((w) => w.event)).toEqual(['change', 'change']);
    expect(result.metadata['truncated']).toBe(false);
  });

  it('edits of one file see the result of the previous edit', async () => {
    const h = makeHarness();
    const a = await put(h, 'a.txt', 'x\n');
    await createMultiEditTool().run({ edits: [{ filePath: a, oldString: 'x', newString: 'y' }, { filePath: a, oldString: 'y', newString: 'z' }] }, h.ctx);
    expect(await text(a)).toBe('z\n');
  });

  it('produces the same bytes as edit (CRLF, BOM, replaceAll)', async () => {
    const h1 = makeHarness();
    const h2 = makeHarness();
    const content = '﻿a = 1\r\nb = 1\r\nb = 1\r\n';
    const f1 = await put(h1, 'f.txt', content);
    const f2 = await put(h2, 'f.txt', content);
    await editTool.run({ filePath: f1, oldString: 'b = 1', newString: 'b = 2\nc = 3', replaceAll: true }, h1.ctx);
    await createMultiEditTool().run({ edits: [{ filePath: f2, oldString: 'b = 1', newString: 'b = 2\nc = 3', replaceAll: true }] }, h2.ctx);
    expect(await text(f2)).toBe(await text(f1));
  });

  it('a file is all-or-nothing: a failing edit leaves it untouched, other files still apply, every edit is reported', async () => {
    const h = makeHarness();
    const a = await put(h, 'a.txt', 'keep me\nsecond\n');
    const b = await put(h, 'b.txt', 'hello\n');
    const result = await createMultiEditTool().run(
      {
        edits: [
          { filePath: a, oldString: 'keep me', newString: 'changed' },
          { filePath: a, oldString: 'does not exist', newString: 'x' },
          { filePath: a, oldString: 'second', newString: '2nd' },
          { filePath: b, oldString: 'hello', newString: 'bye' },
        ],
      },
      h.ctx,
    );
    expect(await text(a)).toBe('keep me\nsecond\n');
    expect(await text(b)).toBe('bye\n');
    expect(result.output).toContain('1 of 4 edits applied across 1 of 2 files');
    expect(result.output).toContain('[1] a.txt: skipped');
    expect(result.output).toContain('[2] a.txt: FAILED:');
    expect(result.output).toContain('[3] a.txt: skipped');
    expect(result.output).toContain('[4] ok b.txt');
    expect(h.edited).toEqual([b]);
  });

  it('throws when nothing applied, with the per-edit report in the error', async () => {
    const h = makeHarness();
    const a = await put(h, 'a.txt', 'abc\n');
    await expect(createMultiEditTool().run({ edits: [{ filePath: a, oldString: 'zzz', newString: 'y' }, { filePath: path.join(h.dir, 'missing.txt'), oldString: 'a', newString: 'b' }] }, h.ctx)).rejects.toThrow(
      /applied nothing[\s\S]*\[1\] a\.txt: FAILED[\s\S]*\[2\] missing\.txt: FAILED: File .* not found/,
    );
    expect(h.edited).toEqual([]);
  });

  it('creates a file with an empty oldString only when it does not exist, and keeps editing it in the same call', async () => {
    const h = makeHarness();
    const fresh = path.join(h.dir, 'deep', 'new.txt');
    const existing = await put(h, 'old.txt', 'x\n');
    const result = await createMultiEditTool().run(
      { edits: [{ filePath: fresh, oldString: '', newString: 'hello\n' }, { filePath: fresh, oldString: 'hello', newString: 'hello world' }, { filePath: existing, oldString: '', newString: 'nope' }] },
      h.ctx,
    );
    expect(await text(fresh)).toBe('hello world\n');
    expect(await text(existing)).toBe('x\n');
    expect(result.output).toContain('[3] old.txt: FAILED: oldString cannot be empty');
    expect(h.watcher.find((w) => w.file === fresh)?.event).toBe('add');
  });

  it('a path the edit rules deny rejects the whole call exactly like edit, before anything is written', async () => {
    const h = makeHarness({ ask: denySecret });
    const ok = await put(h, 'ok.txt', 'a\n');
    const secret = await put(h, 'secret/key.txt', 'a\n');
    const viaEdit = await editTool.run({ filePath: secret, oldString: 'a', newString: 'b' }, h.ctx).catch((e: Error) => e);
    const viaMulti = await createMultiEditTool()
      .run({ edits: [{ filePath: ok, oldString: 'a', newString: 'b' }, { filePath: secret, oldString: 'a', newString: 'b' }] }, h.ctx)
      .catch((e: Error) => e);
    expect(viaEdit).toBeInstanceOf(PermissionDeniedError);
    expect(viaMulti).toBeInstanceOf(PermissionDeniedError);
    expect((viaMulti as Error).message).toBe((viaEdit as Error).message);
    expect(await text(ok)).toBe('a\n'); // the allowed file was not written either
    expect(await text(secret)).toBe('a\n');
    expect(h.edited).toEqual([]);
  });

  it('a user reject propagates like edit and writes nothing', async () => {
    const h = makeHarness({ ask: () => Promise.reject(new PermissionRejectedError()) });
    const a = await put(h, 'a.txt', 'a\n');
    await expect(createMultiEditTool().run({ edits: [{ filePath: a, oldString: 'a', newString: 'b' }] }, h.ctx)).rejects.toBeInstanceOf(PermissionRejectedError);
    expect(await text(a)).toBe('a\n');
  });

  it('refuses a file that changed on disk between planning and writing', async () => {
    let target = '';
    const h = makeHarness({ ask: () => writeFile(target, 'someone else\n') });
    target = await put(h, 'a.txt', 'a\n');
    await expect(createMultiEditTool().run({ edits: [{ filePath: target, oldString: 'a', newString: 'b' }] }, h.ctx)).rejects.toThrow(/changed on disk/);
    expect(await text(target)).toBe('someone else\n');
  });

  it('caps: empty, too many edits, too many files, too much text, a directory', async () => {
    const h = makeHarness();
    const a = await put(h, 'a.txt', 'a\n');
    const tool = createMultiEditTool();
    await expect(tool.run({ edits: [] }, h.ctx)).rejects.toThrow(/empty/);
    const many = Array.from({ length: MAX_EDITS + 1 }, () => ({ filePath: a, oldString: 'a', newString: 'b' }));
    await expect(tool.run({ edits: many }, h.ctx)).rejects.toThrow(/split the batch/);
    const files = Array.from({ length: 26 }, (_, i) => ({ filePath: path.join(h.dir, `f${i}.txt`), oldString: 'a', newString: 'b' }));
    await expect(tool.run({ edits: files }, h.ctx)).rejects.toThrow(/Too many files/);
    await expect(tool.run({ edits: [{ filePath: a, oldString: 'a', newString: 'x'.repeat(MAX_BATCH_CHARS) }] }, h.ctx)).rejects.toThrow(/characters/);
    await expect(tool.run({ edits: [{ filePath: h.dir, oldString: 'a', newString: 'b' }] }, h.ctx)).rejects.toThrow(/directory/);
  });

  it('validates its arguments like the other tools', async () => {
    const h = makeHarness();
    await expect(createMultiEditTool().run({ edits: [{ filePath: 'a' }] }, h.ctx)).rejects.toThrow(/invalid arguments/);
    await expect(createMultiEditTool().run({}, h.ctx)).rejects.toThrow(/invalid arguments/);
  });
});

describe('write_files', () => {
  it('writes several files like write: creates folders, BOM and events, one ask per file', async () => {
    const h = makeHarness();
    const a = path.join(h.dir, 'x', 'a.txt');
    const b = await put(h, 'b.txt', '﻿old\n');
    const result = await createWriteFilesTool().run({ files: [{ filePath: a, content: 'A\n' }, { filePath: b, content: 'new\n' }] }, h.ctx);
    expect(await text(a)).toBe('A\n');
    expect(await text(b)).toBe('﻿new\n'); // write keeps an existing BOM
    expect(result.output).toContain('2 of 2 files written');
    expect(result.output).toContain('[1] ok created');
    expect(result.output).toContain('[2] ok updated');
    expect(h.asks.map((x) => x.permission)).toEqual(['edit', 'edit']);
    expect(h.watcher.map((w) => w.event)).toEqual(['add', 'change']);
    expect(h.edited).toEqual([a, b]);
  });

  it('produces the same bytes as write', async () => {
    const h1 = makeHarness();
    const h2 = makeHarness();
    const f1 = await put(h1, 'f.txt', '﻿x\n');
    const f2 = await put(h2, 'f.txt', '﻿x\n');
    await writeTool.run({ filePath: f1, content: 'y\r\nz' }, h1.ctx);
    await createWriteFilesTool().run({ files: [{ filePath: f2, content: 'y\r\nz' }] }, h2.ctx);
    expect(await text(f2)).toBe(await text(f1));
  });

  it('denies like write and writes nothing when one path is denied', async () => {
    const h = makeHarness({ ask: denySecret });
    const ok = path.join(h.dir, 'ok.txt');
    const secret = path.join(h.dir, 'secret', 'k.txt');
    const viaWrite = await writeTool.run({ filePath: secret, content: 'x' }, h.ctx).catch((e: Error) => e);
    const viaMany = await createWriteFilesTool().run({ files: [{ filePath: ok, content: 'x' }, { filePath: secret, content: 'x' }] }, h.ctx).catch((e: Error) => e);
    expect((viaMany as Error).message).toBe((viaWrite as Error).message);
    await expect(readFile(ok)).rejects.toThrow();
    await expect(readFile(secret)).rejects.toThrow();
  });

  it('reports a duplicate path and keeps the first; caps size and count', async () => {
    const h = makeHarness();
    const a = path.join(h.dir, 'a.txt');
    const result = await createWriteFilesTool().run({ files: [{ filePath: a, content: 'first' }, { filePath: a, content: 'second' }] }, h.ctx);
    expect(await text(a)).toBe('first');
    expect(result.output).toContain('[2] a.txt: FAILED: this path appears twice');
    const tool = createWriteFilesTool();
    await expect(tool.run({ files: [] }, h.ctx)).rejects.toThrow(/empty/);
    await expect(tool.run({ files: Array.from({ length: MAX_WRITE_FILES + 1 }, (_, i) => ({ filePath: path.join(h.dir, `${i}`), content: '' })) }, h.ctx)).rejects.toThrow(/Too many/);
    await expect(tool.run({ files: [{ filePath: a, content: 'x'.repeat(MAX_BATCH_CHARS + 1) }] }, h.ctx)).rejects.toThrow(/characters/);
  });
});

describe('read_many', () => {
  const setup = (options?: Parameters<typeof makeHarness>[0]): { h: Harness; read: ReturnType<typeof createReadTool>; many: ReturnType<typeof createReadManyTool> } => {
    const h = makeHarness(options);
    const read = createReadTool(h.deps);
    const many = createReadManyTool();
    many.attach?.(new Map([['read', read]]));
    return { h, read, many };
  };

  it('returns each file in the read format under its own header, with offset/limit per path and a directory', async () => {
    const { h, read, many } = setup();
    const a = await put(h, 'a.txt', 'one\ntwo\nthree\n');
    const b = await put(h, 'sub/b.txt', 'bee\n');
    const result = await many.run({ paths: [{ filePath: a, offset: 2, limit: 1 }, { filePath: b }, { filePath: path.join(h.dir, 'sub') }] }, h.ctx);
    const readAsks = h.asks.filter((x) => x.permission === 'read').map((x) => x.patterns[0]);
    const expectedA = (await read.run({ filePath: a, offset: 2, limit: 1 }, { ...h.ctx, messages: [] })).output;
    expect(result.output).toContain('--- file 1 of 3 ---\n' + expectedA);
    expect(result.output).toContain('--- file 2 of 3 ---\n<path>' + b + '</path>');
    expect(result.output).toContain('<type>directory</type>');
    expect(result.output).toContain('2: two');
    expect(readAsks).toEqual(['a.txt', path.join('sub', 'b.txt'), 'sub']);
    expect(result.metadata['truncated']).toBe(false);
    expect((result.metadata['fingerprints'] as string[]).length).toBe(3);
  });

  it('a missing path reports its error and the others still return; a rule that denies one path is reported for that path', async () => {
    const { h, many } = setup({
      ask: (request) =>
        request.permission === 'read' && request.patterns[0] === '.env'
          ? Promise.reject(new PermissionDeniedError([{ permission: 'read', pattern: '.env', action: 'deny' }]))
          : Promise.resolve(),
    });
    const a = await put(h, 'a.txt', 'ok\n');
    const env = await put(h, '.env', 'SECRET=1\n');
    await expect(many.run({ paths: [{ filePath: a }, { filePath: path.join(h.dir, 'nope.txt') }] }, h.ctx)).rejects.toThrow(/File not found/);
    const result = await many.run({ paths: [{ filePath: env }, { filePath: a }] }, h.ctx);
    expect(result.output).toContain('<error>The user has specified a rule');
    expect(result.output).toContain('1: ok');
    expect(result.output).not.toContain('SECRET=1');
  });

  it('a user reject propagates', async () => {
    const { h, many } = setup({ ask: () => Promise.reject(new PermissionRejectedError()) });
    const a = await put(h, 'a.txt', 'ok\n');
    await expect(many.run({ paths: [{ filePath: a }] }, h.ctx)).rejects.toBeInstanceOf(PermissionRejectedError);
  });

  it('caps the path count and the output size; unread paths are named', async () => {
    const { h, many } = setup();
    await expect(many.run({ paths: [] }, h.ctx)).rejects.toThrow(/empty/);
    await expect(many.run({ paths: Array.from({ length: MAX_READ_PATHS + 1 }, () => ({ filePath: h.dir })) }, h.ctx)).rejects.toThrow(/Too many paths/);
    const big = Array.from({ length: 1500 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
    const files = await Promise.all([1, 2, 3, 4].map((i) => put(h, `big${i}.txt`, big)));
    const result = await many.run({ paths: files.map((filePath) => ({ filePath })) }, h.ctx);
    expect(Buffer.byteLength(result.output)).toBeGreaterThan(MAX_READ_MANY_BYTES);
    expect(result.output).toContain('--- not read (output limit reached) ---');
    expect(result.output).toContain(files[3] as string);
    expect(result.metadata['truncated']).toBe(true);
  });

  it('fails clearly when it was not attached to read', async () => {
    const h = makeHarness();
    await expect(createReadManyTool().run({ paths: [{ filePath: h.dir }] }, h.ctx)).rejects.toThrow(/not attached/);
  });

  it('dedupe: an unchanged re-read inside a retained read_many result is stubbed', async () => {
    const { h, many } = setup();
    const a = await put(h, 'a.txt', Array.from({ length: 60 }, (_, i) => `row ${i}`).join('\n'));
    h.ctx.messageID = 'msg_1';
    h.ctx.callID = 'call_a';
    const first = await many.run({ paths: [{ filePath: a }] }, h.ctx);
    h.messages.push(toolMessage({ messageID: 'msg_1', callID: 'call_a', tool: 'read_many', args: { paths: [{ filePath: a }] }, output: first.output, metadata: first.metadata }));
    h.ctx.messageID = 'msg_2';
    h.ctx.callID = 'call_b';
    const second = await many.run({ paths: [{ filePath: a }] }, h.ctx);
    expect(second.output).toContain('file unchanged since your previous read');
    expect(second.output).not.toContain('row 59');
    // not retained (compacted): the body is sent again
    h.messages.length = 0;
    h.messages.push(toolMessage({ messageID: 'msg_1', callID: 'call_a', tool: 'read_many', output: first.output, metadata: first.metadata, compacted: true }));
    h.ctx.callID = 'call_c';
    expect((await many.run({ paths: [{ filePath: a }] }, h.ctx)).output).toContain('row 59');
  });

  it('the 3D checkpoint counts read_many paths as reads and multi writes as product writes', async () => {
    const { h, many } = setup();
    await writeFile(path.join(h.dir, '.astra-motion'), '3d');
    const a = await put(h, 'a.txt', 'x\n');
    const spent = toolMessage({ messageID: 'm0', callID: 'c0', tool: 'read_many', args: { paths: Array.from({ length: 12 }, () => ({ filePath: a })) } });
    h.messages.push(spent);
    expect((await many.run({ paths: [{ filePath: a }] }, h.ctx)).output).toContain('3D BUILD CHECKPOINT');
    h.messages.push(toolMessage({ messageID: 'm1', callID: 'c1', tool: 'write_files', args: { files: [{ filePath: path.join(h.dir, 'app', 'page.tsx'), content: '' }] } }));
    expect((await many.run({ paths: [{ filePath: a }] }, h.ctx)).output).not.toContain('3D BUILD CHECKPOINT');
    h.messages.length = 0;
    h.messages.push(spent, toolMessage({ messageID: 'm2', callID: 'c2', tool: 'multiedit', args: { edits: [{ filePath: path.join(h.dir, 'components', 'x.tsx') }] } }));
    expect((await many.run({ paths: [{ filePath: a }] }, h.ctx)).output).not.toContain('3D BUILD CHECKPOINT');
  });
});
