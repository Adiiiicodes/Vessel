import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeHarness, toolMessage } from './__fixtures__/testkit.js';
import { createInstructionResolver } from './deps.js';
import { THREE_D_PREWRITE_READ_LIMIT, createReadTool } from './read.js';
import { writeTool } from './write.js';

const lines = (n: number, make: (i: number) => string = (i) => `line ${i}`): string =>
  Array.from({ length: n }, (_, i) => make(i + 1)).join('\n');

describe('read tool', () => {
  it('prefixes lines with numbers and wraps the content like the old harness', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(h.dir, 'hello.txt');
    await writeFile(file, 'hi');
    const result = await read.run({ filePath: file }, h.ctx);
    expect(result.output).toBe(`<path>${file}</path>\n<type>file</type>\n<content>\n1: hi\n\n(End of file - total 1 lines)\n</content>`);
    expect(result.title).toBe('hello.txt');
    expect(result.metadata).toMatchObject({
      preview: 'hi',
      truncated: false,
      loaded: [],
      display: { type: 'file', path: file, text: 'hi', lineStart: 1, lineEnd: 1, totalLines: 1, truncated: false },
    });
    expect(h.asks).toEqual([{ permission: 'read', patterns: ['hello.txt'], always: ['*'], metadata: {} }]);
  });

  it('honours offset and limit and says how to continue', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(h.dir, 'many.txt');
    await writeFile(file, lines(10) + '\n');
    const result = await read.run({ filePath: file, offset: 3, limit: 4 }, h.ctx);
    expect(result.output).toContain('3: line 3\n4: line 4\n5: line 5\n6: line 6\n\n(Showing lines 3-6 of 10. Use offset=7 to continue.)');
    expect(result.metadata['truncated']).toBe(true);
  });

  it('a trailing newline does not add a line; an empty file has zero lines', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const a = path.join(h.dir, 'a.txt');
    const empty = path.join(h.dir, 'empty.txt');
    await writeFile(a, 'x\ny\n');
    await writeFile(empty, '');
    expect((await read.run({ filePath: a }, h.ctx)).output).toContain('(End of file - total 2 lines)');
    expect((await read.run({ filePath: empty }, h.ctx)).output).toBe(
      `<path>${empty}</path>\n<type>file</type>\n<content>\n\n\n(End of file - total 0 lines)\n</content>`,
    );
  });

  it('counts CRLF files per line', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(h.dir, 'crlf.txt');
    await writeFile(file, 'a\r\nb\r\nc');
    const out = (await read.run({ filePath: file }, h.ctx)).output;
    expect(out).toContain('1: a\n2: b\n3: c\n');
    expect(out).toContain('total 3 lines');
  });

  it('caps long lines at 2000 characters with a suffix', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(h.dir, 'long.txt');
    await writeFile(file, 'x'.repeat(2500));
    const out = (await read.run({ filePath: file }, h.ctx)).output;
    expect(out).toContain(`1: ${'x'.repeat(2000)}... (line truncated to 2000 chars)`);
    expect(out).not.toContain('x'.repeat(2001));
  });

  it('stops at 50 KB and tells the model where to resume', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(h.dir, 'big.txt');
    await writeFile(file, lines(2000, () => 'y'.repeat(100)));
    const result = await read.run({ filePath: file }, h.ctx);
    const match = /\(Output capped at 50 KB\. Showing lines 1-(\d+)\. Use offset=(\d+) to continue\.\)/.exec(result.output);
    expect(match).not.toBeNull();
    expect(Number(match?.[2])).toBe(Number(match?.[1]) + 1);
    expect(result.metadata['truncated']).toBe(true);
  });

  it('rejects an offset past the end', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(h.dir, 'short.txt');
    await writeFile(file, 'a\nb');
    await expect(read.run({ filePath: file, offset: 9 }, h.ctx)).rejects.toThrow(
      'Offset 9 is out of range for this file (2 lines)',
    );
  });

  it('lists directories sorted with trailing slashes on subdirectories', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    await mkdir(path.join(h.dir, 'sub'));
    await writeFile(path.join(h.dir, 'b.txt'), '');
    await writeFile(path.join(h.dir, 'a.txt'), '');
    await symlink(path.join(h.dir, 'sub'), path.join(h.dir, 'link'), 'junction');
    const result = await read.run({ filePath: h.dir }, h.ctx);
    expect(result.output).toBe(
      [`<path>${h.dir}</path>`, '<type>directory</type>', '<entries>', 'a.txt\nb.txt\nlink/\nsub/', '\n(4 entries)', '</entries>'].join('\n'),
    );
    const paged = await read.run({ filePath: h.dir, offset: 2, limit: 2 }, h.ctx);
    expect(paged.output).toContain("b.txt\nlink/\n\n(Showing 2 of 4 entries. Use 'offset' parameter to read beyond entry 4)");
  });

  it('suggests similar names for a missing file', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    await writeFile(path.join(h.dir, 'config.json'), '{}');
    await expect(read.run({ filePath: path.join(h.dir, 'config'), }, h.ctx)).rejects.toThrow(
      `File not found: ${path.join(h.dir, 'config')}\n\nDid you mean one of these?\n${path.join(h.dir, 'config.json')}`,
    );
    await expect(read.run({ filePath: path.join(h.dir, 'zzz-none') }, h.ctx)).rejects.toThrow(
      `File not found: ${path.join(h.dir, 'zzz-none')}`,
    );
  });

  it('refuses binary files by extension and by content', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    await writeFile(path.join(h.dir, 'a.zip'), 'text inside');
    await writeFile(path.join(h.dir, 'blob.dat2'), Uint8Array.from([1, 2, 0, 3, 4]));
    await expect(read.run({ filePath: path.join(h.dir, 'a.zip') }, h.ctx)).rejects.toThrow(
      `Cannot read binary file: ${path.join(h.dir, 'a.zip')}`,
    );
    await expect(read.run({ filePath: path.join(h.dir, 'blob.dat2') }, h.ctx)).rejects.toThrow(/Cannot read binary file/);
  });

  it('returns supported images and PDFs as attachments, other image types stay unreadable', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x72, 0x65, 0x73, 0x74]);
    await writeFile(path.join(h.dir, 'a.png'), png);
    await writeFile(path.join(h.dir, 'doc.pdf'), '%PDF-1.4 hello');
    await writeFile(path.join(h.dir, 'old.bmp'), Uint8Array.from([0x42, 0x4d, 0, 0, 0, 0]));
    const image = await read.run({ filePath: path.join(h.dir, 'a.png') }, h.ctx);
    expect(image.output).toBe('Image read successfully');
    expect(image.attachments).toEqual([{ type: 'file', mime: 'image/png', url: `data:image/png;base64,${btoa(String.fromCharCode(...png))}` }]);
    const pdf = await read.run({ filePath: path.join(h.dir, 'doc.pdf') }, h.ctx);
    expect(pdf.output).toBe('PDF read successfully');
    expect(pdf.attachments?.[0]?.mime).toBe('application/pdf');
    // image/bmp is not in the supported set: it falls through to the binary check
    await expect(read.run({ filePath: path.join(h.dir, 'old.bmp') }, h.ctx)).rejects.toThrow(/Cannot read binary file/);
  });

  it('reads svg as text', async () => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    await writeFile(path.join(h.dir, 'i.svg'), '<svg/>');
    expect((await read.run({ filePath: path.join(h.dir, 'i.svg') }, h.ctx)).output).toContain('1: <svg/>');
  });

  it('asks external_directory for paths outside the instance unless bypassed', async () => {
    const h = makeHarness();
    const other = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(other.dir, 'o.txt');
    await writeFile(file, 'o');
    await read.run({ filePath: file }, h.ctx);
    expect(h.asks.map((a) => a.permission)).toEqual(['external_directory', 'read']);
    h.asks.length = 0;
    await read.run({ filePath: file }, { ...h.ctx, extra: { bypassCwdCheck: true } });
    expect(h.asks.map((a) => a.permission)).toEqual(['read']);
  });

  it('appends nested instruction files as a system reminder, once per message', async () => {
    const h = makeHarness();
    const sub = path.join(h.dir, 'pkg');
    await mkdir(sub);
    await writeFile(path.join(sub, 'AGENTS.md'), 'be careful here');
    await writeFile(path.join(sub, 'a.txt'), 'a');
    await writeFile(path.join(sub, 'b.txt'), 'b');
    const read = createReadTool({ ...h.deps, instructions: createInstructionResolver({ directory: h.dir }) });
    const first = await read.run({ filePath: path.join(sub, 'a.txt') }, h.ctx);
    expect(first.output).toContain(
      `<system-reminder>\nInstructions from: ${path.join(sub, 'AGENTS.md')}\nbe careful here\n</system-reminder>`,
    );
    expect(first.metadata['loaded']).toEqual([path.join(sub, 'AGENTS.md')]);
    const second = await read.run({ filePath: path.join(sub, 'b.txt') }, h.ctx);
    expect(second.output).not.toContain('system-reminder');
  });
});

