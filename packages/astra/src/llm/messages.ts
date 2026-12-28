// Stored messages/parts -> AI SDK `ModelMessage[]` (02 section 2.4). Parts become UI messages first and the SDK's own
// `convertToModelMessages` does the rest, exactly as the old harness did, so key order, `content:""` for tool-only
// turns, tool-result shapes and step splitting come out identical.
import { convertToModelMessages, type ModelMessage, type UIMessage } from 'ai';
import { newMessageId, newPartId } from '../ids/index.js';
import { promptText, setText } from '../prompts/index.js';
import type { CompactionPart, MessageWithParts, TextPart } from '../store/model.js';
import type { JsonRecord, ModelInfo } from './types.js';

export const SYNTHETIC_ATTACHMENT_PROMPT = 'Attached media from tool result:';

/** Appended as a trailing assistant message on the last allowed step (only when `agent.steps` is configured). */
export const MAX_STEPS_PROMPT = `CRITICAL - MAXIMUM STEPS REACHED

The maximum number of steps allowed for this task has been reached. Tools are disabled until next user input. Respond with text only.

STRICT REQUIREMENTS:
1. Do NOT make any tool calls (no reads, writes, edits, searches, or any other tools)
2. MUST provide a text response summarizing work done so far
3. This constraint overrides ALL other instructions, including any user requests for edits or tool use

Response must include:
- Statement that maximum steps for this agent have been reached
- Summary of what has been accomplished so far
- List of any remaining tasks that were not completed
- Recommendations for what should be done next

Any attempt to use tools is a critical violation. Respond with text ONLY.`;

export const isMedia = (mime: string): boolean => mime.startsWith('image/') || mime === 'application/pdf';

export interface ToModelMessagesOptions {
  /** replace media with `[Attached <mime>: <name>]` text (compaction input) */
  stripMedia?: boolean;
  /** truncate tool outputs (compaction input) */
  toolOutputMaxChars?: number;
}

type Meta = Record<string, Record<string, unknown>> | undefined;
type UiPart = Record<string, unknown> & { type: string };

