import type { MessageWithParts, SessionInfo } from '../store/index.js';
import type { Instance, PendingPermission, PendingQuestion } from './instance.js';
import type { ForkInput, PermissionReply, PromptInput } from './schemas.js';

/** Thrown by a runtime that has not implemented an operation; routes answer 501. */
export class NotImplementedError extends Error {
  constructor(operation: string) {
    super(`${operation} is not implemented`);
    this.name = 'NotImplementedError';
  }
}

/**
 * The seam between the HTTP layer (W1) and the prompt loop / lifecycle (W3, W4).
 * Routes validate input, resolve the session and its directory instance, then delegate here.
 *
 * Contract:
 * - `prompt` is BLOCKING: resolve with the last assistant message `{info, parts}` when the turn ends, or with the
 *   saved user message for `noReply`. Provider errors that the harness records on the assistant message
 *   (`info.error`) are RESOLVED, not thrown (HTTP stays 200). Any throw becomes HTTP 400 with an empty body
 *   (01 section 1.1); `NotImplementedError` becomes 501. No bytes are sent until it settles, and a client
 *   disconnect must NOT stop the run: no request-close signal is passed in (only `abort` stops a turn).
 *   Concurrent calls on one session must join the running loop and each return the message answering its own
 *   user message. Publish events through `ctx.bus` with `instance.directory` as the location, set status through
 *   `instance.setStatus`.
 * - `abort` interrupts the session's runner and leaves it idle; it must be a no-op for sessions with no runner.
 * - `replyPermission` / `rejectQuestion` are only called for an id present in `instance.pendingPermissions` /
 *   `pendingQuestions` (unknown ids are already answered 404 by the routes). The implementation settles the ask,
 *   applies the reject cascade, publishes `permission.replied`, and removes the entries.
 * - `disposeInstance` runs after the instance's own `onDispose` hooks: cancel runners for that directory.
 */
export interface OrchestrationRuntime {
  /** `PUT /session/:id/workplan`; throws `ForkError` (status carried on the error) */
  putWorkplan(instance: Instance, session: SessionInfo, body: unknown): unknown;
  fork(instance: Instance, session: SessionInfo, body: ForkInput): unknown;
  forkRun(instance: Instance, session: SessionInfo, body: ForkInput): Promise<unknown>;
  forkJoin(instance: Instance, session: SessionInfo, forkId: string): unknown;
}

export interface SessionRuntime {
  prompt(instance: Instance, session: SessionInfo, input: PromptInput): Promise<MessageWithParts>;
  abort(instance: Instance, sessionID: string): Promise<void>;
  replyPermission(instance: Instance, request: PendingPermission, reply: PermissionReply): Promise<void>;
  rejectQuestion(instance: Instance, request: PendingQuestion): Promise<void>;
  /** vessel: settle a parked question with the user's answers (one `string[]` of chosen labels per question, in order) */
  replyQuestion?(instance: Instance, request: PendingQuestion, answers: string[][]): Promise<void>;
  disposeInstance(instance: Instance): Promise<void>;
  /** O1 parallel orchestration (docs/astra-rebuild/24): absent in a runtime that has none, routes then answer 501 */
  orchestration?: OrchestrationRuntime;
}

/** Placeholder until W3/W4 land: every operation that needs a loop answers 501. */
export const stubRuntime: SessionRuntime = {
  prompt: () => Promise.reject(new NotImplementedError('prompt')),
  abort: () => Promise.reject(new NotImplementedError('abort')),
  replyPermission: () => Promise.reject(new NotImplementedError('permission reply')),
  rejectQuestion: () => Promise.reject(new NotImplementedError('question reject')),
  disposeInstance: () => Promise.resolve(),
};