describe('read dedupe', () => {
  const setup = async (): Promise<{
    h: ReturnType<typeof makeHarness>;
    read: ReturnType<typeof createReadTool>;
    file: string;
    remember: (callID: string, output: string, messageID?: string, compacted?: boolean) => void;
  }> => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(h.dir, 'big.txt');
    await writeFile(file, lines(40));
    const remember = (callID: string, output: string, messageID = 'msg_a', compacted = false): void => {
      h.messages.push(toolMessage({ messageID, callID, tool: 'read', output, compacted }));
    };
    return { h, read, file, remember };
  };

  it('stubs an unchanged re-read while the earlier result is still in context', async () => {
    const { h, read, file, remember } = await setup();
    const first = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_a', callID: 'c1' });
    expect(first.output).toContain('40: line 40');
    remember('c1', first.output);
    const second = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_b', callID: 'c2' });
    expect(second.output).toContain('20: line 20');
    expect(second.output).not.toContain('21: line 21');
    expect(second.output).toContain(
      `(file unchanged since your previous read ${h.messages.length} steps ago; contents omitted — you already have them. 40 lines total.)`,
    );
  });

  it('says "earlier in this turn" when nothing happened in between', async () => {
    const { h, read, file, remember } = await setup();
    // during the first call the in-flight assistant message is already in the list (length 1)
    h.messages.push({ info: { id: 'msg_a', role: 'assistant' }, parts: [] });
    const first = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_a', callID: 'c1' });
    h.messages[0] = toolMessage({ messageID: 'msg_a', callID: 'c1', tool: 'read', output: first.output });
    void remember;
    const second = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_a', callID: 'c2' });
    expect(second.output).toContain('earlier in this turn');
  });

  it('re-sends the full body when the file changed', async () => {
    const { h, read, file, remember } = await setup();
    const first = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_a', callID: 'c1' });
    remember('c1', first.output);
    await writeFile(file, lines(40).replace('line 33', 'edited'));
    const second = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_b', callID: 'c2' });
    expect(second.output).toContain('33: edited');
  });

  it('re-sends when the earlier result was compacted, truncated or is gone', async () => {
    for (const mode of ['compacted', 'changed-output', 'missing'] as const) {
      const { h, read, file, remember } = await setup();
      const first = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_a', callID: 'c1' });
      if (mode === 'compacted') remember('c1', first.output, 'msg_a', true);
      if (mode === 'changed-output') remember('c1', first.output.slice(0, 50));
      const second = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_b', callID: 'c2' });
      expect(second.output, mode).toContain('40: line 40');
    }
  });

  it('never stubs a different window of the same file', async () => {
    const { h, read, file, remember } = await setup();
    const first = await read.run({ filePath: file, offset: 1, limit: 30 }, { ...h.ctx, messageID: 'msg_a', callID: 'c1' });
    remember('c1', first.output);
    const second = await read.run({ filePath: file, offset: 11, limit: 30 }, { ...h.ctx, messageID: 'msg_b', callID: 'c2' });
    expect(second.output).toContain('40: line 40');
  });

  it('is per session and dropped by reset()', async () => {
    const { h, read, file, remember } = await setup();
    const first = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_a', callID: 'c1' });
    remember('c1', first.output);
    const other = await read.run({ filePath: file }, { ...h.ctx, sessionID: 'ses_other', messageID: 'msg_b', callID: 'c2' });
    expect(other.output).toContain('40: line 40');
    read.reset();
    const after = await read.run({ filePath: file }, { ...h.ctx, messageID: 'msg_c', callID: 'c3' });
    expect(after.output).toContain('40: line 40');
  });
});

