// FIX-5 — unit tests for the /generate/attachments route's error translation.
// AttachmentService.upload's own validation failures are AppError (4xx) and
// must propagate unchanged; anything else (a storage/DB write failure) must
// map to a distinguishable, clean 502 instead of a generic 500.

import { describe, it, expect } from 'vitest';
import { AppError } from '@vessel/shared';
import {
  isAttachmentStorageFailure,
  attachmentStorageErrorResponse,
} from './attachment-storage-error.util.js';

describe('isAttachmentStorageFailure', () => {
  it('is false for an AppError (expected 4xx validation failure) — let it propagate', () => {
    const err = new AppError('too many images', { code: 'ATTACHMENT_TOO_MANY', statusCode: 400 });
    expect(isAttachmentStorageFailure(err)).toBe(false);
  });

  it('is true for a raw AWS SDK / network error (e.g. getaddrinfo ENOTFOUND)', () => {
    const err = new Error('getaddrinfo ENOTFOUND ppxaorhnugpmhxghxtyl.supabase.co');
    expect(isAttachmentStorageFailure(err)).toBe(true);
  });

  it('is true for a plain DB write failure', () => {
    expect(isAttachmentStorageFailure(new Error('connection terminated'))).toBe(true);
  });

  it('is true for a non-Error throw', () => {
    expect(isAttachmentStorageFailure('boom')).toBe(true);
    expect(isAttachmentStorageFailure(undefined)).toBe(true);
  });
});

describe('attachmentStorageErrorResponse', () => {
  it('returns a clean 502 JSON envelope, never a bare 500', () => {
    const { status, body } = attachmentStorageErrorResponse();
    expect(status).toBe(502);
    expect(body.error.code).toBe('ATTACHMENT_STORAGE_UNAVAILABLE');
    expect(body.error.message).toMatch(/try again/);
  });
});
