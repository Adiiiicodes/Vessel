// Pure helpers behind Play publishing.
//
// These three functions decide values that can NEVER be changed once Play has
// seen them (package name) or that hard-fail an upload when wrong (version code
// / version name), so they are unit-tested away from Docker and the network.

import { describe, it, expect } from 'vitest';

import {
  defaultPackageName,
  deriveVersionName,
  normalizePackageName,
} from './store-publishing.service.js';
import { requiresClosedTesting, PLAY_CLOSED_TESTING_CUTOFF } from './store-publishing.types.js';

describe('defaultPackageName', () => {
  it('derives a valid, deterministic id from a project uuid', () => {
    const id = '3f2a1b4c-5d6e-7f80-9a1b-2c3d4e5f6071';
    expect(defaultPackageName(id)).toBe('app.astra.p3f2a1b4c5d6e7f80');
    expect(defaultPackageName(id)).toBe(defaultPackageName(id));
  });

  it('always produces a name Play accepts', () => {
    const name = defaultPackageName('00000000-0000-0000-0000-000000000000');
    expect(name.split('.').length).toBeGreaterThanOrEqual(2);
    for (const segment of name.split('.')) {
      expect(segment).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('falls back rather than emitting an invalid segment for a junk id', () => {
    expect(defaultPackageName('zzz')).toBe('app.astra.p0000000000000000');
  });
});

describe('normalizePackageName', () => {
  it('accepts and lowercases a conventional reverse-DNS name', () => {
    expect(normalizePackageName('  Com.Example.MyApp ')).toBe('com.example.myapp');
  });

  it('keeps underscores and digits inside a segment', () => {
    expect(normalizePackageName('com.example.my_app2')).toBe('com.example.my_app2');
  });

  it('rejects a single-segment name', () => {
    expect(() => normalizePackageName('myapp')).toThrowError(/at least two parts/i);
  });

  it('rejects a segment starting with a digit', () => {
    // Play requires every segment to start with a letter — a name like this is
    // accepted by some tooling and then rejected at upload, so fail early.
    expect(() => normalizePackageName('com.2example.app')).toThrowError(/not a valid/i);
  });

  it('rejects hyphens, which are legal in domains but not in package names', () => {
    expect(() => normalizePackageName('com.my-company.app')).toThrowError(/not a valid/i);
  });

  it('rejects path or shell metacharacters outright', () => {
    expect(() => normalizePackageName('com.example.app;rm -rf /')).toThrowError(/not a valid/i);
  });
});

describe('deriveVersionName', () => {
  it('bumps the patch component of a semver-shaped previous name', () => {
    expect(deriveVersionName('1.4.9', 12)).toBe('1.4.10');
  });

  it('falls back to 1.0.<code> when there is no previous name', () => {
    expect(deriveVersionName(null, 7)).toBe('1.0.7');
  });

  it('falls back when the previous name is not semver-shaped', () => {
    expect(deriveVersionName('v2-beta', 3)).toBe('1.0.3');
  });

  it('tolerates surrounding whitespace', () => {
    expect(deriveVersionName('  2.0.0  ', 5)).toBe('2.0.1');
  });
});

describe('requiresClosedTesting', () => {
  // Google's gate: PERSONAL accounts created after 2023-11-13 must run a closed
  // test with 12 testers for 14 consecutive days before production access.
  it('exempts organization accounts', () => {
    expect(requiresClosedTesting('organization', new Date('2025-01-01'))).toBe(false);
  });

  it('gates a personal account created after the cutoff', () => {
    expect(requiresClosedTesting('personal', new Date('2025-06-01'))).toBe(true);
  });

  it('exempts a personal account created before the cutoff', () => {
    expect(requiresClosedTesting('personal', new Date('2020-01-01'))).toBe(false);
  });

  it('treats the cutoff date itself as gated', () => {
    expect(requiresClosedTesting('personal', PLAY_CLOSED_TESTING_CUTOFF)).toBe(true);
  });

  it('assumes gated when the account details are unknown', () => {
    // Warning a user who turns out to be exempt is cheap; letting a gated user
    // walk into a failed production release is not.
    expect(requiresClosedTesting(null, null)).toBe(true);
    expect(requiresClosedTesting('personal', null)).toBe(true);
  });
});
