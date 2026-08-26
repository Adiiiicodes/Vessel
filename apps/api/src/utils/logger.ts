// Pino logger configuration (practice #28, #71, #72)
// Structured JSON logging, redaction, sampling of success responses

import { pino } from 'pino';
import { config } from '../config/index.js';

interface RequestLike {
  method: string;
  url: string;
  routeOptions?: { url?: string };
  params?: unknown;
  headers: Record<string, string | string[] | undefined>;
}

interface ReplyLike {
  statusCode: number;
}

export const loggerConfig: pino.LoggerOptions = {
  level: config.logging.level,
  
  // Redact sensitive fields
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      'password',
      'passwordHash',
      'accessToken',
      'refreshToken',
    ],
    censor: '[REDACTED]',
  },

  // Serializers for request/response
  serializers: {
    req(request: RequestLike) {
      return {
        method: request.method,
        url: request.url,
        path: request.routeOptions?.url,
        parameters: request.params,
        // Include headers without sensitive data
        headers: {
          'user-agent': request.headers['user-agent'],
          'content-type': request.headers['content-type'],
          'x-request-id': request.headers['x-request-id'],
        },
      };
    },
    res(reply: ReplyLike) {
      return {
        statusCode: reply.statusCode,
      };
    },
  },

  // Pretty print in development — but ONLY when stdout is an interactive TTY.
  // The pino-pretty transport runs in a worker thread backed by sonic-boom,
  // which buffers and is NOT flushed if the process is killed (SIGKILL / crash)
  // or when stdout is a pipe with low log volume — boot logs then vanish
  // entirely, making background/piped runs impossible to debug. When piped
  // (or LOG_PRETTY=false), fall back to pino's default synchronous JSON writer
  // on fd 1, which flushes every line immediately.
  ...(config.server.env === 'development' &&
    process.env.LOG_PRETTY !== 'false' &&
    process.stdout.isTTY && {
      transport: {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname',
        },
      },
    }),
};

export const logger = pino(loggerConfig);
