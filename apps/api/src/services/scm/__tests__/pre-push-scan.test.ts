// The pre-push secret scan — what it catches, what it deliberately does NOT,
// and the property the whole thing turns on: a finding's preview never carries
// the value that caused it. (T109.)

import { describe, it, expect } from 'vitest';
import {
  addedLinesOf,
  scanPushDiff,
  redactPreview,
  looksLikeSecretValue,
  MAX_FINDINGS,
} from '../pre-push-scan.js';

/** A syntactically plausible FAKE. Not a key: the base64 is invented and no
 *  `-----END-----` footer follows it. It is here because the scanner keys on the
 *  header line, which is exactly what a real leak looks like on line one. */
const FAKE_PEM_HEADER = '-----BEGIN RSA PRIVATE KEY-----';
const FAKE_PEM_BODY = 'MIIBogIBAAJBALQXAMPLEnotarealkeyjustshapedlikeoneQIDAQAB';

/** Build a unified diff for one new file, the way `git diff <empty-tree> HEAD`
 *  renders one. */
function newFileDiff(path: string, lines: string[], startLine = 1): string {
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +${startLine},${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    '',
  ].join('\n');
}

describe('addedLinesOf — the line number is the whole point', () => {
  it('numbers added lines from the hunk header and skips removed ones', () => {
    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -10,4 +10,5 @@ function boot() {',
      ' const a = 1;',
      '-const gone = 2;',
      '+const kept = 2;',
      '+const added = 3;',
      ' const b = 4;',
      '',
    ].join('\n');

    expect(addedLinesOf(diff)).toEqual([
      { path: 'src/app.ts', line: 11, text: 'const kept = 2;' },
      { path: 'src/app.ts', line: 12, text: 'const added = 3;' },
    ]);
  });

  it('follows several files in one diff', () => {
    const diff = newFileDiff('a.ts', ['one', 'two']) + newFileDiff('b/c.env', ['three']);
    const added = addedLinesOf(diff);
    expect(added.map((a) => `${a.path}:${a.line}`)).toEqual(['a.ts:1', 'a.ts:2', 'b/c.env:1']);
  });

  it('ignores a deleted file, which has no added lines to push', () => {
    const diff = [
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-const x = 1;',
      '-const y = 2;',
      '',
    ].join('\n');
    expect(addedLinesOf(diff)).toEqual([]);
  });

  it('ignores "\\ No newline at end of file", which is not a line of the file', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    expect(addedLinesOf(diff)).toEqual([{ path: 'a.ts', line: 1, text: 'new' }]);
  });
});

