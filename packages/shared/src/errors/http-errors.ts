// HTTP-specific error classes (BadRequest, NotFound, Unauthorized, Forbidden, Conflict)

import { AppError } from './app-error.js';

export class BadRequestError extends AppError {
  constructor(message = 'Bad Request', details?: Record<string, unknown>) {
    super(message, { code: 'BAD_REQUEST', statusCode: 400, ...(details && { details }) });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized', details?: Record<string, unknown>) {
    super(message, { code: 'UNAUTHORIZED', statusCode: 401, ...(details && { details }) });
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden', details?: Record<string, unknown>) {
    super(message, { code: 'FORBIDDEN', statusCode: 403, ...(details && { details }) });
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Not Found', details?: Record<string, unknown>) {
    super(message, { code: 'NOT_FOUND', statusCode: 404, ...(details && { details }) });
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Conflict', details?: Record<string, unknown>) {
    super(message, { code: 'CONFLICT', statusCode: 409, ...(details && { details }) });
  }
}

export class TooManyRequestsError extends AppError {
  constructor(message = 'Too Many Requests', details?: Record<string, unknown>) {
    super(message, { code: 'TOO_MANY_REQUESTS', statusCode: 429, ...(details && { details }) });
  }
}

export class InternalServerError extends AppError {
  constructor(message = 'Internal Server Error', cause?: Error) {
    super(message, { code: 'INTERNAL_ERROR', statusCode: 500, ...(cause && { cause }) });
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'Service Unavailable', details?: Record<string, unknown>) {
    super(message, { code: 'SERVICE_UNAVAILABLE', statusCode: 503, ...(details && { details }) });
  }
}
