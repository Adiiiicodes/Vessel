// Unit tests for Session domain model
// Session.isExpired drives token refresh gate — regression here lets expired sessions through.

import { describe, it, expect } from 'vitest';
import { Session } from '../../../src/services/auth/models/session.model.js';
import type { SessionRecord } from '../../../src/services/auth/types/auth.types.js';
import { createUserId, createSessionId } from '@vessel/shared';

const SESSION_ID = createSessionId('550e8400-e29b-41d4-a716-446655440000');
const USER_ID = createUserId('660e8400-e29b-41d4-a716-446655440000');

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: SESSION_ID,
    userId: USER_ID,
    refreshTokenHash: 'sha256hash',
    userAgent: 'Mozilla/5.0',
    ipAddress: '127.0.0.1',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days ahead
    createdAt: new Date(),
    lastUsedAt: new Date(),
    ...overrides,
  };
}

// ── Session.fromRecord ─────────────────────────────────────────────────────────

describe('Session.fromRecord', () => {
  it('creates a Session with the expected fields', () => {
    const session = Session.fromRecord(makeRecord());
    expect(session.id).toBe(SESSION_ID);
    expect(session.userId).toBe(USER_ID);
    expect(session.refreshTokenHash).toBe('sha256hash');
    expect(session.userAgent).toBe('Mozilla/5.0');
    expect(session.ipAddress).toBe('127.0.0.1');
  });

  it('accepts null userAgent and ipAddress', () => {
    const session = Session.fromRecord(makeRecord({ userAgent: null, ipAddress: null }));
    expect(session.userAgent).toBeNull();
    expect(session.ipAddress).toBeNull();
  });

  it('makes the object immutable (frozen)', () => {
    const session = Session.fromRecord(makeRecord());
    expect(Object.isFrozen(session)).toBe(true);
  });
});

// ── Session.isExpired ──────────────────────────────────────────────────────────

describe('Session.isExpired', () => {
  it('returns false when expiry is in the future', () => {
    const session = Session.fromRecord(makeRecord({
      expiresAt: new Date(Date.now() + 60_000), // 1 minute ahead
    }));
    expect(session.isExpired()).toBe(false);
  });

  it('returns true when expiry is in the past', () => {
    const session = Session.fromRecord(makeRecord({
      expiresAt: new Date(Date.now() - 1_000), // 1 second ago
    }));
    expect(session.isExpired()).toBe(true);
  });

  it('returns true when expiry was 30 days ago', () => {
    const session = Session.fromRecord(makeRecord({
      expiresAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    }));
    expect(session.isExpired()).toBe(true);
  });

  it('returns false for a session expiring in 7 days', () => {
    const session = Session.fromRecord(makeRecord({
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    }));
    expect(session.isExpired()).toBe(false);
  });
});