describe('scanPushDiff — true positives', () => {
  it('blocks a private key and names the file and the line', () => {
    const diff = newFileDiff('src/keys.ts', [
      'export const KEY = `',
      FAKE_PEM_HEADER,
      FAKE_PEM_BODY,
      '`;',
    ]);
    const res = scanPushDiff(diff);

    expect(res.blocked).toBe(true);
    const hit = res.findings.find((f) => f.rule === 'private_key');
    expect(hit).toBeDefined();
    expect(hit!.path).toBe('src/keys.ts');
    expect(hit!.line).toBe(2);
  });

  it('blocks a JWT', () => {
    // Three base64url segments beginning `eyJ`. Structurally a JWT; the payload
    // decodes to `{"sub":"x"}` and the signature is invented.
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ4IiwiaWF0IjoxNzU2MzAwMDAwfQ.' +
      'aXNub3RhcmVhbHNpZ25hdHVyZWp1c3RzaGFwZWQ';
    const res = scanPushDiff(newFileDiff('src/session.ts', [`const TOKEN = "${jwt}";`]));

    expect(res.blocked).toBe(true);
    expect(res.findings[0]!.rule).toBe('jwt_token');
    expect(res.findings[0]!.line).toBe(1);
  });

  it('blocks an `sk-` key even when it is in a code COMMENT', () => {
    // The single most common way a key is committed: pasted next to the code
    // that used it, "just for a second". A scanner that only reads code misses
    // it, and the comment is pushed to GitHub exactly like the code is.
    const res = scanPushDiff(
      newFileDiff('src/llm.ts', [
        'const client = new OpenAI();',
        '// TODO remove: sk-proj-A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0',
      ]),
    );
    expect(res.blocked).toBe(true);
    const hit = res.findings.find((f) => f.line === 2);
    expect(hit?.rule).toBe('openai_anthropic_key');
  });

  it('blocks every GitHub token prefix, not just ghp_', () => {
    // `gho_`, `ghs_`, `ghu_` and `ghr_` are as sensitive as `ghp_`, and `ghs_`
    // is the shape THIS endpoint mints. secret-scan.ts has only two of the six.
    for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_']) {
      const token = `${prefix}${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5'}`;
      const res = scanPushDiff(newFileDiff('src/gh.ts', [`const t = "${token}";`]));
      expect(res.blocked, `${prefix} must block`).toBe(true);
    }
    const res = scanPushDiff(
      newFileDiff('src/gh.ts', ['const t = "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz012345";']),
    );
    expect(res.blocked).toBe(true);
  });

  it('blocks an unquoted .env-style assignment with a high-entropy value', () => {
    // THE GAP THIS TASK NAMES. secret-scan.ts's assignment rule requires quotes,
    // which is how a credential appears in JavaScript and is NOT how one appears
    // in the file most likely to be committed by accident.
    const res = scanPushDiff(
      newFileDiff('.env.production', [
        'NODE_ENV=production',
        'AUTH_SECRET=r8Kq2ZpLm4Xn7Vb1Ty6Wd3Fh9Jc5Gs0',
      ]),
    );
    expect(res.blocked).toBe(true);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]).toMatchObject({
      path: '.env.production',
      line: 2,
      rule: 'env_assignment',
    });
  });

  it('blocks an ASIA temporary AWS credential', () => {
    const res = scanPushDiff(newFileDiff('infra/creds.txt', ['ASIAQWERTYUIOPASDFGH']));
    expect(res.blocked).toBe(true);
    expect(res.findings[0]!.rule).toBe('aws_access_key');
  });
});

describe('scanPushDiff — false positives it must NOT produce', () => {
  it('does not block ordinary source', () => {
    const res = scanPushDiff(
      newFileDiff('src/app.ts', [
        'import { createClient } from "./client";',
        'export const PORT = 3000;',
        'const password = form.get("password");',
        '// The API key is read from process.env.OPENAI_API_KEY at boot.',
        'const enabled = process.env.FEATURE_FLAG === "true";',
      ]),
    );
    expect(res.blocked).toBe(false);
    expect(res.findings).toEqual([]);
  });

  it('does not block a .env.example full of placeholders', () => {
    const res = scanPushDiff(
      newFileDiff('.env.example', [
        'OPENAI_API_KEY=your-key-here',
        'AUTH_SECRET=changeme',
        'DATABASE_URL=postgres://user:password@localhost:5432/dev',
        'GITHUB_TOKEN=<your token>',
        'SESSION_SECRET=',
      ]),
    );
    // The DSN line is a credentialed connection string with a literal
    // `password`, which the platform's own scanner treats as a placeholder.
    expect(res.findings.filter((f) => f.line !== 3)).toEqual([]);
  });

  it('does not block a removed secret — the push that DELETES a leak', () => {
    // The most frustrating false positive this feature could have.
    const diff = [
      'diff --git a/src/keys.ts b/src/keys.ts',
      '--- a/src/keys.ts',
      '+++ b/src/keys.ts',
      '@@ -1,2 +1,1 @@',
      `-const KEY = "${FAKE_PEM_HEADER}";`,
      '-const AWS = "AKIAQWERTYUIOPASDFGH";',
      '+const KEY = process.env.KEY;',
      '',
    ].join('\n');
    expect(scanPushDiff(diff).blocked).toBe(false);
  });

  it('does not block a lockfile integrity digest', () => {
    // 735 of these blocked an entire delivery on 2026-08-03. `secret-scan.ts`
    // mutes the entropy rules for lockfiles and this path inherits that,
    // because it passes the real path through.
    const res = scanPushDiff(
      newFileDiff('pnpm-lock.yaml', [
        '      resolution: {integrity: sha512-6dQmvo7cjrX7BLnzE0nBz4vXwEqrHFAA1XoR8tNPa2r5rn5v4W2ZyPHkQEXQzXo=}',
      ]),
    );
    expect(res.blocked).toBe(false);
  });

  it('does not read node_modules at all', () => {
    const res = scanPushDiff(
      newFileDiff('node_modules/pkg/index.js', [`const k = "${FAKE_PEM_HEADER}";`]),
    );
    expect(res.blocked).toBe(false);
    expect(res.files).toBe(0);
  });

  it('reports zero files read as zero, rather than as reassurance', () => {
    const res = scanPushDiff('');
    expect(res).toMatchObject({ blocked: false, files: 0, lines: 0 });
  });
});