describe('3D build checkpoint', () => {
  const prime = async (marker: string | undefined): Promise<{
    h: ReturnType<typeof makeHarness>;
    read: ReturnType<typeof createReadTool>;
    file: string;
  }> => {
    const h = makeHarness();
    const read = createReadTool(h.deps);
    const file = path.join(h.dir, 'lib.ts');
    await writeFile(file, 'export {}');
    if (marker !== undefined) await writeFile(path.join(h.dir, '.astra-motion'), marker);
    for (let i = 0; i < THREE_D_PREWRITE_READ_LIMIT; i++) {
      h.messages.push(toolMessage({ messageID: `msg_${i}`, callID: `c${i}`, tool: 'read', output: 'x' }));
    }
    return { h, read, file };
  };

  it('replaces the content after 12 reads with no product write', async () => {
    const { h, read, file } = await prime('3d\n');
    const result = await read.run({ filePath: file }, h.ctx);
    expect(result.output).toBe(
      [
        `<path>${file}</path>`,
        '<type>file</type>',
        '<content>',
        '3D BUILD CHECKPOINT: exploration budget exhausted before the first product-code write.',
        'Stop surveying the starter library. Implement the first vertical slice now: write the custom scene/product component and mount it from the page.',
        'Keep that first pass minimal and runnable. After a write under app/, components/, or src/, source reads resume for bounded polish and verification.',
        'Do not wait for a user response inside this build turn.',
        '</content>',
      ].join('\n'),
    );
    expect(result.metadata).toEqual({
      preview: '3D build checkpoint: write the first vertical slice before reading more files.',
      truncated: true,
      loaded: [],
    });
  });

  it('does not fire below the limit, without the marker, or for another marker value', async () => {
    const below = await prime('3d');
    below.h.messages.pop();
    expect((await below.read.run({ filePath: below.file }, below.h.ctx)).output).toContain('1: export {}');
    const none = await prime(undefined);
    expect((await none.read.run({ filePath: none.file }, none.h.ctx)).output).toContain('1: export {}');
    const other = await prime('2d');
    expect((await other.read.run({ filePath: other.file }, other.h.ctx)).output).toContain('1: export {}');
  });

  it('resumes after a product-source write (write/edit under app, components or src; apply_patch of source)', async () => {
    for (const [tool, args] of [
      ['write', { filePath: '/app/app/page.tsx' }],
      ['edit', { filePath: '/app/components/Scene.tsx' }],
      ['apply_patch', { patchText: '*** Begin Patch\n*** Update File: src/scene.ts\n@@\n-a\n+b\n*** End Patch' }],
    ] as const) {
      const { h, read, file } = await prime('3d');
      h.messages.push(toolMessage({ messageID: 'msg_w', callID: 'cw', tool, args }));
      expect((await read.run({ filePath: file }, h.ctx)).output, tool).toContain('1: export {}');
    }
  });

  it('a write outside the product directories does not lift the checkpoint', async () => {
    const { h, read, file } = await prime('3d');
    h.messages.push(toolMessage({ messageID: 'msg_w', callID: 'cw', tool: 'write', args: { filePath: '/app/notes.md' } }));
    expect((await read.run({ filePath: file }, h.ctx)).output).toContain('3D BUILD CHECKPOINT');
  });
});

