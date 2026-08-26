// FIX-5 — translate an unexpected attachment-upload failure (the storage
// backend or its DB row write) into a clean, distinguishable JSON error
// instead of the generic 500 INTERNAL_ERROR the global error handler falls
// back to for any unrecognised throw. AttachmentService.upload's own
// validation failures (count/type/size/quota) are AppError — those propagate
// unchanged through the normal AppError -> JSON mapping; this only applies to
// everything else reaching the /generate/attachments route handler.
//
// Split out as a small pure helper (no Fastify dependency) specifically so it
// is unit-testable without standing up the whole generation.routes.ts plugin.

import { AppError } from '@vessel/shared';

export interface AttachmentStorageErrorResponse {
  status: number;
  body: { error: { code: string; message: string } };
}

/** True for anything the /attachments route should treat as an upstream
 *  storage/DB dependency failure rather than an expected 4xx AppError. */
export function isAttachmentStorageFailure(err: unknown): boolean {
  return !(err instanceof AppError);
}

export function attachmentStorageErrorResponse(): AttachmentStorageErrorResponse {
  return {
    status: 502,
    body: {
      error: {
        code: 'ATTACHMENT_STORAGE_UNAVAILABLE',
        message: 'Could not store the uploaded image(s) — please try again in a moment.',
      },
    },
  };
}