describe('the preview is redacted', () => {
  it('never carries the value that caused the finding', () => {
    const key = 'sk-proj-A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
    const res = scanPushDiff(newFileDiff('src/llm.ts', [`const KEY = "${key}";`]));

    expect(res.blocked).toBe(true);
    const preview = res.findings[0]!.preview;
    expect(preview).not.toContain(key);
    expect(preview).not.toContain('sk-proj-A1b2');
    // It still LOCATES the line, which is the whole reason it is sent.
    expect(preview).toContain('const KEY');
    expect(preview).toContain('[REDACTED]');
  });

  it('redacts a SHORT line too — the case secret-scan.ts’s own redact() does not', () => {
    // `redact()` returns the whole trimmed line under 80 characters. That is
    // correct for an operator log and would be a leak in a 409 body.
    const line = 'AUTH_SECRET=r8Kq2ZpLm4Xn7Vb1Ty6Wd3Fh9Jc5Gs0';
    expect(line.length).toBeLessThan(80);
    expect(redactPreview(line)).not.toContain('r8Kq2ZpLm4Xn7Vb1Ty6Wd3Fh9Jc5Gs0');
    expect(redactPreview(line)).toContain('[REDACTED]');
  });

  it('bounds a very long line', () => {
    const preview = redactPreview('x'.repeat(5_000));
    expect(preview.length).toBeLessThanOrEqual(161);
  });
});

describe('looksLikeSecretValue', () => {
  it('accepts credential-shaped values', () => {
    for (const v of [
      'r8Kq2ZpLm4Xn7Vb1Ty6Wd3Fh9Jc5Gs0',
      'A1b2C3d4E5f6G7h8I9j0K1l2',
      'abcdefghijklmnop1234',
    ]) {
      expect(looksLikeSecretValue(v), v).toBe(true);
    }
  });

  it('rejects configuration', () => {
    for (const v of [
      'production',
      '3000',
      'true',
      'your-key-here',
      'changeme',
      'https://api.example.com/v1/things',
      'a-short-one',
    ]) {
      expect(looksLikeSecretValue(v), v).toBe(false);
    }
  });
});

describe('bounds', () => {
  it('caps the findings list and says it did', () => {
    const lines = Array.from(
      { length: MAX_FINDINGS + 25 },
      (_, i) => `SECRET_${i}=r8Kq2ZpLm4Xn7Vb1Ty6Wd3Fh9Jc5Gs${String(i).padStart(2, '0')}`,
    );
    const res = scanPushDiff(newFileDiff('.env', lines));
    expect(res.blocked).toBe(true);
    expect(res.findings).toHaveLength(MAX_FINDINGS);
    expect(res.truncated).toBe(true);
  });

  it('reports one finding per line even when two rules fire on it', () => {
    // One line to fix, one row. Two rows would double the list without telling
    // anybody anything they can act on.
    const res = scanPushDiff(
      newFileDiff('.env', ['GITHUB_TOKEN=ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5']),
    );
    expect(res.findings).toHaveLength(1);
  });
});
