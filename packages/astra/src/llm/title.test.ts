import { describe, expect, it } from 'vitest';
import type { ModelMessage } from 'ai';
import { capTitleBody, TITLE_BODY_CHARS } from './title.js';

const chars = (ms: ModelMessage[]): number =>
  ms.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : (m.content as { text?: string }[]).reduce((k, p) => k + (p.text?.length ?? 0), 0)), 0);

describe('capTitleBody', () => {
  it('cuts a long first message to the budget, across string and part messages', () => {
    const out = capTitleBody([
      { role: 'user', content: 'a'.repeat(1500) },
      { role: 'user', content: [{ type: 'text', text: 'b'.repeat(5000) }, { type: 'file', data: 'x', mediaType: 'image/png' }] },
      { role: 'user', content: 'c'.repeat(100) },
    ]);
    expect(chars(out)).toBe(TITLE_BODY_CHARS);
    expect(out).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain('"file"');
  });
  it('leaves a short message untouched', () => {
    const msgs: ModelMessage[] = [{ role: 'user', content: 'Build a habit tracker' }];
    expect(capTitleBody(msgs)).toEqual(msgs);
  });
});
