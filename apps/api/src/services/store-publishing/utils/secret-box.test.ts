// Secret box — the crypto guarding store credentials and signing keystores.
//
// This is worth real test coverage because a silent failure here is expensive:
// a keystore that cannot be decrypted costs the user a multi-day, Owner-only
// upload-key reset with Google, and there is no way to re-derive it.

import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';

import {
  decryptBytes,
  decryptString,
  encryptBytes,
  encryptString,
  generateKeystorePassword,
} from './secret-box.js';

const KEY = randomBytes(32).toString('base64');
const OTHER_KEY = randomBytes(32).toString('base64');

describe('secret-box', () => {
  it('round-trips a UTF-8 string', () => {
    const plaintext = '{"type":"service_account","client_email":"a@b.iam.gserviceaccount.com"}';
    expect(decryptString(encryptString(plaintext, KEY), KEY)).toBe(plaintext);
  });

  it('round-trips arbitrary bytes (a keystore is not UTF-8)', () => {
    const keystore = randomBytes(2048);
    const restored = decryptBytes(encryptBytes(keystore, KEY), KEY);
    expect(restored.equals(keystore)).toBe(true);
  });

  it('produces a different ciphertext each time (fresh IV)', () => {
    const a = encryptString('same input', KEY);
    const b = encryptString('same input', KEY);
    expect(a).not.toBe(b);
    expect(decryptString(a, KEY)).toBe(decryptString(b, KEY));
  });

  it('emits the iv:authTag:ciphertext hex shape the other integrations use', () => {
    const parts = encryptString('x', KEY).split(':');
    expect(parts).toHaveLength(3);
    expect(parts[0]).toMatch(/^[0-9a-f]{24}$/); // 12-byte IV
    expect(parts[1]).toMatch(/^[0-9a-f]{32}$/); // 16-byte GCM tag
  });

  it('refuses to decrypt with the wrong key', () => {
    const payload = encryptString('secret', KEY);
    expect(() => decryptString(payload, OTHER_KEY)).toThrowError(/could not be decrypted/i);
  });

  it('refuses a tampered ciphertext (GCM authentication)', () => {
    const [iv, tag, data] = encryptString('secret', KEY).split(':') as [string, string, string];
    const flipped = data.startsWith('0') ? `1${data.slice(1)}` : `0${data.slice(1)}`;
    expect(() => decryptString(`${iv}:${tag}:${flipped}`, KEY)).toThrowError(
      /could not be decrypted/i,
    );
  });

  it('rejects a malformed payload rather than throwing a raw crypto error', () => {
    expect(() => decryptString('not-a-valid-payload', KEY)).toThrowError(/malformed/i);
  });

  it('names the missing key as a configuration problem', () => {
    expect(() => encryptString('x', '')).toThrowError(/no encryption key/i);
  });

  it('rejects a key that is not 32 bytes', () => {
    const short = randomBytes(16).toString('base64');
    expect(() => encryptString('x', short)).toThrowError(/32 bytes/);
  });

  it('generates keystore passwords that survive shell and Gradle argument passing', () => {
    for (let i = 0; i < 20; i++) {
      const password = generateKeystorePassword();
      expect(password.length).toBeGreaterThanOrEqual(24);
      // base64url only — no quotes, spaces, backslashes, or shell metacharacters,
      // because this value is passed to keytool and Gradle as an argument.
      expect(password).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it('makes every generated password distinct', () => {
    const seen = new Set(Array.from({ length: 50 }, () => generateKeystorePassword()));
    expect(seen.size).toBe(50);
  });
});
