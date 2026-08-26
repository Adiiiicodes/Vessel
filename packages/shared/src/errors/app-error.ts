// Base application error class — consistent error contract (practice #27)

export interface ErrorMetadata {
  code: string;
  statusCode: number;
  details?: Record<string, unknown> | undefined;
  cause?: Error | undefined;
}

/**
 * Base application error with structured metadata.
 * Use named subclasses (HttpErrors) for HTTP-specific errors.
 */
export class AppError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown> | undefined;
  public readonly isOperational = true;

  constructor(message: string, metadata: ErrorMetadata) {
    super(message, { cause: metadata.cause });
    this.name = this.constructor.name;
    this.code = metadata.code;
    this.statusCode = metadata.statusCode;
    this.details = metadata.details;
    // V8-specific stack trace capture (Node.js)
    const errorWithCapture = Error as ErrorConstructorWithCapture;
    if (typeof errorWithCapture.captureStackTrace === 'function') {
      errorWithCapture.captureStackTrace(this, this.constructor);
    }
  }

  /**
   * Serialize to JSON-safe object for API responses.
   * NEVER include stack traces in production.
   */
  toJSON(): Record<string, unknown> {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details && { details: this.details }),
      },
    };
  }
}

// Type augmentation for V8's captureStackTrace
interface ErrorConstructorWithCapture {
  new(message?: string): Error;
  readonly prototype: Error;
  captureStackTrace?(targetObject: object, constructorOpt?: Function): void;
}
