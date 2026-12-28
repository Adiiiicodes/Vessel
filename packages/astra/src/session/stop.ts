// The loop's exit check, extracted from `runLoop` (09-phase2-design.md 7.1 `stop` hook site). The default is the check
// the loop has always made; `stop` hooks may only ADD a reason to keep going.
import type { HookContext, Phase2 } from '../phase2/index.js';
import { filterCompacted, finishReason } from '../llm/index.js';
import type { AssistantMessage, MessageWithParts, UserMessage } from '../store/index.js';
import { latest, type SessionOps } from './ops.js';

/** Hard stop for a `stop` hook that keeps asking to continue (a verify gate has its own, much smaller, round cap). */
export const MAX_STOP_CONTINUES = 16;

/**
 * The turn is over when the newest assistant message finished with anything but `tool-calls`, holds no live tool part
 * (some providers say "stop" next to tool calls, and a length-truncated call becomes a completed `invalid` part: both
 * go back to the model), and no user message newer than the one it answered is waiting.
 */
export function shouldExit(input: { lastUser: UserMessage; lastAssistant: AssistantMessage | undefined; hasToolCalls: boolean }): boolean {
  const { lastUser, lastAssistant } = input;
  return Boolean(lastAssistant?.finish && lastAssistant.finish !== 'tool-calls' && !input.hasToolCalls && lastUser.id <= lastAssistant.parentID);
}

const textOf = (message: MessageWithParts | undefined): string =>
  (message?.parts ?? []).flatMap((part) => (part.type === 'text' && !part.synthetic ? [part.text] : [])).join('\n');

/**
 * Runs the `stop` hooks for an exit that `shouldExit` approved. True = keep looping: a hook asked AND the store now holds a
 * user message newer than the one the last assistant answered (a hook that says `continue` but appends nothing would
 * otherwise spin forever). Errored assistants never reach the hooks.
 */
export async function stopWantsContinue(input: {
  phase2: Phase2;
  ops: SessionOps;
  ctx: HookContext;
  lastAssistant: AssistantMessage;
  lastAssistantMsg: MessageWithParts | undefined;
}): Promise<boolean> {
  const { lastAssistant } = input;
  if (lastAssistant.error || !lastAssistant.finish) return false;
  const verdict = await input.phase2.hooks.stop(input.ctx, { reason: finishReason(lastAssistant.finish), text: textOf(input.lastAssistantMsg) });
  if (!verdict.continue) return false;
  const newest = latest(filterCompacted(input.ops.store.listMessages(input.ctx.sessionID))).user;
  if (!newest || newest.id <= lastAssistant.parentID) {
    input.phase2.log('warn', 'stop hook asked to continue without appending a message', { sessionID: input.ctx.sessionID, reason: verdict.reason });
    return false;
  }
  input.phase2.log('info', 'stop hook kept the loop running', { sessionID: input.ctx.sessionID, ...(verdict.reason === undefined ? {} : { reason: verdict.reason }) });
  return true;
}
