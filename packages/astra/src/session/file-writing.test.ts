import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileWritingTracker, FLUSH_MS, isEnvPath, MAX_ENTRY_CHARS, MAX_FRAME_CHARS, MAX_OLD_STRING_CHARS, type FileWritingFrame } from './file-writing.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const dsJson = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(dsJson).join(', ')}]`;
  return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${dsJson(x)}`).join(', ')}}`;
};
const pieces = (s: string, n: number): string[] => Array.from({ length: Math.ceil(s.length / n) }, (_, i) => s.slice(i * n, (i + 1) * n));

function track(tool: 'write' | 'edit' | 'multiedit' | 'write_files'): { frames: FileWritingFrame[]; t: FileWritingTracker } {
  const frames: FileWritingFrame[] = [];
  return { frames, t: new FileWritingTracker(tool, (f) => frames.push(f)) };
}

/** Rebuilds `{index: {field: text}}` by the offset rule and checks the per-entry order start -> delta* -> end. */
function rebuild(frames: FileWritingFrame[]): Record<number, { path?: string; op?: string; fields: Record<string, string>; last: string }> {
  const out: Record<number, { path?: string; op?: string; fields: Record<string, string>; last: string }> = {};
  for (const f of frames) {
    const e = (out[f.index] ??= { fields: {}, last: '' });
    if (f.phase === 'start') {
      expect(e.last, 'start first').toBe('');
      e.path = f.path as string;
      e.op = f.op as string;
    } else if (f.phase === 'delta') {
      expect(['start', 'delta']).toContain(e.last);
      const field = f.field as string;
      e.fields[field] = (e.fields[field] ?? '').slice(0, f.offset) + (f.text as string);
      expect((e.fields[field] as string).length).toBe((f.offset as number) + (f.text as string).length);
    } else expect(['start', 'delta']).toContain(e.last);
    e.last = f.phase;
  }
  return out;
}

