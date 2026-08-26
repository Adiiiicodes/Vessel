// Custom error handler — structured, typed, consistent (practice #27)
// Handles validation errors, application errors, and unknown 500s
// Stack traces are written to the logger only — never included in HTTP responses

import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyError, FastifyRequest, FastifyReply } from 'fastify';
import { AppError } from '@vessel/shared';
import { config } from '../config/index.js';

interface ErrorResponse {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

interface ValidationError {
  instancePath?: string;
  message?: string;
  params?: { missingProperty?: string };
}

async function errorHandlerPlugin(fastify: FastifyInstance): Promise<void> {
  fastify.setErrorHandler((err: FastifyError | AppError | Error, request: FastifyRequest, reply: FastifyReply) => {
    const isProd = config.server.env === 'production';

    // Application errors (our own errors)
    if (err instanceof AppError) {
      request.log.warn({ err, code: err.code }, err.message);
      
      const response: ErrorResponse = {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details && { details: err.details }),
        },
      };
      
      return reply.status(err.statusCode).send(response);
    }

    // Fastify validation errors — validation is an array of AJV errors
    if ('validation' in err && Array.isArray(err.validation)) {
      const validationErrors = err.validation as ValidationError[];
      const response: ErrorResponse = {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: {
            errors: validationErrors.map((v) => ({
              field: v.instancePath || v.params?.missingProperty || 'unknown',
              message: v.message,
            })),
          },
        },
      };

      request.log.warn({ err }, 'Validation error');
      return reply.status(400).send(response);
    }

    // Safely extract statusCode and code from plain errors that carry them
    const errAsUnknown: unknown = err;
    const isObj = errAsUnknown !== null && typeof errAsUnknown === 'object';

    const statusCode =
      isObj &&
      'statusCode' in errAsUnknown &&
      typeof (errAsUnknown as { statusCode: unknown }).statusCode === 'number'
        ? (errAsUnknown as { statusCode: number }).statusCode
        : 500;

    const errCode =
      isObj &&
      'code' in errAsUnknown &&
      typeof (errAsUnknown as { code: unknown }).code === 'string'
        ? (errAsUnknown as { code: string }).code
        : 'INTERNAL_ERROR';

    // Only log as error for true 5xx surprises; 4xx with an explicit code are expected paths
    if (statusCode >= 500) {
      request.log.error({ err }, 'Unhandled error');
    } else {
      request.log.warn({ err, code: errCode }, err.message);
    }

    const response: ErrorResponse = {
      error: {
        code: errCode,
        message: isProd && statusCode >= 500 ? 'An unexpected error occurred' : err.message,
      },
    };

    return reply.status(statusCode).send(response);
  });
}

export default fp(errorHandlerPlugin, {
  name: 'error-handler',
  dependencies: [],
});
