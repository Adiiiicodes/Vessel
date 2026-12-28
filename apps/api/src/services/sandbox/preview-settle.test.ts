import { describe, expect, it } from 'vitest';
import { servedHtmlFingerprint, waitForServedRevision } from './preview-settle.js';

function clock(): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

describe('waitForServedRevision', () => {
  it('waits out the recompile: settles only after the fingerprint stops changing', async () => {
    const c = clock();
    // The preview answers the old revision, then recompiles twice, then stays on the new one.
    const seq = ['old', 'old', 'old', 'v1', 'v1', 'v2', 'v2', 'v2', 'v2', 'v2', 'v2', 'v2', 'v2'];
    let i = 0;
    const result = await waitForServedRevision({ ...c, fingerprint: async () => seq[Math.min(i++, seq.length - 1)]! });
    expect(result).toBe('settled');
    // v2 first seen at poll index 5 (t = 2500); quiet 1500 ms later at the earliest.
    expect(c.now()).toBeGreaterThanOrEqual(4_000);
  });

  it('does not settle on a quiet server before the minimum wait', async () => {
    const c = clock();
    await waitForServedRevision({ ...c, fingerprint: async () => 'same', minWaitMs: 3_000, quietMs: 500 });
    expect(c.now()).toBeGreaterThanOrEqual(3_000);
  });

  it('times out when the preview never answers, and honours an abort', async () => {
    const c = clock();
    expect(await waitForServedRevision({ ...c, fingerprint: async () => null, timeoutMs: 5_000 })).toBe('timeout');
    expect(await waitForServedRevision({ ...clock(), fingerprint: async () => 'x', aborted: () => true })).toBe('aborted');
  });

  it('treats a throwing probe as not answering', async () => {
    const c = clock();
    expect(await waitForServedRevision({ ...c, fingerprint: async () => { throw new Error('refused'); }, timeoutMs: 2_000 })).toBe('timeout');
  });
});

describe('servedHtmlFingerprint', () => {
  const page = (v: string, nonce: string, cls = 'a'): string =>
    `<link rel="stylesheet" href="/_next/static/css/app/layout.css?v=${v}"><script nonce="${nonce}" src="/_next/static/chunks/main.js?x=1&v=${v}"></script><div class="${cls}">`;

  it('is the same for two fetches that differ only in the per-request ?v= timestamp and nonce', () => {
    expect(servedHtmlFingerprint(page('1767000000001', 'abc'))).toBe(servedHtmlFingerprint(page('1767000009999', 'xyz')));
  });

  it('still changes when the document itself changes', () => {
    expect(servedHtmlFingerprint(page('1767000000001', 'abc'))).not.toBe(servedHtmlFingerprint(page('1767000000001', 'abc', 'b')));
  });
});
