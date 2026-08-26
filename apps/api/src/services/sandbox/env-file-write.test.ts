// The `.env.local` write contract — see env-file-write.ts for the production
// incident these assertions encode (project 6e418111: DSN provisioned, schema
// applied, admin panel seeded, and the app still could not read its database
// because the rename that was supposed to publish the file returned EPERM and
// nothing checked).
//
// Every test here pins one of the three properties that failure needed:
//   • the temp path is unique per WRITER, so two writers cannot clobber a file
//     that is only half-built;
//   • the command proves itself against the LIVE file after the move, so a
//     failed write cannot report success;
//   • the marker is the only thing that says "verified" — exit codes are not
//     available to the caller (`makeExec` discards them).

import { describe, it, expect } from 'vitest';
import {
  buildEnvMergeCommand,
  envWriteVerified,
  ENV_WRITE_VERIFIED_MARKER,
} from './env-file-write.js';

const DSN = 'postgresql://u:p@ep-x.aws.neon.tech/neondb?sslmode=require';

describe('buildEnvMergeCommand — unique temp file', () => {
  it('names the temp file after the writer AND the shell PID', () => {
    const cmd = buildEnvMergeCommand({
      workDir: '/app',
      tempTag: 'dsn',
      set: [['DATABASE_URL', DSN]],
    });
    expect(cmd).toContain('T=".env.local.next.dsn.$$"');
  });

  it('never uses the shared `.env.local.next` path two writers used to race on', () => {
    const cmd = buildEnvMergeCommand({
      workDir: '/app',
      tempTag: 'creds',
      set: [['ADMIN_EMAIL', 'a@b.com']],
    });
    // The old collision: both writers staged at exactly this path.
    expect(cmd).not.toContain('> .env.local.next ');
    expect(cmd).not.toContain('mv .env.local.next .env.local');
  });

  it('gives two different writers two different temp paths', () => {
    const a = buildEnvMergeCommand({ workDir: '/app', tempTag: 'dsn', set: [['DATABASE_URL', DSN]] });
    const b = buildEnvMergeCommand({ workDir: '/app', tempTag: 'creds', set: [['ADMIN_EMAIL', 'x@y.z']] });
    expect(a).toContain('.env.local.next.dsn.$$');
    expect(b).toContain('.env.local.next.creds.$$');
  });

  it('cleans its own temp file up when the chain is interrupted', () => {
    // The stray `/app/.env.local.next` left by the killed 00:52:50 pass is what
    // made the failure visible at all; it should not have been left there.
    const cmd = buildEnvMergeCommand({ workDir: '/app', tempTag: 'dsn', set: [['DATABASE_URL', DSN]] });
    expect(cmd).toContain(`trap 'rm -f "$T"' EXIT INT TERM`);
  });
});

describe('buildEnvMergeCommand — atomic merge', () => {
  it('strips only the keys it owns and re-appends them', () => {
    const cmd = buildEnvMergeCommand({
      workDir: '/app',
      tempTag: 'dsn',
      set: [
        ['DATABASE_URL', DSN],
        ['NEON_URL', DSN],
      ],
    });
    expect(cmd).toContain(`grep -vE '^(DATABASE_URL|NEON_URL)=' .env.local`);
    expect(cmd).toContain(`printf 'DATABASE_URL=%s\\nNEON_URL=%s\\n' '${DSN}' '${DSN}'`);
  });

  it('publishes with a single forced rename, and sets the mode first', () => {
    const cmd = buildEnvMergeCommand({ workDir: '/app', tempTag: 'dsn', set: [['DATABASE_URL', DSN]] });
    // 0644 so the dev server — a DIFFERENT user from the root writer — can read it.
    expect(cmd).toContain('chmod 0644 "$T"');
    expect(cmd).toContain('mv -f "$T" .env.local');
    expect(cmd.indexOf('chmod 0644')).toBeLessThan(cmd.indexOf('mv -f'));
  });

  it('adds a preserved key only when the merged file lacks one', () => {
    const cmd = buildEnvMergeCommand({
      workDir: '/app',
      tempTag: 'dsn',
      set: [['DATABASE_URL', DSN]],
      preserve: [['AUTH_SECRET', 'deadbeef']],
    });
    // Tested against the STAGED file, so an AUTH_SECRET already in .env.local
    // survives (a rotating secret invalidates every live session on resume).
    expect(cmd).toContain(`{ grep -q '^AUTH_SECRET=' "$T" || printf 'AUTH_SECRET=%s\\n' 'deadbeef' >> "$T"; }`);
  });

  it('is one &&-chain, so no step can be skipped past on failure', () => {
    const cmd = buildEnvMergeCommand({
      workDir: '/app',
      tempTag: 'dsn',
      set: [['DATABASE_URL', DSN]],
      preserve: [['AUTH_SECRET', 'x']],
    });
    expect(cmd).not.toContain('; mv');
    expect(cmd).not.toContain('|| mv');
  });

  it('does nothing at all when the workspace is absent', () => {
    const cmd = buildEnvMergeCommand({ workDir: '/app/website', tempTag: 'dsn', set: [['DATABASE_URL', DSN]] });
    expect(cmd.startsWith('cd "/app/website" 2>/dev/null || exit 0;')).toBe(true);
  });
});

