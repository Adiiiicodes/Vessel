// Unit tests for User domain model
// User.fromRecord enforces invariants — a regression here could store or leak invalid user data.

import { describe, it, expect } from 'vitest';
import { User } from '../../../src/services/auth/models/user.model.js';
import type { UserRecord } from '../../../src/services/auth/types/auth.types.js';
import { createUserId } from '@vessel/shared';

const VALID_ID = createUserId('550e8400-e29b-41d4-a716-446655440000');

function makeRecord(overrides: Partial<UserRecord> = {}): UserRecord {
  return {
    id: VALID_ID,
    email: 'user@example.com',
    passwordHash: '$2b$12$hashed',
    name: 'Test User',
    handle: 'test_user',
    bio: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

// ── User.fromRecord ────────────────────────────────────────────────────────────

describe('User.fromRecord — valid input', () => {
  it('creates a User with the expected field values', () => {
    const user = User.fromRecord(makeRecord());
    expect(user.email).toBe('user@example.com');
    expect(user.name).toBe('Test User');
    expect(user.id).toBe(VALID_ID);
  });

  it('normalises email to lowercase', () => {
    const user = User.fromRecord(makeRecord({ email: 'User@EXAMPLE.COM' }));
    expect(user.email).toBe('user@example.com');
  });

  it('trims leading and trailing whitespace from name', () => {
    const user = User.fromRecord(makeRecord({ name: '  John Doe  ' }));
    expect(user.name).toBe('John Doe');
  });

  it('preserves internal spaces in name', () => {
    const user = User.fromRecord(makeRecord({ name: 'John  Doe' }));
    expect(user.name).toBe('John  Doe');
  });

  it('makes the object immutable (frozen)', () => {
    const user = User.fromRecord(makeRecord());
    expect(Object.isFrozen(user)).toBe(true);
  });

  it('stores passwordHash without modification', () => {
    const user = User.fromRecord(makeRecord({ passwordHash: '$2b$12$abc' }));
    expect(user.passwordHash).toBe('$2b$12$abc');
  });
});

describe('User.fromRecord — invalid input throws', () => {
  it('throws when email has no @ symbol', () => {
    expect(() => User.fromRecord(makeRecord({ email: 'notanemail' }))).toThrow('Invalid user email');
  });

  it('throws when email is empty', () => {
    expect(() => User.fromRecord(makeRecord({ email: '' }))).toThrow('Invalid user email');
  });

  it('throws when name is all whitespace', () => {
    expect(() => User.fromRecord(makeRecord({ name: '   ' }))).toThrow('User name cannot be empty');
  });

  it('throws when name is empty string', () => {
    expect(() => User.fromRecord(makeRecord({ name: '' }))).toThrow('User name cannot be empty');
  });
});

// ── User.toProfileDto ──────────────────────────────────────────────────────────

describe('User.toProfileDto', () => {
  it('includes id, email, name, handle, createdAt', () => {
    const user = User.fromRecord(makeRecord());
    const dto = user.toProfileDto();
    expect(dto).toHaveProperty('id');
    expect(dto).toHaveProperty('email');
    expect(dto).toHaveProperty('name');
    expect(dto).toHaveProperty('handle');
    expect(dto).toHaveProperty('createdAt');
  });

  it('does NOT expose passwordHash', () => {
    const user = User.fromRecord(makeRecord());
    const dto = user.toProfileDto();
    expect(dto).not.toHaveProperty('passwordHash');
    expect(JSON.stringify(dto)).not.toContain('passwordHash');
    expect(JSON.stringify(dto)).not.toContain('$2b$');
  });

  it('returns ISO 8601 string for createdAt', () => {
    const date = new Date('2026-01-15T10:30:00.000Z');
    const user = User.fromRecord(makeRecord({ createdAt: date }));
    expect(user.toProfileDto().createdAt).toBe('2026-01-15T10:30:00.000Z');
  });

  it('email in DTO is lowercased', () => {
    const user = User.fromRecord(makeRecord({ email: 'ADMIN@EXAMPLE.COM' }));
    expect(user.toProfileDto().email).toBe('admin@example.com');
  });
});
