// The user can actually log in to the app they just made.
//
// The bug being prevented: the model invented credentials into `.env.local`,
// often copying the auth skill's own example (`owner@example.com` /
// `change-me-to-a-strong-passphrase`), and nobody ever told the user what they
// were. These tests pin the two things that make that impossible — the platform
// generates the values, and the env write merges rather than clobbers.

import { describe, it, expect } from 'vitest';
import {
  generateAppPassword,
  generateSessionSecret,
  buildAppCredentials,
  buildCredentialsEnvScript,
  renderCredentialsPromptBlock,
  renderCredentialsChatMessage,
} from './app-credentials.js';
import { ENV_WRITE_VERIFIED_MARKER } from './env-file-write.js';

describe('generateAppPassword', () => {
  it('is a single alphanumeric token', () => {
    // The user asked for something they can paste simply. A double-click selects
    // one alphanumeric token; a hyphen or symbol breaks that selection up.
    for (let i = 0; i < 200; i++) {
      expect(generateAppPassword()).toMatch(/^[A-Za-z]+\d{4}$/);
    }
  });

  it('contains no character that could break a shell-quoted env line', () => {
    // This value is written into `.env.local` through a printf in a shell exec.
    for (let i = 0; i < 200; i++) {
      expect(generateAppPassword()).not.toMatch(/['"`$\\\r\n\s]/);
    }
  });

  it('never repeats the same word twice', () => {
    // `SwiftSwift1234` reads like the generator is broken.
    for (let i = 0; i < 300; i++) {
      const pw = generateAppPassword();
      const words = pw.replace(/\d+$/, '').match(/[A-Z][a-z]+/g) ?? [];
      expect(new Set(words).size).toBe(words.length);
    }
  });

  it('varies between calls', () => {
    const seen = new Set(Array.from({ length: 100 }, () => generateAppPassword()));
    expect(seen.size).toBeGreaterThan(90);
  });

  it('is long enough to not be trivially guessable', () => {
    expect(generateAppPassword().length).toBeGreaterThanOrEqual(10);
  });
});

describe('generateSessionSecret', () => {
  it('is 64 hex characters', () => {
    expect(generateSessionSecret()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('varies between calls', () => {
    expect(generateSessionSecret()).not.toBe(generateSessionSecret());
  });
});

describe('buildAppCredentials', () => {
  it('uses the operator\'s own email', () => {
    // They already know it, so it is one less thing to have to be told.
    expect(buildAppCredentials('dev@firedolphin.com').email).toBe('dev@firedolphin.com');
  });

  it('never falls back to the auth skill\'s placeholder', () => {
    // `owner@example.com` is the literal string users have been finding in
    // their generated apps. It must never come from us.
    for (const bad of [null, undefined, '', '   ', 'not-an-email']) {
      expect(buildAppCredentials(bad).email).not.toBe('owner@example.com');
      expect(buildAppCredentials(bad).email).toContain('@');
    }
  });

  it('trims a padded email', () => {
    expect(buildAppCredentials('  a@b.com  ').email).toBe('a@b.com');
  });
});

describe('buildCredentialsEnvScript', () => {
  it('merges rather than overwrites .env.local', () => {
    // DATABASE_URL and AUTH_SECRET also live in this file. Clobbering it would
    // take the app's database with it.
    const s = buildCredentialsEnvScript('/app', buildAppCredentials('a@b.com'));
    expect(s).toContain('grep -vE');
    expect(s).toContain('mv -f "$T" .env.local');
    expect(s).not.toMatch(/>\s*\.env\.local\s/);
  });

  it('stages at a path no other writer uses', () => {
    // Both this writer and the DSN writer used to stage at `.env.local.next`, so
    // an overlap could publish a half-built file and lose one side's keys.
    const s = buildCredentialsEnvScript('/app', buildAppCredentials('a@b.com'));
    expect(s).toContain('.env.local.next.creds.$$');
    expect(s).not.toContain('mv .env.local.next .env.local');
  });

  it('proves the keys reached the live file', () => {
    // Silence was the bug: `makeExec` discards exit codes, so a write that could
    // not happen reported success. The marker is the only honest signal.
    const s = buildCredentialsEnvScript('/app', buildAppCredentials('a@b.com'));
    const afterMv = s.slice(s.indexOf('mv -f'));
    expect(afterMv).toContain(`grep -q '^ADMIN_EMAIL=' .env.local`);
    expect(afterMv).toContain(`grep -q '^ADMIN_PASSWORD=' .env.local`);
    expect(afterMv).toContain(`grep -q '^SESSION_SECRET=' .env.local`);
    expect(s).toContain(ENV_WRITE_VERIFIED_MARKER);
  });

  it('replaces only the three keys it owns', () => {
    const s = buildCredentialsEnvScript('/app', buildAppCredentials('a@b.com'));
    expect(s).toContain('ADMIN_EMAIL|ADMIN_PASSWORD|SESSION_SECRET');
    expect(s).not.toContain('DATABASE_URL');
  });

  it('works from a dual project\'s web dir', () => {
    expect(buildCredentialsEnvScript('/app/website', buildAppCredentials('a@b.com'))).toContain(
      '/app/website',
    );
  });

  it('strips anything that could escape the quoted value', () => {
    // The property that matters is CONTAINMENT, not absence of scary words: a
    // payload with no quote, backslash or newline left in it cannot break out of
    // the single-quoted printf argument, so whatever text remains is inert data
    // written into the env file rather than a command the shell runs.
    const s = buildCredentialsEnvScript('/app', {
      email: "evil'; rm -rf /; echo '@x.com",
      password: "pw'&&touch /tmp/pwned&&echo'",
      sessionSecret: "abc'\n\\",
    });
    // The three credential values are the last three single-quoted runs. None
    // may contain a quote, a backslash or a newline — that is what keeps the
    // hostile text on the DATA side of the quote. (The words "rm -rf" do still
    // appear in the command; they appear as characters printf writes into a
    // file, which is inert. Asserting their absence would be testing for scary
    // strings rather than for the property that provides the safety.)
    const args = s.match(/'[^']*'/g) ?? [];
    expect(args.length).toBeGreaterThanOrEqual(3);
    for (const a of args.slice(-3)) {
      expect(a.slice(1, -1)).not.toMatch(/['\\\r\n]/);
    }
    // Quotes must balance, or a value has escaped its argument.
    expect((s.match(/'/g) ?? []).length % 2).toBe(0);
  });
});

describe('renderCredentialsPromptBlock', () => {
  it('forbids the model overwriting the provisioned values', () => {
    // A model that helpfully "sets up auth" over these locks the user out of
    // the app they were just handed a password for.
    const b = renderCredentialsPromptBlock(buildAppCredentials('a@b.com'));
    expect(b).toMatch(/do NOT write your own values over them/i);
    expect(b).toMatch(/locks them out of their own app/i);
  });

  it('does not put the real password in the build prompt', () => {
    // The model has no need for the literal value — it reads process.env — and
    // a secret in the prompt is a secret in every log and token ledger.
    const creds = buildAppCredentials('a@b.com');
    expect(renderCredentialsPromptBlock(creds)).not.toContain(creds.password);
    expect(renderCredentialsPromptBlock(creds)).not.toContain(creds.sessionSecret);
  });

  it('does name the email, which the sign-in page has to match', () => {
    // Not a secret, and the one value the generated code must get exactly right.
    expect(renderCredentialsPromptBlock(buildAppCredentials('dev@firedolphin.com'))).toContain(
      'dev@firedolphin.com',
    );
  });

  it('stops the model building a public sign-up nobody asked for', () => {
    const b = renderCredentialsPromptBlock(buildAppCredentials('a@b.com'));
    expect(b).toMatch(/Do NOT build a public sign-up/i);
  });

  it('forbids adding an auth package', () => {
    // The sandbox is offline; the install would fail.
    expect(renderCredentialsPromptBlock(buildAppCredentials('a@b.com'))).toMatch(
      /Do NOT add an auth package/i,
    );
  });
});

describe('renderCredentialsChatMessage', () => {
  it('shows both values', () => {
    const creds = buildAppCredentials('a@b.com');
    const msg = renderCredentialsChatMessage(creds);
    expect(msg).toContain(creds.email);
    expect(msg).toContain(creds.password);
  });

  it('leaves the password clean to select and paste', () => {
    // No backticks, no trailing punctuation on the password line — every stray
    // adjacent character is a chance to paste something that does not work.
    const creds = buildAppCredentials('a@b.com');
    const line = renderCredentialsChatMessage(creds)
      .split('\n')
      .find((l) => l.startsWith('Password:'));
    expect(line).toBe(`Password: ${creds.password}`);
  });

  it('never leaks the session secret to the user', () => {
    // It signs the cookie; it is not a credential they need or should paste.
    const creds = buildAppCredentials('a@b.com');
    expect(renderCredentialsChatMessage(creds)).not.toContain(creds.sessionSecret);
  });

  it('warns that the credentials do not travel with an export', () => {
    expect(renderCredentialsChatMessage(buildAppCredentials('a@b.com'))).toMatch(
      /not included when you push to GitHub or download/i,
    );
  });
});
