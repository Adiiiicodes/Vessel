// Figma-specific error types — mirrors github-errors.ts conventions.
// Route handlers map these to the pinned HTTP contract:
//   FigmaNotConnectedError → 422 {"error":"Figma not connected"}
//   FigmaInvalidUrlError   → 400 {"error":"Invalid Figma URL"}
//   FigmaRateLimitError    → 429 {"error", "retryAfter"?}
//   FigmaNotConfiguredError→ 503 {"error":"Figma integration not configured"}

export class FigmaNotConnectedError extends Error {
  constructor(message = 'Figma not connected') {
    super(message);
    this.name = 'FigmaNotConnectedError';
  }
}

export class FigmaNotConfiguredError extends Error {
  constructor(message = 'Figma integration not configured') {
    super(message);
    this.name = 'FigmaNotConfiguredError';
  }
}

export class FigmaInvalidUrlError extends Error {
  constructor(message = 'Invalid Figma URL') {
    super(message);
    this.name = 'FigmaInvalidUrlError';
  }
}

/** 429 from Figma (or a Retry-After too long to wait out in-process). */
export class FigmaRateLimitError extends Error {
  /** Seconds the caller should wait before retrying, when Figma told us. */
  readonly retryAfter: number | undefined;
  constructor(retryAfter?: number, message = 'Figma rate limit exceeded') {
    super(retryAfter ? `${message} — retry after ${retryAfter}s` : message);
    this.name = 'FigmaRateLimitError';
    this.retryAfter = retryAfter;
  }
}

/** Non-retryable upstream failure (4xx other than 429, or exhausted 5xx retries). */
export class FigmaUpstreamError extends Error {
  readonly status: number;
  constructor(status: number, message = 'Figma upstream error') {
    super(`${message} (status ${status})`);
    this.name = 'FigmaUpstreamError';
    this.status = status;
  }
}

/** OAuth state expired/invalid on /figma/callback — possible CSRF. */
export class FigmaOAuthStateError extends Error {
  constructor(message = 'OAuth state expired or invalid. Possible CSRF attack.') {
    super(message);
    this.name = 'FigmaOAuthStateError';
  }
}
