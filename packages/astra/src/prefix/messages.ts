// Edits of the model-message view that make a delivered text land where the NEXT step's store-based rendering puts it. The next step
// renders the stored parts of the turn's user message and then re-adds the in-memory plan/build reminders at its end (llm/messages.ts
// `applyReminders`), so a part persisted now must sit before those trailing reminders in this step's request too.
import type { ModelMessage } from 'ai';
import type { MessageWithParts } from '../store/index.js';

type TextPart = { type: 'text'; text: string };
const isText = (part: unknown): part is TextPart => typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text';

function lastUserIndex(messages: readonly ModelMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === 'user') return i;
  return -1;
}

function partsOf(message: ModelMessage): unknown[] {
  return typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [...(message.content as unknown[])];
}

const withParts = (message: ModelMessage, parts: unknown[]): ModelMessage => ({ ...message, content: parts } as ModelMessage);

/** Number of trailing parts of the last user message that are one of `reminders`. */
function trailing(parts: readonly unknown[], reminders: readonly string[]): number {
  let n = 0;
  while (n < parts.length && reminders.includes((isText(parts[parts.length - 1 - n]) ? (parts[parts.length - 1 - n] as TextPart).text : undefined) as string)) n++;
  return n;
}

/** The reminder texts that end the last user message, in order. */
export function trailingReminders(messages: readonly ModelMessage[], reminders: readonly string[]): string[] {
  const i = lastUserIndex(messages);
  if (i < 0) return [];
  const parts = partsOf(messages[i] as ModelMessage);
  return parts.slice(parts.length - trailing(parts, reminders)).map((p) => (p as TextPart).text);
}

/** `text` as a new part of the last user message, before its trailing reminders. */
export function insertBeforeReminders(messages: ModelMessage[], text: string, reminders: readonly string[]): ModelMessage[] {
  const i = lastUserIndex(messages);
  if (i < 0) return messages;
  const parts = partsOf(messages[i] as ModelMessage);
  parts.splice(parts.length - trailing(parts, reminders), 0, { type: 'text', text } satisfies TextPart);
  return messages.map((m, at) => (at === i ? withParts(m, parts) : m));
}

/** Drop the LAST trailing part of the last user message (the in-memory copy of a reminder that is already persisted). */
export function dropLastTrailing(messages: ModelMessage[], reminders: readonly string[], text: string): ModelMessage[] {
  const i = lastUserIndex(messages);
  if (i < 0) return messages;
  const parts = partsOf(messages[i] as ModelMessage);
  const last = parts[parts.length - 1];
  if (!isText(last) || last.text !== text || !reminders.includes(text)) return messages;
  parts.pop();
  return messages.map((m, at) => (at === i ? withParts(m, parts) : m));
}

/** First real user message id of the current turn: the last user message none of whose parts was appended by a hook. */
export function turnStartId(history: readonly MessageWithParts[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i] as MessageWithParts;
    if (m.info.role === 'user' && !m.parts.some((p) => p.type === 'text' && typeof p.metadata?.['astra_hook'] === 'string')) return m.info.id;
  }
  return '';
}

/** Whether `text` is already persisted as a synthetic part of the current turn (the turn's user message or a later one). */
export function persistedThisTurn(history: readonly MessageWithParts[], text: string): boolean {
  const start = turnStartId(history);
  return history.some((m) => m.info.id >= start && m.parts.some((p) => p.type === 'text' && p.synthetic === true && p.text === text));
}
