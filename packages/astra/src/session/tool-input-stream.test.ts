import { describe, expect, it } from 'vitest';
import { JsonStringStream, type JsonPath, type JsonStrEvent } from './tool-input-stream.js';

const key = (path: JsonPath): string => path.join('.');

/** Feeds `chunks` and returns decoded text per path plus the event list. */
function run(chunks: string[]): { text: Map<string, string>; events: JsonStrEvent[] } {
  const stream = new JsonStringStream();
  const events = chunks.flatMap((c) => stream.push(c));
  const text = new Map<string, string>();
  for (const e of events) if (e.type === 'chunk') text.set(key(e.path), (text.get(key(e.path)) ?? '') + e.text);
  return { text, events };
}
const whole = (s: string): string[] => [s];
const chars = (s: string): string[] => [...s].flatMap((c) => (c.length === 2 ? [c[0] as string, c[1] as string] : [c]));

// seeded PRNG (mulberry32): the property test is reproducible
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = ['a', 'b', ' ', '\n', '\t', '\r', '"', '\\', '/', '\u0008', '\u000c', '\u0001', 'é', '€', '😀', '𝄞', '{', '}', '[', ']', ',', ':', '\\n', '\\u00e9'];
function randString(r: () => number): string {
  const n = Math.floor(r() * 40);
  let s = '';
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(r() * ALPHABET.length)];
  return s;
}
function randValue(r: () => number, depth: number): unknown {
  const k = r();
  if (k < 0.45 || depth > 3) return randString(r);
  if (k < 0.55) return Math.floor(r() * 1000) - 500;
  if (k < 0.6) return r() < 0.5;
  if (k < 0.65) return null;
  if (k < 0.8) return Array.from({ length: Math.floor(r() * 4) }, () => randValue(r, depth + 1));
  const o: Record<string, unknown> = {};
  for (let i = 0; i < Math.floor(r() * 5); i++) o[randString(r).slice(0, 8) || `k${i}`] = randValue(r, depth + 1);
  return o;
}
/** expected decoded text per string-leaf path; keys with `.` in the name are fine because both sides join the same way */
function leaves(value: unknown, path: JsonPath, out: Map<string, string>): void {
  if (typeof value === 'string') out.set(key(path), value);
  else if (Array.isArray(value)) value.forEach((v, i) => leaves(v, [...path, i], out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) leaves(v, [...path, k], out);
}
/** Python-style separators like DeepSeek streams them */
function dsJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(dsJson).join(', ')}]`;
  return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${dsJson(x)}`).join(', ')}}`;
}
const escapeAll = (json: string): string => json.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
function randomSplit(s: string, r: () => number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; ) {
    const n = 1 + Math.floor(r() * (r() < 0.3 ? 12 : 3));
    out.push(s.slice(i, i + n));
    i += n;
  }
  return out;
}

describe('JsonStringStream', () => {
  it('property: random JSON, random splits, three serialisations reproduce JSON.parse values exactly', () => {
    const r = rng(20261018);
    for (let round = 0; round < 400; round++) {
      const root = { files: [randValue(r, 1), randValue(r, 1)], content: randString(r), n: round, nested: randValue(r, 0) };
      const expected = new Map<string, string>();
      leaves(JSON.parse(JSON.stringify(root)), [], expected);
      for (const text of [JSON.stringify(root), dsJson(root), escapeAll(JSON.stringify(root))]) {
        const { text: got } = run(randomSplit(text, r));
        // a path with no characters yields no chunk event: compare non-empty strings, and open/close for the empty ones
        for (const [p, v] of expected) expect(got.get(p) ?? '', `${p} of ${text}`).toBe(v);
        expect([...got.keys()].every((p) => expected.has(p))).toBe(true);
        // every split yields the same result as one whole chunk
        expect(run(whole(text)).text).toEqual(got);
      }
    }
  });

  it('decodes every escape, also split one character at a time', () => {
    const value = 'q"\\/\b\f\n\r\t é € 😀 \u0001';
    const json = JSON.stringify({ a: value });
    for (const chunks of [whole(json), chars(json), [...json]]) expect(run(chunks).text.get('a')).toBe(value);
    // forced \uXXXX with a surrogate pair split between the two escapes and inside each escape
    const esc = '{"a":"x\\ud83d\\ude00y"}';
    for (let cut = 1; cut < esc.length; cut++) expect(run([esc.slice(0, cut), esc.slice(cut)]).text.get('a')).toBe('x😀y');
  });

  it('never ends a chunk inside a surrogate pair', () => {
    const stream = new JsonStringStream();
    const chunks: string[] = [];
    for (const part of ['{"a":"x\\ud83d', '\\ude00', '😀', '\ud834', '\udd1e"}']) {
      for (const e of stream.push(part)) if (e.type === 'chunk') chunks.push(e.text);
    }
    expect(chunks.join('')).toBe('x😀😀𝄞');
    for (const c of chunks) expect(/[\ud800-\udbff]$/.test(c)).toBe(false);
  });

  it('write: path after the content, DeepSeek spacing, events in order', () => {
    const json = '{"content": "line1\\nline2", "filePath": "/app/a.ts"}';
    const { text, events } = run(chars(json));
    expect(text.get('content')).toBe('line1\nline2');
    expect(text.get('filePath')).toBe('/app/a.ts');
    expect(events.filter((e) => e.type === 'open').map((e) => key(e.path))).toEqual(['content', 'filePath']);
    expect(events.at(-1)).toEqual({ type: 'exit', path: [] });
  });

  it('write_files / multiedit: one entry per array element, exit per element, non-string values skipped', () => {
    const files = { files: [{ filePath: '/a', content: 'A', size: 12, ok: true, meta: null }, { filePath: '/b', content: 'B2' }] };
    const r1 = run(randomSplit(dsJson(files), rng(1)));
    expect(Object.fromEntries(r1.text)).toEqual({ 'files.0.filePath': '/a', 'files.0.content': 'A', 'files.1.filePath': '/b', 'files.1.content': 'B2' });
    expect(r1.events.filter((e) => e.type === 'exit').map((e) => key(e.path))).toEqual(['files.0', 'files.1', 'files', '']);
    const edits = { edits: [{ filePath: '/a', oldString: 'x', newString: 'y' }, { filePath: '/a', oldString: 'y', newString: 'z\n' }], replaceAll: false };
    expect(Object.fromEntries(run(chars(JSON.stringify(edits))).text)).toEqual({
      'edits.0.filePath': '/a', 'edits.0.oldString': 'x', 'edits.0.newString': 'y',
      'edits.1.filePath': '/a', 'edits.1.oldString': 'y', 'edits.1.newString': 'z\n',
    });
  });

  it('truncated input: yields what was decoded, no close, no throw', () => {
    const { text, events } = run(['{"filePath": "/a", "content": "abc\\']);
    expect(text.get('content')).toBe('abc'); // the escape is still open
    expect(events.some((e) => e.type === 'close' && key(e.path) === 'content')).toBe(false);
    expect(run(['{"a": "x\\u00', 'e']).text.get('a')).toBe('x');
    expect(run(['{"a": 12', '3, "b": "y"']).text.get('b')).toBe('y');
    expect(() => run(['}}]]"::', ',,{{"a":\\u12zz"}'])).not.toThrow();
  });
});
