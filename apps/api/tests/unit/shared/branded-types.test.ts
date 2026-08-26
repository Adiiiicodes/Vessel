// Unit tests for branded type factory functions
// These guards protect domain IDs from being mixed up — a regression here could silently accept garbage IDs.

import { describe, it, expect } from 'vitest';
import {
  createUserId,
  createProjectId,
  createGenerationId,
  createSessionId,
  cents,
} from '../../../packages/shared/src/types/branded.types.js';

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000';
const VALID_UUID_2 = '660e8400-e29b-41d4-a716-446655440000';

// ── createUserId ───────────────────────────────────────────────────────────────

describe('createUserId', () => {
  it('accepts a valid v4 UUID', () => {
    expect(() => createUserId(VALID_UUID)).not.toThrow();
  });

  it('returns the same string value (brand is a type-only marker)', () => {
    const id = createUserId(VALID_UUID);
    expect(id as string).toBe(VALID_UUID);
  });

  it('rejects an empty string', () => {
    expect(() => createUserId('')).toThrow('Invalid UserId format');
  });

  it('rejects a plain string', () => {
    expect(() => createUserId('not-a-uuid')).toThrow('Invalid UserId format');
  });

  it('rejects a numeric string', () => {
    expect(() => createUserId('12345')).toThrow('Invalid UserId format');
  });

  it('rejects a UUID with wrong version digit', () => {
    // Version must be 4 (UUID v4)
    expect(() => createUserId('550e8400-e29b-31d4-a716-446655440000')).toThrow('Invalid UserId format');
  });
});

// ── createSessionId ────────────────────────────────────────────────────────────

describe('createSessionId', () => {
  it('accepts a valid UUID', () => {
    expect(() => createSessionId(VALID_UUID_2)).not.toThrow();
  });

  it('rejects invalid input', () => {
    expect(() => createSessionId('bad-session-id')).toThrow('Invalid SessionId format');
    expect(() => createSessionId('')).toThrow();
  });
});

// ── createProjectId ────────────────────────────────────────────────────────────

describe('createProjectId', () => {
  it('accepts a valid UUID', () => {
    expect(() => createProjectId(VALID_UUID)).not.toThrow();
  });

  it('rejects invalid input', () => {
    expect(() => createProjectId('proj-123')).toThrow('Invalid ProjectId format');
  });
});

// ── createGenerationId ─────────────────────────────────────────────────────────

describe('createGenerationId', () => {
  it('accepts a valid UUID', () => {
    expect(() => createGenerationId(VALID_UUID)).not.toThrow();
  });

  it('rejects invalid input', () => {
    expect(() => createGenerationId('gen-xyz')).toThrow('Invalid GenerationId format');
  });
});

// ── cents ──────────────────────────────────────────────────────────────────────

describe('cents', () => {
  it('accepts zero', () => {
    expect(() => cents(0)).not.toThrow();
    expect(cents(0) as number).toBe(0);
  });

  it('accepts positive integers', () => {
    expect(() => cents(100)).not.toThrow();
    expect(() => cents(999_999)).not.toThrow();
  });

  it('rejects negative values', () => {
    expect(() => cents(-1)).toThrow('Cents must be a non-negative integer');
    expect(() => cents(-100)).toThrow();
  });

  it('rejects floating-point values', () => {
    expect(() => cents(1.5)).toThrow('Cents must be a non-negative integer');
    expect(() => cents(0.99)).toThrow();
  });

  it('rejects NaN', () => {
    expect(() => cents(NaN)).toThrow('Cents must be a non-negative integer');
  });
});
