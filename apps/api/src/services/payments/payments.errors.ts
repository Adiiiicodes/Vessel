// Domain errors for app payments, each carrying the HTTP status and machine code
// its route should return.
//
// Ownership failures are 404 rather than 403 throughout, matching
// dbviewer.routes.ts and admin-panel: a 403 confirms the id exists, which lets
// anyone enumerate other people's projects.

export class PaymentDomainError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PaymentDomainError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class PaymentsDisabledError extends PaymentDomainError {
  constructor() {
    super(503, 'payments_disabled', 'App payments is not enabled on this deployment.');
    this.name = 'PaymentsDisabledError';
  }
}

export class ProjectNotFoundError extends PaymentDomainError {
  constructor() {
    super(404, 'project_not_found', 'Project not found.');
    this.name = 'ProjectNotFoundError';
  }
}

export class PaymentsNotConfiguredError extends PaymentDomainError {
  constructor() {
    super(404, 'payments_not_configured', 'Payments is not set up for this project.');
    this.name = 'PaymentsNotConfiguredError';
  }
}

export class ConnectAccountNotFoundError extends PaymentDomainError {
  constructor() {
    super(404, 'connect_account_not_found', 'Payment account not found.');
    this.name = 'ConnectAccountNotFoundError';
  }
}

/**
 * The go-live gate refused.
 *
 * `details.checklist` carries which conditions failed, so the UI can show the
 * user exactly what is left to do instead of a bare refusal.
 */
export class GoLiveBlockedError extends PaymentDomainError {
  constructor(checklist: Record<string, unknown>) {
    super(409, 'go_live_blocked', 'This project is not ready to take real payments yet.', {
      checklist,
    });
    this.name = 'GoLiveBlockedError';
  }
}

/**
 * A sandbox preview tried to run in live mode.
 *
 * Enforced server-side rather than by a flag the generated code could flip:
 * preview origins never move real money, full stop.
 */
export class LiveModeInPreviewError extends PaymentDomainError {
  constructor() {
    super(
      409,
      'live_mode_not_allowed_in_preview',
      'Preview runs in test mode only. Deploy the app and switch to live mode first.',
    );
    this.name = 'LiveModeInPreviewError';
  }
}

export class InvalidBrokerTokenError extends PaymentDomainError {
  constructor() {
    super(401, 'invalid_project_token', 'The payment token is missing, revoked or invalid.');
    this.name = 'InvalidBrokerTokenError';
  }
}

export class InvalidLineSignatureError extends PaymentDomainError {
  constructor() {
    super(
      400,
      'invalid_line_signature',
      'The line items were not signed by this app. Prices must be computed server-side.',
    );
    this.name = 'InvalidLineSignatureError';
  }
}

export class OrderLimitExceededError extends PaymentDomainError {
  constructor(maxOrderMinor: number, requestedMinor: number) {
    super(422, 'amount_out_of_range', 'This order exceeds the limit set for the project.', {
      maxOrderMinor,
      requestedMinor,
    });
    this.name = 'OrderLimitExceededError';
  }
}

export class CurrencyNotAllowedError extends PaymentDomainError {
  constructor(currency: string, allowed: readonly string[]) {
    super(422, 'currency_unsupported', `This project cannot charge in ${currency}.`, {
      currency,
      allowed,
    });
    this.name = 'CurrencyNotAllowedError';
  }
}

/**
 * A pasted API credential was rejected.
 *
 * `detail` says what went wrong without echoing any part of the key back — the
 * response goes into a browser and, from there, often into a screenshot.
 */
export class InvalidCredentialError extends PaymentDomainError {
  constructor(provider: string, detail: string) {
    super(400, 'invalid_credential', detail, { provider });
    this.name = 'InvalidCredentialError';
  }
}

export class AccountNotReadyError extends PaymentDomainError {
  constructor(reason: string | null) {
    super(409, 'account_not_ready', 'The connected payment account cannot accept charges yet.', {
      reason,
    });
    this.name = 'AccountNotReadyError';
  }
}