function truncateToolOutput(text: string, maxChars?: number): string {
  if (!maxChars || text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[Tool output truncated for compaction: omitted ${text.length - maxChars} chars]`;
}

function providerMeta(metadata: JsonRecord | undefined): Meta {
  if (!metadata) return undefined;
  const { providerExecuted: _providerExecuted, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? (rest as Meta) : undefined;
}

/** Only these SDKs accept media inside tool results; others get it as a follow-up user message. */
function supportsMediaInToolResult(model: ModelInfo): boolean {
  return model.api.npm === '@ai-sdk/anthropic' || model.api.npm === '@ai-sdk/openai';
}

/** What the SDK turns a stored tool output into: plain text, or text plus media parts. */
const toModelOutput = (options: { output: unknown }): unknown => {
  const output = options.output;
  if (typeof output === 'string') return { type: 'text', value: output };
  if (typeof output === 'object' && output !== null) {
    const item = output as { text: string; attachments?: { mime: string; url: string }[] };
    const attachments = (item.attachments ?? []).filter((a) => a.url.startsWith('data:') && a.url.includes(','));
    return {
      type: 'content',
      value: [
        ...(item.text ? [{ type: 'text', text: item.text }] : []),
        ...attachments.map((a) => ({ type: 'media', mediaType: a.mime, data: a.url.slice(a.url.indexOf(',') + 1) })),
      ],
    };
  }
  return { type: 'json', value: output };
};

export async function toModelMessages(
  input: MessageWithParts[],
  model: ModelInfo,
  options: ToModelMessagesOptions = {},
): Promise<ModelMessage[]> {
  const result: { id: string; role: 'user' | 'assistant'; parts: UiPart[] }[] = [];
  const toolNames = new Set<string>();

  for (const msg of input) {
    if (msg.parts.length === 0) continue;

    if (msg.info.role === 'user') {
      const parts: UiPart[] = [];
      for (const part of msg.parts) {
        if (part.type === 'text' && !part.ignored && part.text !== '') parts.push({ type: 'text', text: part.text });
        // text/plain and directory files were already inlined as text parts
        if (part.type === 'file' && part.mime !== 'text/plain' && part.mime !== 'application/x-directory') {
          if (options.stripMedia && isMedia(part.mime)) {
            parts.push({ type: 'text', text: `[Attached ${part.mime}: ${part.filename ?? 'file'}]` });
          } else {
            parts.push({ type: 'file', url: part.url, mediaType: part.mime, filename: part.filename });
          }
        }
        if (part.type === 'compaction') parts.push({ type: 'text', text: 'What did we do so far?' });
        if (part.type === 'subtask') parts.push({ type: 'text', text: 'The following tool was executed by the user' });
      }
      if (parts.length > 0) result.push({ id: msg.info.id, role: 'user', parts });
    }

    if (msg.info.role === 'assistant') {
      const info = msg.info;
      const differentModel = `${model.providerID}/${model.id}` !== `${info.providerID}/${info.modelID}`;
      const media: { mime: string; url: string; filename?: string | undefined }[] = [];

      // failed turns are not replayed, except an abort that already produced visible output
      if (
        info.error &&
        !(info.error.name === 'MessageAbortedError' && msg.parts.some((p) => p.type !== 'step-start' && p.type !== 'reasoning'))
      ) {
        continue;
      }

      // Anthropic signed-thinking turns can carry an empty text separator; keep it as one space so positions survive.
      const hasSignedReasoning = msg.parts.some((p) => {
        if (p.type !== 'reasoning') return false;
        const anthropic = p.metadata?.['anthropic'];
        return typeof anthropic === 'object' && anthropic !== null && (anthropic as JsonRecord)['signature'] != null;
      });

      const parts: UiPart[] = [];
      for (const part of msg.parts) {
        if (part.type === 'text') {
          parts.push({
            type: 'text',
            text: part.text === '' && hasSignedReasoning ? ' ' : part.text,
            ...(differentModel ? {} : { providerMetadata: part.metadata }),
          });
        }
        if (part.type === 'step-start') parts.push({ type: 'step-start' });
        if (part.type === 'tool') {
          toolNames.add(part.tool);
          const base = {
            type: `tool-${part.tool}`,
            toolCallId: part.callID,
            input: part.state.input,
            ...(part.metadata?.['providerExecuted'] ? { providerExecuted: true } : {}),
          };
          const callMeta = differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) };
          const state = part.state;
          if (state.status === 'completed') {
            const outputText = state.time.compacted
              ? '[Old tool result content cleared]'
              : truncateToolOutput(state.output, options.toolOutputMaxChars);
            const attachments = state.time.compacted || options.stripMedia ? [] : (state.attachments ?? []);
            // media the provider cannot take inside a tool result is sent as a separate user message
            const extracted = attachments.filter((a) => isMedia(a.mime) && !supportsMediaInToolResult(model));
            media.push(...extracted);
            const final = attachments.filter((a) => !isMedia(a.mime) || supportsMediaInToolResult(model));
            parts.push({
              ...base,
              state: 'output-available',
              output: final.length > 0 ? { text: outputText, attachments: final } : outputText,
              ...callMeta,
            });
          } else if (state.status === 'error') {
            const output = state.metadata?.['interrupted'] === true ? state.metadata['output'] : undefined;
            if (typeof output === 'string') {
              parts.push({ ...base, state: 'output-available', output, ...callMeta });
            } else {
              parts.push({ ...base, state: 'output-error', errorText: state.error, ...callMeta });
            }
          } else {
            // pending/running: an interrupted run must not leave a dangling tool call
            parts.push({ ...base, state: 'output-error', errorText: '[Tool execution was interrupted]', ...callMeta });
          }
        }
        if (part.type === 'reasoning') {
          if (differentModel) {
            if (part.text.trim().length > 0) parts.push({ type: 'text', text: part.text });
            continue;
          }
          parts.push({ type: 'reasoning', text: part.text, providerMetadata: part.metadata });
        }
      }
      if (parts.length > 0) {
        result.push({ id: info.id, role: 'assistant', parts });
        if (media.length > 0) {
          result.push({
            id: newMessageId(),
            role: 'user',
            parts: [
              { type: 'text', text: SYNTHETIC_ATTACHMENT_PROMPT },
              ...media.map((a) => ({ type: 'file', url: a.url, mediaType: a.mime, filename: a.filename })),
            ],
          });
        }
      }
    }
  }

  const tools = Object.fromEntries(Array.from(toolNames).map((name) => [name, { toModelOutput }]));
  const ui = result.filter((msg) => msg.parts.some((part) => part.type !== 'step-start'));
  return convertToModelMessages(ui as unknown as Omit<UIMessage, 'id'>[], { tools: tools as never });
}

function lastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) if (predicate(items[i] as T)) return i;
  return -1;
}

// ---- compaction view ----

/**
 * What the model sees after a compaction: `[compaction-user, summary, retained tail..., continue-user]`.
 * `msgs` is chronological, oldest first. Messages before the compaction stay in the store but are hidden here.
 */
export function filterCompacted(msgs: Iterable<MessageWithParts>): MessageWithParts[] {
  // walk newest -> oldest until the finished compaction (and its retained tail) is reached
  const newestFirst = Array.from(msgs).reverse();
  const result: MessageWithParts[] = [];
  const completed = new Set<string>();
  let retain: string | undefined;
  for (const msg of newestFirst) {
    result.push(msg);
    if (retain) {
      if (msg.info.id === retain) break;
      continue;
    }
    if (msg.info.role === 'user' && completed.has(msg.info.id)) {
      const part = msg.parts.find((item): item is CompactionPart => item.type === 'compaction');
      if (!part) continue;
      if (!part.tail_start_id) break;
      retain = part.tail_start_id;
      if (msg.info.id === retain) break;
      continue;
    }
    if (msg.info.role === 'assistant' && msg.info.summary && msg.info.finish && !msg.info.error) completed.add(msg.info.parentID);
  }
  result.reverse();

  const compactionIndex = lastIndex(
    result,
    (msg) => msg.info.role === 'user' && msg.parts.some((p) => p.type === 'compaction' && p.tail_start_id !== undefined),
  );
  const compaction = result[compactionIndex];
  const part = compaction?.parts.find((p): p is CompactionPart => p.type === 'compaction' && p.tail_start_id !== undefined);
  const summaryIndex = compaction
    ? result.findIndex(
        (msg, index) =>
          index > compactionIndex && msg.info.role === 'assistant' && msg.info.summary && msg.info.parentID === compaction.info.id,
      )
    : -1;
  const tailIndex = part?.tail_start_id ? result.findIndex((msg) => msg.info.id === part.tail_start_id) : -1;
  if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex) {
    return [
      ...result.slice(compactionIndex, summaryIndex + 1),
      ...result.slice(tailIndex, compactionIndex),
      ...result.slice(summaryIndex + 1),
    ];
  }
  return result;
}

// ---- in-memory reminders ----

/**
 * Plan/build switch reminders appended to the last user message as synthetic text, on a copy: nothing is persisted.
 * ponytail: only the classic (non-"experimental plan mode") path; the plan-file variant needs fs and is unused here.
 */
export function applyReminders(messages: MessageWithParts[], input: { agent: string }): MessageWithParts[] {
  const index = lastIndex(messages, (msg) => msg.info.role === 'user');
  const last = messages[index];
  if (!last) return messages;
  const extra: TextPart[] = [];
  const synthetic = (text: string): TextPart => ({
    id: newPartId(),
    messageID: last.info.id,
    sessionID: last.info.sessionID,
    type: 'text',
    text,
    synthetic: true,
  });
  if (input.agent === 'plan') extra.push(synthetic(promptText('session/plan.txt')));
  const wasPlan = messages.some((msg) => msg.info.role === 'assistant' && msg.info.agent === 'plan');
  if (wasPlan && input.agent === 'build') extra.push(synthetic(promptText('session/build-switch.txt')));
  if (extra.length === 0) return messages;
  // In place, like the old loop: the title side call (forked earlier from the same history) builds its request after
  // this ran and therefore carries the reminder too (parity scenario plan-agent-edit). `messages` come from the store
  // fresh on every loop step, so nothing is persisted.
  last.parts.push(...extra);
  return messages;
}

/** On the last permitted step the loop appends this trailing assistant message (in memory only). */
export function withMaxStepsReminder(messages: ModelMessage[]): ModelMessage[] {
  return [...messages, { role: 'assistant', content: setText('llm/max-steps.txt', MAX_STEPS_PROMPT) }];
}
