import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ascending, descending, newEventId, newMessageId, newPartId, newPermissionId, newQuestionId, newSessionId } from './index.js';

const ID_RE = /^(ses|msg|prt|per|que|evt|tool)_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

// Copy of the host's createEngineMessageId (src/services/project/prompt-queue.ts).
let hostTs = 0;
let hostCounter = 0;
function hostMessageId(now = Date.now()): string {
  if (now !== hostTs) {
    hostTs = now;
    hostCounter = 0;
  }
  hostCounter += 1;
  const encoded = (BigInt(now) * 0x1000n + BigInt(hostCounter)) & 0xffffffffffffn;
  let suffix = '';
  for (const byte of randomBytes(14)) suffix += BASE62[byte % 62];
  return `msg_${encoded.toString(16).padStart(12, '0')}${suffix}`;
}

describe('ids', () => {
  it('uses the expected prefixes and format', () => {
    expect(newSessionId()).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(newMessageId()).toMatch(/^msg_/);
    expect(newPartId()).toMatch(/^prt_/);
    expect(newPermissionId()).toMatch(/^per_/);
    expect(newQuestionId()).toMatch(/^que_/);
    expect(newEventId()).toMatch(/^evt_/);
    for (const id of [newSessionId(), newMessageId(), newPartId()]) expect(id).toMatch(ID_RE);
    expect(newMessageId()).toHaveLength(4 + 12 + 14);
  });

  it('ascending ids are strictly increasing, including 10k in one burst', () => {
    let prev = '';
    for (let i = 0; i < 10_000; i++) {
      const id = ascending('msg');
      expect(id > prev).toBe(true);
      prev = id;
    }
  });

  it('descending ids are strictly decreasing', () => {
    let prev = '~';
    for (let i = 0; i < 5_000; i++) {
      const id = descending('ses');
      expect(id < prev).toBe(true);
      prev = id;
    }
  });

  it('stays monotonic when the clock steps backwards or one ms overflows the counter', () => {
    const base = Date.now() + 10_000_000;
    const a = ascending('prt', base);
    const b = ascending('prt', base - 5_000);
    expect(b > a).toBe(true);
    let prev = b;
    for (let i = 0; i < 9_000; i++) {
      const id = ascending('prt', base);
      expect(id > prev).toBe(true);
      prev = id;
    }
  });

  it('orders against host-generated msg ids across milliseconds', () => {
    const t = Date.now() + 20_000_000;
    const host1 = hostMessageId(t);
    const ours = ascending('msg', t + 1);
    const host2 = hostMessageId(t + 2);
    expect(host1).toMatch(ID_RE);
    expect(host1 < ours).toBe(true);
    expect(ours < host2).toBe(true);
  });
});
