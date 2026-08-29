// GitHub-specific error types

import { AppError } from '@vessel/shared';

/**
 * The DEPLOYMENT has no GitHub App at all — no `GITHUB_APP_ID`, or no private
 * key to sign its JWT with.
 *
 * Distinct from {@link GitHubNotConnectedError}, and the distinction is the
 * whole reason this class exists (T109). "You have not connected your GitHub
 * account" is the user's to fix in thirty seconds; "this platform has no GitHub
 * App" is nobody's but the operator's, and telling somebody to connect an
 * account to an integration that does not exist sends them looking for a
 * settings page that cannot help them. The two answer with different HTTP
 * statuses for the same reason: 422 asks the caller to act, 503 says the
 * capability is missing.
 */
export class GitHubNotConfiguredError extends Error {
  constructor(
    message = 'GitHub is not configured on this deployment: there is no GitHub App to ' +
      'authenticate with. Everything else about this workspace is unaffected.',
  ) {
    super(message);
    this.name = 'GitHubNotConfiguredError';
  }
}

export class GitHubNotConnectedError extends Error {
  constructor(message = 'No active GitHub installation found. Please connect your GitHub account.') {
    super(message);
    this.name = 'GitHubNotConnectedError';
  }
}

export class GitHubTokenExpiredError extends Error {
  constructor(message = 'GitHub token expired or invalid.') {
    super(message);
    this.name = 'GitHubTokenExpiredError';
  }
}

export class GitHubRateLimitError extends Error {
  readonly resetAt: Date;
  constructor(resetAt: Date) {
    super(`GitHub rate limit exceeded. Resets at ${resetAt.toISOString()}`);
    this.name = 'GitHubRateLimitError';
    this.resetAt = resetAt;
  }
}

export class GitHubRepoConflictError extends Error {
  constructor(name: string) {
    super(`Repository name '${name}' is already taken.`);
    this.name = 'GitHubRepoConflictError';
  }
}

export class GitHubWebhookSignatureError extends Error {
  constructor(message = 'Invalid webhook signature') {
    super(message);
    this.name = 'GitHubWebhookSignatureError';
  }
}

/** Raised when the GitHub App install/setup flow is missing or has an invalid
 *  state token, or when the inputs would persist an empty / unbound user. */
export class GitHubInstallStateError extends Error {
  constructor(message = 'Invalid or missing GitHub App install state.') {
    super(message);
    this.name = 'GitHubInstallStateError';
  }
}

/**
 * Raised when the pre-push secret scan blocks a push.
 *
 * `locations` carries only `path:line` — never the matched value — so the owner
 * can find and remove the secret without this error itself becoming a leak.
 * `failedClosed` is true when the scan errored internally and blocked
 * defensively rather than because a secret was actually found.
 *
 * It extends {@link AppError} so it lands in the error-handler's DOMAIN branch
 * (422 + a machine code + `details.retryable`). As a bare Error it carried no
 * statusCode, so every /import delivery it blocked was logged as a 500
 * "Unhandled error" and reported to the user as a retryable failure — which it
 * is not: the same change-set scans identically every time.
 *
 * The copy deliberately does NOT tell the user to remove a credential. Most of
 * what reaches this edge is code the platform generated, so an accusation is
 * wrong at least as often as it is right; it states what happened, that nothing
 * was pushed, and that retrying will not help.
 */
export class GitHubSecretScanError extends AppError {
  readonly locations: string[];
  readonly failedClosed: boolean;

  constructor(locations: string[], failedClosed: boolean) {
    super(
      failedClosed
        ? 'The pre-push secret scan could not complete, so nothing was pushed.'
        : `The push was blocked by the pre-push secret scan: ${locations.length} location(s) ` +
          'look like a credential. Nothing was pushed. If the flagged files are generated ' +
          'code, this is a scanner false positive — retrying will not change the result.',
      {
        code: failedClosed ? 'SECRET_SCAN_UNAVAILABLE' : 'SECRET_DETECTED',
        statusCode: 422,
        // A detection is DETERMINISTIC — the same files scan the same way, so a
        // retry burns a generation for nothing. A scan that errored internally
        // may well succeed on a second attempt.
        details: { retryable: failedClosed, locations },
      },
    );
    this.name = 'GitHubSecretScanError';
    this.locations = locations;
    this.failedClosed = failedClosed;
  }
}
