/**
 * The offer the terminal makes when a command fails, expressed in the
 * contract's own vocabulary.
 *
 * WHY THIS FILE EXISTS. A command exiting non-zero is a fact the agent stream
 * already has a name for — `run_error`, `{ runId, code, message }` — and the
 * assistant that will answer this question is the turn stream in
 * `@vessel/contract/events/stream.ts`, not the legacy `ai-debug-error` socket
 * event the imported panel still speaks (`lib/ai-events.ts` says why that event
 * survives and when it dies).
 *
 * So the call site is typed against the contract NOW, while the transport under
 * it is still the old one. When `AIErrorDetective` is ported to the turn stream
 * the shape of what it is asked does not change — only who answers.
 */

import {
  StreamEvents,
  type StreamRunErrorPayload,
  type StreamEnvelope,
} from '@vessel/contract';

/**
 * A failed command, as a `run_error`.
 *
 * `runId` is the terminal id: a pty is the closest thing this surface has to a
 * run, and it is the id every other frame about that process already carries.
 * `code` is a stable machine string the way the contract asks for — `exit_127`,
 * not the human sentence, which is `message`.
 */
export function toRunError(
  terminalId: string,
  exitCode: number,
  command: string | null,
): StreamRunErrorPayload {
  return {
    runId: terminalId,
    code: `exit_${exitCode}`,
    message: command
      ? `\`${command}\` exited with code ${exitCode}`
      : `The process exited with code ${exitCode}`,
  };
}

/** Everything the assistant needs beyond the error itself. */
export interface ErrorDetectiveContext {
  /** The command that failed, when the client knows it. A pty does not always. */
  command: string | null;
  /** The output that led to it, ANSI already stripped — see the note below. */
  output: string;
  cwd: string;
  /** The file open when it failed, for a fix that has somewhere to land. */
  path: string | null;
  language: string;
}

export interface ErrorDetectiveRequest {
  error: StreamRunErrorPayload;
  context: ErrorDetectiveContext;
}

/**
 * What an answer will look like.
 *
 * The reply is a turn: `StreamEnvelope` frames terminated by
 * `StreamEvents.Done`. NOTHING PRODUCES ONE FOR THIS REQUEST YET — the panel
 * below still streams the legacy `ai-error-fix` socket event — and this type is
 * here so the eventual swap is a change of transport rather than a change of
 * every call site. `isTerminalFrame` is the one piece of that protocol a caller
 * needs whichever transport is underneath: when to stop listening.
 */
export type ErrorDetectiveFrame = StreamEnvelope;

export function isTerminalFrame(frame: ErrorDetectiveFrame): boolean {
  return frame.event === StreamEvents.Done;
}
