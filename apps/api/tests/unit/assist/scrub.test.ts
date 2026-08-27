// Tests for the assist secret scrubber.
//
// The interesting assertions here are the NEGATIVE ones — the shapes that must
// come out unchanged. A scrubber that redacts everything passes every "does it
// redact X" test and is useless, because an explanation of code with the
// identifiers removed is not an explanation.

import { describe, it, expect } from 'vitest';
import { scrubSecrets, containsSecret, REDACTED } from '../../../src/services/assist/scrub.js';

/** Asserts the literal is gone AND that something was counted. */
function expectRedacted(input: string, secret: string): string {
  const out = scrubSecrets(input);
  expect(out.text).not.toContain(secret);
  expect(out.text).toContain(REDACTED);
  expect(out.redactions).toBeGreaterThan(0);
  return out.text;
}

describe('scrubSecrets — provider-prefixed credentials', () => {
  it('redacts an OpenAI-style key', () => {
    expectRedacted('const c = new OpenAI({ apiKey: "sk-proj-AbCdEf0123456789xyz" });', 'sk-proj-AbCdEf');
  });

  it('redacts a SHORT sk- key, which the pre-push scanner deliberately misses', () => {
    // secret-scan.ts requires 16+ chars because it looks at whole repositories.
    // Here the input is a file someone is editing and `sk-abc123` in a scratch
    // .env is the canonical leak.
    expectRedacted('OPENAI_API_KEY=sk-abc123', 'sk-abc123');
  });

  it('redacts an OpenRouter key', () => {
    expectRedacted('key = "sk-or-v1-2975f7200bb82c15750038eab621b5ef"', 'sk-or-v1-2975');
  });

  it('redacts a GitHub PAT (classic and fine-grained)', () => {
    expectRedacted('token: ghp_AbCdEfGhIjKlMnOpQrStUvWxYz012345', 'ghp_AbCdEf');
    expectRedacted('token: github_pat_11ABCDEFG0abcdefghijkl_ZZZZ', 'github_pat_11ABCDEFG');
  });

  it('redacts every AWS key-id prefix in the family, not just AKIA', () => {
    for (const prefix of ['AKIA', 'ASIA', 'AROA', 'AIPA', 'AIDA', 'ABIA', 'ACCA']) {
      const id = `${prefix}IOSFODNN7EXAMPLE`;
      expectRedacted(`aws_access_key_id = ${id}`, id);
    }
  });

  it('redacts an AWS key that does NOT start at offset 0', () => {
    // The source's replacement callback was arity-broken for this pattern: with
    // a non-zero offset it returned `offset + wholeInput + [REDACTED] +
    // wholeInput`, i.e. it emitted the secret twice instead of removing it. This
    // test is that bug, pinned.
    const out = scrubSecrets('some leading text AKIAIOSFODNN7EXAMPLE trailing');
    expect(out.text).toBe(`some leading text ${REDACTED} trailing`);
    expect(out.redactions).toBe(1);
  });

  it('redacts a Google API key, a Slack token and a Stripe key', () => {
    expectRedacted('AIzaSyD-0123456789abcdefghijklmnopqrstuvw', 'AIzaSyD-');
    expectRedacted('xoxb-1234567890-abcdefghijkl', 'xoxb-1234567890');
    expectRedacted('const s = "sk_live_51AbCdEfGhIjKlMnOp"', 'sk_live_51AbCdEf');
  });

  it('redacts a JWT', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expectRedacted(`Authorization = "${jwt}"`, jwt);
  });
});

describe('scrubSecrets — structural shapes', () => {
  it('keeps the Bearer label and drops the value', () => {
    const out = scrubSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345');
    expect(out.text).toBe(`Authorization: Bearer ${REDACTED}`);
  });

  it('removes a whole PEM block, not just its header', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAx7Zq0Zt0oB2Vh8JLKQ',
      'k9dTn2FgP0aQeR3sT4uV5wX6yZ7A8bC9dE',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const out = scrubSecrets(`const key = \`${pem}\`;`);
    expect(out.text).toBe(`const key = \`${REDACTED}\`;`);
    expect(out.text).not.toContain('MIIEowIBAAKC');
  });

  it('redacts the password in a DSN but keeps the scheme, user and host', () => {
    const out = scrubSecrets('DB=postgres://app:hunter2secret@db.internal:5432/vessel');
    // The env rule fires first on `DB=` ... it does not: `DB` carries no
    // credential keyword, so the DSN rule is the one that must do the work.
    expect(out.text).toBe(`DB=postgres://app:${REDACTED}@db.internal:5432/vessel`);
  });

  it('redacts a quoted, labelled assignment of a long value', () => {
    const out = scrubSecrets('client_secret: "GOCSPX-aBcDeFgHiJkLmNoPqRsTuVwXyZ01"');
    expect(out.text).toContain(REDACTED);
    expect(out.text).not.toContain('GOCSPX-aBcDeFgHiJk');
  });
});

