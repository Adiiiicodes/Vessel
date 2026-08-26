// Unit tests for AppError and HTTP error subclasses
// These are the foundation of all error handling — any regression here breaks the API contract.

import { describe, it, expect } from 'vitest';
import { AppError } from '../../../packages/shared/src/errors/app-error.js';
import {
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  TooManyRequestsError,
  InternalServerError,
  ServiceUnavailableError,
} from '../../../packages/shared/src/errors/http-errors.js';

// ── AppError base class ────────────────────────────────────────────────────────

describe('AppError', () => {
  it('sets code, statusCode, message, and isOperational', () => {
    const err = new AppError('something went wrong', { code: 'TEST_ERROR', statusCode: 418 });
    expect(err.message).toBe('something went wrong');
    expect(err.code).toBe('TEST_ERROR');
    expect(err.statusCode).toBe(418);
    expect(err.isOperational).toBe(true);
    expect(err instanceof Error).toBe(true);
  });

  it('includes details when provided', () => {
    const err = new AppError('bad request', { code: 'ERR', statusCode: 400, details: { field: 'email' } });
    expect(err.details).toEqual({ field: 'email' });
  });

  it('details is undefined when not provided', () => {
    const err = new AppError('oops', { code: 'ERR', statusCode: 400 });
    expect(err.details).toBeUndefined();
  });

  it('sets the constructor name as error name', () => {
    class CustomAppError extends AppError {}
    const err = new CustomAppError('x', { code: 'X', statusCode: 400 });
    expect(err.name).toBe('CustomAppError');
  });

  it('toJSON returns structured object without stack', () => {
    const err = new AppError('oops', { code: 'MY_ERR', statusCode: 500 });
    const json = err.toJSON();
    expect(json).toEqual({ error: { code: 'MY_ERR', message: 'oops' } });
    expect(JSON.stringify(json)).not.toContain('stack');
  });

  it('toJSON includes details when present', () => {
    const err = new AppError('bad', { code: 'ERR', statusCode: 400, details: { field: 'name' } });
    expect(err.toJSON()).toEqual({
      error: { code: 'ERR', message: 'bad', details: { field: 'name' } },
    });
  });

  it('toJSON excludes details when absent', () => {
    const err = new AppError('no details', { code: 'ERR', statusCode: 400 });
    const json = err.toJSON() as { error: Record<string, unknown> };
    expect(json.error).not.toHaveProperty('details');
  });

  it('is an instance of Error', () => {
    const err = new AppError('test', { code: 'X', statusCode: 400 });
    expect(err instanceof Error).toBe(true);
    expect(err instanceof AppError).toBe(true);
  });
});

// ── HTTP error subclasses ──────────────────────────────────────────────────────

describe('HTTP error classes — status codes and error codes', () => {
  const cases: Array<[new (msg?: string) => AppError, number, string, string]> = [
    [BadRequestError, 400, 'BAD_REQUEST', 'Bad Request'],
    [UnauthorizedError, 401, 'UNAUTHORIZED', 'Unauthorized'],
    [ForbiddenError, 403, 'FORBIDDEN', 'Forbidden'],
    [NotFoundError, 404, 'NOT_FOUND', 'Not Found'],
    [ConflictError, 409, 'CONFLICT', 'Conflict'],
    [TooManyRequestsError, 429, 'TOO_MANY_REQUESTS', 'Too Many Requests'],
    [InternalServerError, 500, 'INTERNAL_ERROR', 'Internal Server Error'],
    [ServiceUnavailableError, 503, 'SERVICE_UNAVAILABLE', 'Service Unavailable'],
  ];

  for (const [Cls, statusCode, code, defaultMsg] of cases) {
    it(`${Cls.name}: statusCode=${statusCode}, code=${code}`, () => {
      const err = new Cls('custom message');
      expect(err.statusCode).toBe(statusCode);
      expect(err.code).toBe(code);
      expect(err.message).toBe('custom message');
      expect(err.isOperational).toBe(true);
      expect(err instanceof AppError).toBe(true);
    });

    it(`${Cls.name}: default message is "${defaultMsg}"`, () => {
      const err = new Cls();
      expect(err.message).toBe(defaultMsg);
    });
  }
});

describe('HTTP error class hierarchy', () => {
  it('UnauthorizedError is an AppError', () => {
    expect(new UnauthorizedError() instanceof AppError).toBe(true);
  });

  it('NotFoundError is an AppError', () => {
    expect(new NotFoundError() instanceof AppError).toBe(true);
  });

  it('different error types are distinguishable by statusCode', () => {
    const unauthorized = new UnauthorizedError('token expired');
    const forbidden = new ForbiddenError('access denied');
    expect(unauthorized.statusCode).not.toBe(forbidden.statusCode);
    expect(unauthorized.code).not.toBe(forbidden.code);
  });
});
