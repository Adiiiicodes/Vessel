// Session title side call (02 section 6.3): the first real user message is summarised by the small model with no tools,
// concurrently with the first step, and is not metered through `step-finish`. This module only builds and runs the
// request; whether and when to fire it is the session layer's decision.
import type { ModelMessage } from 'ai';
import { promptText, setText } from '../prompts/index.js';
import type { MessageWithParts, SubtaskPart, UserMessage } from '../store/model.js';
import { toModelMessages } from './messages.js';
import { runStep, type StepEvent, type StepInput, type StepResult } from './stream.js';
import type { ModelInfo } from './types.js';

export const TITLE_USER_PROMPT = 'Generate a title for this conversation:\n';

/** `New session - <iso>` / `Child session - <iso>`: titles still waiting for a generated name. */
export const isDefaultTitle = (title: string): boolean =>
  /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(title);

export interface TitleContext {
  firstUser: UserMessage;
  /** history up to and including the first real user message */
  context: MessageWithParts[];
  /** the first message only ran subtasks: their prompts are the title input */
  subtasks: SubtaskPart[] | undefined;
}

/** Whether a title should be generated now, and from what. undefined = skip. */
export function titleContext(input: { parentID?: string | undefined; title: string; history: MessageWithParts[] }): TitleContext | undefined {
  if (input.parentID) return undefined;
  if (!isDefaultTitle(input.title)) return undefined;
  const real = (m: MessageWithParts): boolean => m.info.role === 'user' && !m.parts.every((p) => 'synthetic' in p && p.synthetic === true);
  const index = input.history.findIndex(real);
  if (index === -1) return undefined;
  if (input.history.filter(real).length !== 1) return undefined;
  const context = input.history.slice(0, index + 1);
  const first = context[index];
  if (!first || first.info.role !== 'user') return undefined;
  const subtasks = first.parts.filter((p): p is SubtaskPart => p.type === 'subtask');
  const onlySubtasks = subtasks.length > 0 && first.parts.every((p) => p.type === 'subtask');
  return { firstUser: first.info, context, subtasks: onlySubtasks ? subtasks : undefined };
}

/**
 * A title needs the gist of the request, not the whole brief: live run a959c63f sent 12k input tokens (the full first message) to name a conversation.
 * Text past this many characters, summed over the messages, is cut; non-text parts (images, files) are dropped, they name nothing.
 */
export const TITLE_BODY_CHARS = 2000;

export function capTitleBody(messages: ModelMessage[], budget = TITLE_BODY_CHARS): ModelMessage[] {
  let left = budget;
  const take = (text: string): string => {
    const out = text.slice(0, left);
    left -= out.length;
    return out;
  };
  return messages.flatMap((m): ModelMessage[] => {
    if (typeof m.content === 'string') return left > 0 ? [{ ...m, content: take(m.content) } as ModelMessage] : [];
    if (!Array.isArray(m.content)) return [m];
    const parts = (m.content as { type: string; text?: string }[]).flatMap((p) => (p.type === 'text' && typeof p.text === 'string' && left > 0 ? [{ ...p, text: take(p.text) }] : []));
    return parts.length > 0 ? [{ ...m, content: parts } as ModelMessage] : [];
  });
}

/** Messages of the title request: the fixed instruction first, then the first user turn (capped, see `TITLE_BODY_CHARS`). */
export async function titleMessages(ctx: TitleContext, model: ModelInfo): Promise<ModelMessage[]> {
  const body: ModelMessage[] = capTitleBody(ctx.subtasks
    ? [{ role: 'user', content: ctx.subtasks.map((p) => p.prompt).join('\n') }]
    : await toModelMessages(ctx.context, model));
  return [{ role: 'user', content: `${setText('llm/title-user.txt', TITLE_USER_PROMPT.trimEnd())}\n` }, ...body];
}

/** `<think>` blocks removed, first non-empty line, 97 chars + "..." past 100. undefined when nothing is left. */
export function cleanTitle(text: string): string | undefined {
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>\s*/g, '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!cleaned) return undefined;
  return cleaned.length > 100 ? cleaned.substring(0, 97) + '...' : cleaned;
}

export interface TitleRequestInput {
  /** the small model (`small_model`, else the session model) */
  model: ModelInfo;
  sessionID: string;
  ctx: TitleContext;
  signal: AbortSignal;
  /** the title agent's prompt; defaults to the bundled title prompt */
  agentPrompt?: string;
  fetch?: typeof fetch;
  version?: string;
  /** called with the finished call's usage (the session layer meters it when telemetry is on) */
  onResult?: (result: StepResult) => void;
}

/** The request the title call sends: no tools, the title prompt as the only system text, retries 2, small options. */
export async function buildTitleStepInput(input: TitleRequestInput): Promise<StepInput> {
  return {
    model: input.model,
    sessionID: input.sessionID,
    agent: { name: 'title', prompt: input.agentPrompt ?? promptText('agents/title.txt') },
    user: { id: input.ctx.firstUser.id },
    system: input.agentPrompt ?? promptText('agents/title.txt'),
    messages: await titleMessages(input.ctx, input.model),
    tools: [],
    small: true,
    retries: 2,
    signal: input.signal,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.version ? { version: input.version } : {}),
  };
}

/** Runs the title call and returns the cleaned title, if the model produced one. Errors propagate. */
export async function generateTitle(input: TitleRequestInput): Promise<string | undefined> {
  let text = '';
  const onEvent = (event: StepEvent): void => {
    if (event.type === 'text-delta') text += event.text;
  };
  const result = await runStep(await buildTitleStepInput(input), onEvent);
  input.onResult?.(result);
  return cleanTitle(text);
}