describe('scrubSecrets — .env-ish assignments', () => {
  it('redacts an uppercase credential assignment and keeps the NAME', () => {
    const out = scrubSecrets('OPENAI_API_KEY=sk-abc123');
    expect(out.text).toBe(`OPENAI_API_KEY=${REDACTED}`);
  });

  it('handles `export` and surrounding whitespace', () => {
    const out = scrubSecrets('  export AWS_SECRET_ACCESS_KEY = wJalrXUtnFEMI/K7MDENG');
    expect(out.text).toBe(`  export AWS_SECRET_ACCESS_KEY=${REDACTED}`);
  });

  it('scrubs every line of a multi-line .env, and leaves non-credential keys alone', () => {
    const env = ['PORT=3000', 'NODE_ENV=production', 'STRIPE_SECRET_KEY=sk_live_51AbCdEfGhIjKl', 'API_TOKEN=zzz'].join(
      '\n',
    );
    const out = scrubSecrets(env);
    expect(out.text).toBe(
      ['PORT=3000', 'NODE_ENV=production', `STRIPE_SECRET_KEY=${REDACTED}`, `API_TOKEN=${REDACTED}`].join('\n'),
    );
  });

  it('leaves an EMPTY credential assignment alone — the emptiness is often the bug', () => {
    expect(scrubSecrets('OPENAI_API_KEY=').text).toBe('OPENAI_API_KEY=');
    expect(scrubSecrets('OPENAI_API_KEY=').redactions).toBe(0);
  });

  it('does not fire on a lowercase assignment: `token = tokenize(src)` is code', () => {
    const src = 'token = tokenize(src)\nsecret = compute(x)';
    expect(scrubSecrets(src).text).toBe(src);
  });

  it('requires the credential word on an underscore boundary', () => {
    // `MONKEY` contains `KEY`. A substring test redacts this line and teaches
    // people the scrubber is broken.
    expect(scrubSecrets('MONKEY_COUNT=12').text).toBe('MONKEY_COUNT=12');
    expect(scrubSecrets('TURKEY=3').text).toBe('TURKEY=3');
  });
});

describe('scrubSecrets — what must survive', () => {
  it.each([
    'const total = items.reduce((a, b) => a + b.price, 0);',
    'import { useState } from "react";',
    'password must be at least 8 characters long',
    'if (user.password !== hash) throw new Error("bad credentials");',
    'const sha = "sha512-abcdefghijklmnop";',
    'export const API_BASE_URL = "https://api.example.com";',
    'https://user@github.com/org/repo.git',
  ])('leaves ordinary source untouched: %s', (line) => {
    const out = scrubSecrets(line);
    expect(out.text).toBe(line);
    expect(out.redactions).toBe(0);
  });

  it('returns empty input unchanged rather than throwing', () => {
    expect(scrubSecrets('')).toEqual({ text: '', redactions: 0, rules: [] });
  });
});

describe('scrubSecrets — reporting', () => {
  it('counts every occurrence and names the rules that fired', () => {
    const out = scrubSecrets('a AKIAIOSFODNN7EXAMPLE b AKIAIOSFODNN7EXAMPLZ c ghp_AbCdEfGhIjKlMnOpQrStUvWxYz01');
    expect(out.redactions).toBe(3);
    expect(out.rules).toEqual(expect.arrayContaining(['aws_access_key', 'github_token']));
  });

  it('never reports a value, only a rule name', () => {
    const out = scrubSecrets('AKIAIOSFODNN7EXAMPLE');
    expect(out.rules.join(' ')).not.toContain('AKIA');
  });

  it('containsSecret agrees with the count', () => {
    expect(containsSecret('nothing here')).toBe(false);
    expect(containsSecret('AKIAIOSFODNN7EXAMPLE')).toBe(true);
  });
});

describe('scrubSecrets — parity with the pre-push scanner', () => {
  // controller/secret-scan.ts is the OTHER place this codebase decides what a
  // credential looks like. The two cannot share a table (it matches prefixes for
  // a yes/no; this one has to replace) so this test is what stops them drifting:
  // every provider literal that blocks a push must also be redacted here.
  it.each([
    ['private_key', '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----'],
    ['openai_anthropic_key', 'sk-ant-api03-AbCdEfGhIjKlMnOpQrSt'],
    ['aws_access_key', 'AKIAIOSFODNN7EXAMPLE'],
    ['google_api_key', 'AIzaSyD-0123456789abcdefghijklmnopqrstuvw'],
    ['slack_token', 'xoxb-1234567890-abcdefghijkl'],
    ['github_pat', 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz012345'],
    ['database_url', 'mongodb+srv://svc:p4ssw0rdp4ssw0rd@cluster0.mongodb.net'],
    [
      'jwt_token',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    ],
    ['bearer_token', 'Bearer abcdefghijklmnopqrstuvwxyz012345'],
  ])('redacts the %s shape the push scanner blocks', (_name, literal) => {
    const out = scrubSecrets(`value = ${literal}`);
    expect(out.redactions).toBeGreaterThan(0);
    expect(out.text).toContain(REDACTED);
  });
});
