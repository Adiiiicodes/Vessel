// Strict unit tests for Vercel error classes
// Verifies name, message, statusCode, and prototype chain.

import { describe, it, expect } from 'vitest';
import {
  VercelNotConnectedError,
  VercelApiError,
  VercelNoGitHubRepoError,
} from '../../../src/services/vercel/utils/vercel-errors.js';

// ═══════════════════════════════════════════════════════════════════════════════
// VercelNotConnectedError
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelNotConnectedError', () => {
  it('is an instance of Error', () => {
    expect(new VercelNotConnectedError()).toBeInstanceOf(Error);
  });

  it('has name "VercelNotConnectedError"', () => {
    expect(new VercelNotConnectedError().name).toBe('VercelNotConnectedError');
  });

  it('uses default message when none provided', () => {
    expect(new VercelNotConnectedError().message).toBe('Vercel account not connected');
  });

  it('accepts a custom message', () => {
    const err = new VercelNotConnectedError('custom msg');
    expect(err.message).toBe('custom msg');
  });

  it('can be caught as an Error', () => {
    expect(() => { throw new VercelNotConnectedError(); }).toThrow(Error);
  });

  it('can be caught specifically by class', () => {
    expect(() => { throw new VercelNotConnectedError(); }).toThrow(VercelNotConnectedError);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// VercelApiError
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelApiError', () => {
  it('is an instance of Error', () => {
    expect(new VercelApiError('oops', 502)).toBeInstanceOf(Error);
  });

  it('has name "VercelApiError"', () => {
    expect(new VercelApiError('oops', 502).name).toBe('VercelApiError');
  });

  it('stores the message', () => {
    expect(new VercelApiError('upstream failed', 503).message).toBe('upstream failed');
  });

  it('stores the statusCode', () => {
    expect(new VercelApiError('msg', 429).statusCode).toBe(429);
  });

  it('statusCode is readonly and set correctly for common codes', () => {
    expect(new VercelApiError('not found', 404).statusCode).toBe(404);
    expect(new VercelApiError('server error', 500).statusCode).toBe(500);
    expect(new VercelApiError('bad request', 400).statusCode).toBe(400);
  });

  it('can be caught specifically by class', () => {
    expect(() => { throw new VercelApiError('err', 502); }).toThrow(VercelApiError);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// VercelNoGitHubRepoError
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelNoGitHubRepoError', () => {
  it('is an instance of Error', () => {
    expect(new VercelNoGitHubRepoError()).toBeInstanceOf(Error);
  });

  it('has name "VercelNoGitHubRepoError"', () => {
    expect(new VercelNoGitHubRepoError().name).toBe('VercelNoGitHubRepoError');
  });

  it('uses default message when none provided', () => {
    expect(new VercelNoGitHubRepoError().message).toBe(
      'No GitHub repo linked to this project. Push to GitHub first.',
    );
  });

  it('accepts a custom message', () => {
    const err = new VercelNoGitHubRepoError('override');
    expect(err.message).toBe('override');
  });

  it('can be caught specifically by class', () => {
    expect(() => { throw new VercelNoGitHubRepoError(); }).toThrow(VercelNoGitHubRepoError);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Type narrowing behaviour (instanceof checks work correctly)
// ═══════════════════════════════════════════════════════════════════════════════

describe('error class instanceof narrowing', () => {
  it('VercelNotConnectedError is not instanceof VercelApiError', () => {
    expect(new VercelNotConnectedError()).not.toBeInstanceOf(VercelApiError);
  });

  it('VercelApiError is not instanceof VercelNotConnectedError', () => {
    expect(new VercelApiError('x', 500)).not.toBeInstanceOf(VercelNotConnectedError);
  });

  it('VercelNoGitHubRepoError is not instanceof VercelApiError', () => {
    expect(new VercelNoGitHubRepoError()).not.toBeInstanceOf(VercelApiError);
  });

  it('all three classes are instanceof Error', () => {
    expect(new VercelNotConnectedError()).toBeInstanceOf(Error);
    expect(new VercelApiError('x', 500)).toBeInstanceOf(Error);
    expect(new VercelNoGitHubRepoError()).toBeInstanceOf(Error);
  });
});
