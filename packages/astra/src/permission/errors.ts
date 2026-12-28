import type { PermissionRule } from './rules.js';

/** Thrown when a rule denies the call outright. The text is model-visible (it becomes the tool error). */
export class PermissionDeniedError extends Error {
  readonly ruleset: PermissionRule[];
  constructor(ruleset: PermissionRule[]) {
    super(
      `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(ruleset)}`,
    );
    this.name = 'PermissionDeniedError';
    this.ruleset = ruleset;
  }
}

/** The ask was answered `reject` (or cascaded from another rejected ask of the same session). */
export class PermissionRejectedError extends Error {
  constructor() {
    super('The user rejected permission to use this specific tool call.');
    this.name = 'PermissionRejectedError';
  }
}

/** The ask was answered `reject` with a message. */
export class PermissionCorrectedError extends Error {
  readonly feedback: string;
  constructor(feedback: string) {
    super(`The user rejected permission to use this specific tool call with the following feedback: ${feedback}`);
    this.name = 'PermissionCorrectedError';
    this.feedback = feedback;
  }
}

/** A reply named an ask that is not pending (the HTTP layer answers 404). */
export class PermissionNotFoundError extends Error {
  readonly requestID: string;
  constructor(requestID: string) {
    super(`Permission request not found: ${requestID}`);
    this.name = 'PermissionNotFoundError';
    this.requestID = requestID;
  }
}

export type PermissionError = PermissionDeniedError | PermissionRejectedError | PermissionCorrectedError;

/** The host rejected a `question` ask (`POST /question/:id/reject`); like a plain permission reject it ends the loop. */
export class QuestionRejectedError extends Error {
  constructor() {
    super('The user dismissed this question');
    this.name = 'QuestionRejectedError';
  }
}