describe('buildEnvMergeCommand — verification marker', () => {
  it('re-reads the LIVE file after the move, not the staged one', () => {
    const cmd = buildEnvMergeCommand({
      workDir: '/app',
      tempTag: 'dsn',
      set: [['DATABASE_URL', DSN]],
    });
    const afterMv = cmd.slice(cmd.indexOf('mv -f'));
    // The whole point: `.env.local`, not "$T". A staged file that never landed
    // is exactly the state that reported ok:true in production.
    expect(afterMv).toContain(`grep -q '^DATABASE_URL=' .env.local`);
  });

  it('verifies every key it was asked to write, owned and preserved alike', () => {
    const cmd = buildEnvMergeCommand({
      workDir: '/app',
      tempTag: 'dsn',
      set: [
        ['DATABASE_URL', DSN],
        ['NEON_URL', DSN],
      ],
      preserve: [['AUTH_SECRET', 'x']],
    });
    const afterMv = cmd.slice(cmd.indexOf('mv -f'));
    expect(afterMv).toContain(`grep -q '^DATABASE_URL=' .env.local`);
    expect(afterMv).toContain(`grep -q '^NEON_URL=' .env.local`);
    expect(afterMv).toContain(`grep -q '^AUTH_SECRET=' .env.local`);
  });

  it('echoes the marker last, so it cannot be printed by a chain that failed earlier', () => {
    const cmd = buildEnvMergeCommand({ workDir: '/app', tempTag: 'dsn', set: [['DATABASE_URL', DSN]] });
    expect(cmd.trimEnd().endsWith(`echo ${ENV_WRITE_VERIFIED_MARKER}`)).toBe(true);
  });

  it('envWriteVerified reads the marker out of combined stdout+stderr', () => {
    expect(envWriteVerified(`${ENV_WRITE_VERIFIED_MARKER}\n`)).toBe(true);
    // The exact production failure: the mv is refused, so no marker is printed.
    expect(envWriteVerified("mv: cannot move '.env.local.next' to '.env.local': Permission denied\n")).toBe(false);
    expect(envWriteVerified('')).toBe(false);
  });
});

describe('buildEnvMergeCommand — injection guards', () => {
  it('strips quotes, backslashes and newlines from values', () => {
    const cmd = buildEnvMergeCommand({
      workDir: '/app',
      tempTag: 'creds',
      set: [['ADMIN_PASSWORD', "ev'il\\; rm -rf /\nx"]],
    });
    expect(cmd).toContain("'evil; rm -rf /x'");
    expect(cmd).not.toContain("ev'il");
  });

  it('refuses an unsafe key or tag rather than emitting it', () => {
    expect(() =>
      buildEnvMergeCommand({ workDir: '/app', tempTag: 'dsn', set: [['A B', 'v']] }),
    ).toThrow(/unsafe env key/);
    expect(() =>
      buildEnvMergeCommand({ workDir: '/app', tempTag: 'a b', set: [['A', 'v']] }),
    ).toThrow(/unsafe tempTag/);
  });
});