describe('FileWritingTracker', () => {
  it('write: start once the path is known, deltas coalesced per 40 ms, end when the object closes', () => {
    const { frames, t } = track('write');
    const content = 'const a = "x";\nline é 😀\n'.repeat(10);
    const json = dsJson({ filePath: '/app/src/a.ts', content });
    const chunks = pieces(json, 3);
    // path (the first ~28 chars) arrives, then the content trickles in: 3 chars every 2 ms
    for (const c of chunks) {
      t.feed(c);
      vi.advanceTimersByTime(2);
    }
    vi.advanceTimersByTime(FLUSH_MS);
    const e = rebuild(frames)[0];
    expect(e?.path).toBe('/app/src/a.ts');
    expect(e?.op).toBe('write');
    expect(e?.fields['content']).toBe(content);
    expect(e?.last).toBe('end');
    expect(frames[0]?.phase).toBe('start');
    // 2 ms per chunk, 40 ms windows: far fewer delta frames than chunks
    const deltas = frames.filter((f) => f.phase === 'delta');
    expect(deltas.length).toBeLessThan(chunks.length / 5);
    expect(frames.filter((f) => f.phase === 'end')).toHaveLength(1);
  });

  it('publishes at most one flush per 40 ms window (frames/s <= 25 for a steady stream)', () => {
    const stamps: number[] = [];
    const t = new FileWritingTracker('write', (f) => f.phase === 'delta' && stamps.push(Date.now()));
    t.feed('{"filePath": "/a.ts", "content": "');
    for (let ms = 0; ms < 2000; ms++) {
      t.feed('abc');
      vi.advanceTimersByTime(1);
    }
    t.close();
    expect(stamps.length).toBeLessThanOrEqual(2000 / FLUSH_MS + 1);
    expect(stamps.length).toBeGreaterThan(2000 / FLUSH_MS - 5);
  });

  it('splits a large backlog into frames of at most 8 KB without cutting a surrogate pair', () => {
    const { frames, t } = track('write');
    const content = '😀'.repeat(MAX_FRAME_CHARS); // 16 K UTF-16 units: the cut at 8192 would fall between a pair if it were naive
    t.feed(JSON.stringify({ filePath: '/a.ts', content }));
    vi.advanceTimersByTime(FLUSH_MS);
    const deltas = frames.filter((f) => f.phase === 'delta');
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    for (const d of deltas) {
      expect((d.text as string).length).toBeLessThanOrEqual(MAX_FRAME_CHARS);
      expect(/[\ud800-\udbff]$/.test(d.text as string)).toBe(false);
    }
    expect(rebuild(frames)[0]?.fields['content']).toBe(content);
  });

  it('path after the content: text is held, then replayed as a delta right after start', () => {
    const { frames, t } = track('write');
    t.feed('{"content": "hello\\nworld", "filePath": "/app/b.ts"}');
    expect(frames.map((f) => f.phase)).toEqual(['start', 'delta', 'end']);
    expect(frames[1]).toMatchObject({ field: 'content', offset: 0, text: 'hello\nworld' });
  });

  it('write_files: one entry per file, in order, each with its own offsets and end', () => {
    const { frames, t } = track('write_files');
    const files = [{ filePath: '/a.ts', content: 'A\n"q"' }, { filePath: '/b.ts', content: 'B😀' }];
    for (const c of pieces(dsJson({ files }), 5)) t.feed(c);
    t.close();
    const out = rebuild(frames);
    expect(out[0]).toMatchObject({ path: '/a.ts', fields: { content: 'A\n"q"' }, last: 'end' });
    expect(out[1]).toMatchObject({ path: '/b.ts', fields: { content: 'B😀' }, last: 'end' });
    expect(frames.findIndex((f) => f.index === 1)).toBeGreaterThan(frames.findIndex((f) => f.index === 0 && f.phase === 'end') - 1);
  });

  it('edit and multiedit stream oldString then newString; oldString is capped at 16 KB', () => {
    const e1 = track('edit');
    e1.t.feed(dsJson({ filePath: '/a.ts', oldString: 'old\n', newString: 'new\n', replaceAll: false }));
    expect(rebuild(e1.frames)[0]).toMatchObject({ op: 'edit', fields: { oldString: 'old\n', newString: 'new\n' }, last: 'end' });
    expect(e1.frames.filter((f) => f.phase === 'delta').map((f) => f.field)).toEqual(['oldString', 'newString']);

    const big = 'o'.repeat(MAX_OLD_STRING_CHARS + 500);
    const e2 = track('edit');
    e2.t.feed(dsJson({ filePath: '/a.ts', oldString: big, newString: 'n' }));
    expect(rebuild(e2.frames)[0]?.fields).toEqual({ oldString: 'o'.repeat(MAX_OLD_STRING_CHARS), newString: 'n' });
    expect(e2.frames.at(-1)?.phase).toBe('end');

    const m = track('multiedit');
    m.t.feed(dsJson({ edits: [{ filePath: '/a.ts', oldString: 'x', newString: 'y' }, { filePath: '/a.ts', oldString: 'y', newString: 'z' }] }));
    const out = rebuild(m.frames);
    expect(out[0]?.fields).toEqual({ oldString: 'x', newString: 'y' });
    expect(out[1]?.fields).toEqual({ oldString: 'y', newString: 'z' });
  });

  it('skips .env files completely: no start, no delta, no end, also with the path last', () => {
    for (const file of ['/app/.env', '/app/.env.local', 'C:\\app\\prod.env', '/app/.ENV.production']) {
      expect(isEnvPath(file), file).toBe(true);
      const a = track('write');
      a.t.feed(JSON.stringify({ filePath: file, content: 'SECRET=1\n' }));
      a.t.close();
      vi.advanceTimersByTime(FLUSH_MS);
      expect(a.frames, file).toEqual([]);
      const b = track('write');
      b.t.feed(JSON.stringify({ content: 'SECRET=1\n', filePath: file }));
      b.t.close();
      vi.advanceTimersByTime(FLUSH_MS);
      expect(b.frames, `${file} (path last)`).toEqual([]);
    }
    expect(isEnvPath('/app/environment.ts')).toBe(false);
    expect(isEnvPath('/app/.envelope.txt')).toBe(true); // basename starts with .env: skipped on purpose, a false positive is harmless
    // the .env entry of a write_files call is skipped, its neighbour is not
    const m = track('write_files');
    m.t.feed(dsJson({ files: [{ filePath: '/a/.env', content: 'S=1' }, { filePath: '/a/ok.ts', content: 'ok' }] }));
    expect(rebuild(m.frames)[0]).toBeUndefined();
    expect(rebuild(m.frames)[1]).toMatchObject({ path: '/a/ok.ts', fields: { content: 'ok' }, last: 'end' });
  });

  it('abort: a cut call (input ended before the object closed) aborts the open entry, flushing what was decoded', () => {
    const { frames, t } = track('write');
    t.feed('{"filePath": "/a.ts", "content": "partial te');
    t.close();
    expect(frames.map((f) => f.phase)).toEqual(['start', 'delta', 'abort']);
    expect(frames[1]).toMatchObject({ text: 'partial te' });
    expect(frames[2]).toMatchObject({ reason: 'cut' });
    vi.advanceTimersByTime(1000);
    t.feed('more');
    expect(frames).toHaveLength(3); // closed: nothing after the abort, no stray timer
    expect(vi.getTimerCount()).toBe(0);
  });

  it('abort in write_files: finished entries keep their end, only the open one is aborted; nothing for an entry without a path', () => {
    const { frames, t } = track('write_files');
    t.feed('{"files": [{"filePath": "/a.ts", "content": "A"}, {"filePath": "/b.ts", "content": "B');
    t.close();
    expect(frames.filter((f) => f.index === 0).map((f) => f.phase)).toEqual(['start', 'delta', 'end']);
    expect(frames.filter((f) => f.index === 1).map((f) => f.phase)).toEqual(['start', 'delta', 'abort']);
    const none = track('write');
    none.t.feed('{"content": "no path yet');
    none.t.close();
    expect(none.frames).toEqual([]);
  });

  it('too large: after 256 KB one abort frame with reason too_large, then silence', () => {
    const { frames, t } = track('write');
    t.feed('{"filePath": "/a.ts", "content": "');
    const row = 'x'.repeat(1000);
    for (let i = 0; i < 300; i++) t.feed(row);
    t.feed('"}');
    t.close();
    vi.advanceTimersByTime(FLUSH_MS);
    const aborts = frames.filter((f) => f.phase === 'abort');
    expect(aborts).toEqual([{ index: 0, phase: 'abort', reason: 'too_large' }]);
    const streamed = frames.filter((f) => f.phase === 'delta').reduce((n, f) => n + (f.text as string).length, 0);
    expect(streamed).toBe(MAX_ENTRY_CHARS);
    expect(frames.at(-1)?.phase).toBe('abort');
  });

  it('ignores garbage and non-entry fields without throwing', () => {
    const { frames, t } = track('multiedit');
    t.feed('{"junk": "zzz", "edits": [1, "s", {"filePath": "/a.ts", "newString": "n", "other": {"x": "y"}}], "z": [{"filePath": "/q"}]}');
    t.close();
    expect(rebuild(frames)[2]).toMatchObject({ path: '/a.ts', fields: { newString: 'n' }, last: 'end' });
    expect(Object.keys(rebuild(frames))).toEqual(['2']);
  });
});