describe('write tool', () => {
  it('creates files and parent directories', async () => {
    const h = makeHarness();
    const file = path.join(h.dir, 'deep', 'er', 'new.txt');
    const result = await writeTool.run({ filePath: file, content: 'hi' }, h.ctx);
    expect(result.output).toBe('Wrote file successfully.');
    expect(result.title).toBe(path.join('deep', 'er', 'new.txt'));
    expect(result.metadata).toEqual({ diagnostics: {}, filepath: file, exists: false });
    expect(await readFile(file, 'utf8')).toBe('hi');
    expect(h.edited).toEqual([file]);
    expect(h.watcher).toEqual([{ file, event: 'add' }]);
    expect(h.asks[0]).toMatchObject({ permission: 'edit', always: ['*'] });
  });

  it('overwrites, reports exists and keeps an existing BOM', async () => {
    const h = makeHarness();
    const file = path.join(h.dir, 'x.txt');
    await writeFile(file, '﻿old');
    const result = await writeTool.run({ filePath: file, content: 'new' }, h.ctx);
    expect(result.metadata['exists']).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('﻿new');
    expect(h.watcher).toEqual([{ file, event: 'change' }]);
  });

  it('resolves relative paths against the working directory and asks for outside paths', async () => {
    const h = makeHarness();
    await writeTool.run({ filePath: 'rel.txt', content: 'r' }, h.ctx);
    expect(await readFile(path.join(h.dir, 'rel.txt'), 'utf8')).toBe('r');
    const other = makeHarness();
    await writeTool.run({ filePath: path.join(other.dir, 'o.txt'), content: 'o' }, h.ctx);
    expect(h.asks.map((a) => a.permission)).toEqual(['edit', 'external_directory', 'edit']);
  });

  it('writes nothing when the ask is rejected', async () => {
    const h = makeHarness({ ask: async () => Promise.reject(new Error('nope')) });
    const file = path.join(h.dir, 'no.txt');
    await expect(writeTool.run({ filePath: file, content: 'x' }, h.ctx)).rejects.toThrow('nope');
    await expect(readFile(file)).rejects.toThrow();
  });
});
