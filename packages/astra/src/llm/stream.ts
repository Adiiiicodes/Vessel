// One LLM step: `streamText` with the default single-step stop, normalised into the events the processor consumes.
// Tool calls are dispatched by the AI SDK inside the stream (through `LlmTool.execute`); `finish-step` arrives after
// they completed. Retries are NOT done here (maxRetries 0): see retry.ts.
import { streamText, wrapLanguageModel, type ModelMessage } from 'ai';
import type { LanguageModelV3, SharedV3ProviderOptions } from '@ai-sdk/provider';
import type { TokenUsage } from '../store/model.js';
import { capEcho } from '../tools/invalid.js';
import { abortError } from './errors.js';
import { createLanguageModel } from './providers.js';
import { prepareRequest, type PreparedRequest, type RequestInput } from './request.js';
import { transformPrompt } from './transform.js';
import type { LlmTool } from './types.js';
import { getUsage, normalizeUsage, providerIdentity } from './usage.js';

export type FinishReason = 'stop' | 'length' | 'tool-calls' | 'content-filter' | 'error' | 'unknown';
type Meta = Record<string, Record<string, unknown>> | undefined;

export type StepEvent =
  | { type: 'start-step' }
  | { type: 'text-start'; id: string; metadata?: Meta }
  | { type: 'text-delta'; id: string; text: string; metadata?: Meta }
  | { type: 'text-end'; id: string; metadata?: Meta }
  | { type: 'reasoning-start'; id: string; metadata?: Meta }
  | { type: 'reasoning-delta'; id: string; text: string; metadata?: Meta }
  | { type: 'reasoning-end'; id: string; metadata?: Meta }
  | { type: 'tool-input-start'; id: string; name: string; metadata?: Meta }
  | { type: 'tool-input-delta'; id: string; name: string; text: string }
  | { type: 'tool-input-end'; id: string; name: string; metadata?: Meta }
  /** `name` is `invalid` when the arguments failed to parse and the repair hook redirected the call */
  | { type: 'tool-call'; id: string; name: string; input: unknown; providerExecuted?: boolean; metadata?: Meta }
  | { type: 'tool-result'; id: string; name: string; output: unknown; providerExecuted?: boolean }
  | { type: 'tool-error'; id: string; name: string; error: unknown }
  | {
      type: 'finish-step';
      reason: FinishReason;
      tokens: TokenUsage;
      cost: number;
      /** `step-finish.provider`: the provider response id and served model */
      provider?: { id?: string; model?: string };
      /** DeepSeek `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` when the provider reported them, else the normalised cache read / non-cached input */
      cache: { hit: number; miss: number };
      metadata?: Meta;
    }
  | { type: 'finish'; reason: FinishReason };

export interface StepResult {
  reason: FinishReason;
  tokens: TokenUsage;
  cost: number;
  provider?: { id?: string; model?: string };
}

export interface StepInput extends RequestInput {
  signal: AbortSignal;
  /** `invalid.echoCapChars`: caps the error echoed in the repaired `invalid` tool-part input; 0 / unset = whole */
  invalidEchoCapChars?: number;
  /** the SDK model; built from `model` when omitted */
  language?: LanguageModelV3;
  /** replaces the global fetch of a model built here (tests) */
  fetch?: typeof fetch;
  /** called once with the request as `prepareRequest` built it, before it is sent (Phase 2 request stash) */
  onPrepared?: (prepared: PreparedRequest) => void;
}

const REASONS = new Set<string>(['stop', 'length', 'tool-calls', 'content-filter', 'error']);
export const finishReason = (value: string | undefined): FinishReason => (value !== undefined && REASONS.has(value) ? (value as FinishReason) : 'unknown');

/**
 * The old runtime (Bun) worded the native JSON failure inside the AI SDK's "JSON parsing failed" message as
 * `JSON Parse error: ...`, and that text is replayed to the model in the `invalid` tool result. Node words the two
 * truncation cases differently, so they are mapped back. ponytail: other V8 messages pass through unchanged.
 */
export function bunStyleJsonError(message: string): string {
  return message
    .replace(/\nError message: Unterminated string in JSON at position \d+.*$/s, '\nError message: JSON Parse error: Unterminated string')
    .replace(/\nError message: Unexpected end of JSON input$/, '\nError message: JSON Parse error: Unexpected EOF');
}

/** The provider's own cache counters (DeepSeek reports them in the raw usage); the normalised tokens otherwise. */
function providerCache(usage: unknown, tokens: TokenUsage): { hit: number; miss: number } {
  const raw = typeof usage === 'object' && usage !== null ? (usage as { raw?: unknown }).raw : undefined;
  const field = (name: string): number | undefined => {
    const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)[name] : undefined;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  return { hit: field('prompt_cache_hit_tokens') ?? tokens.cache.read, miss: field('prompt_cache_miss_tokens') ?? tokens.input };
}

const asMeta = (value: unknown): Meta => (typeof value === 'object' && value !== null ? (value as Meta) : undefined);
const withMeta = (metadata: Meta): { metadata?: Meta } => (metadata === undefined ? {} : { metadata });

/**
 * Runs one step to completion, calling `onEvent` for every normalised event in order (awaiting it, so handlers can
 * persist before the next event). Rejects with the raw SDK/network error for stream failures (classify with
 * `fromError`), and with an AbortError when `signal` aborted.
 */
export async function runStep(input: StepInput, onEvent: (event: StepEvent) => void | Promise<void>): Promise<StepResult> {
  const prepared = prepareRequest(input);
  input.onPrepared?.(prepared);
  const language = input.language ?? createLanguageModel(input.model, input.fetch ? { fetch: input.fetch } : {});
  const toolNames = prepared.tools;
  // Tool start is gated on the consumer: see the `tool-call` case below.
  const gates = new Map<string, () => void>();
  const opened = new Set<string>();
  const gated = Object.fromEntries(
    Object.entries(prepared.tools).map(([name, built]) => {
      const run = built.execute;
      if (!run) return [name, built];
      const execute: typeof run = (args, options) =>
        new Promise<void>((resolve) => {
          if (opened.has(options.toolCallId) || options.abortSignal?.aborted) return resolve();
          gates.set(options.toolCallId, resolve);
          options.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- the SDK types a tool result as any
        }).then(() => run(args, options));
      return [name, { ...built, execute }];
    }),
  );

  const result = streamText({
    onError: () => undefined, // surfaced through the stream's `error` part
    experimental_repairToolCall: (failed) => {
      const lower = failed.toolCall.toolName.toLowerCase();
      if (lower !== failed.toolCall.toolName && toolNames[lower]) return Promise.resolve({ ...failed.toolCall, toolName: lower });
      return Promise.resolve({
        ...failed.toolCall,
        input: JSON.stringify({ tool: failed.toolCall.toolName, error: capEcho(bunStyleJsonError(failed.error.message), input.invalidEchoCapChars ?? 0) }),
        toolName: 'invalid',
      });
    },
    ...prepared.params,
    providerOptions: prepared.providerOptions as SharedV3ProviderOptions,
    activeTools: prepared.activeTools,
    tools: gated,
    ...(input.toolChoice ? { toolChoice: input.toolChoice } : {}),
    abortSignal: input.signal,
    headers: prepared.headers,
    maxRetries: input.retries ?? 0,
    messages: prepared.messages,
    model: wrapLanguageModel({
      model: language,
      middleware: [
        {
          specificationVersion: 'v3' as const,
          transformParams: (args) => {
            if (args.type === 'stream') args.params.prompt = transformPrompt(args.params.prompt, input.model, prepared.options);
            return Promise.resolve(args.params);
          },
        },
      ],
    }),
  });

  const names = new Map<string, string>();
  let last: StepResult | undefined;
  let aborted = false;

  try {
    for await (const part of result.fullStream) {
      switch (part.type) {
        case 'start-step':
          await onEvent({ type: 'start-step' });
          break;
        case 'text-start':
          await onEvent({ type: 'text-start', id: part.id, ...withMeta(asMeta(part.providerMetadata)) });
          break;
        case 'text-delta':
          await onEvent({ type: 'text-delta', id: part.id, text: part.text, ...withMeta(asMeta(part.providerMetadata)) });
          break;
        case 'text-end':
          await onEvent({ type: 'text-end', id: part.id, ...withMeta(asMeta(part.providerMetadata)) });
          break;
        case 'reasoning-start':
          await onEvent({ type: 'reasoning-start', id: part.id, ...withMeta(asMeta(part.providerMetadata)) });
          break;
        case 'reasoning-delta':
          await onEvent({ type: 'reasoning-delta', id: part.id, text: part.text, ...withMeta(asMeta(part.providerMetadata)) });
          break;
        case 'reasoning-end':
          await onEvent({ type: 'reasoning-end', id: part.id, ...withMeta(asMeta(part.providerMetadata)) });
          break;
        case 'tool-input-start':
          names.set(part.id, part.toolName);
          await onEvent({ type: 'tool-input-start', id: part.id, name: part.toolName, ...withMeta(asMeta(part.providerMetadata)) });
          break;
        case 'tool-input-delta':
          await onEvent({ type: 'tool-input-delta', id: part.id, name: names.get(part.id) ?? 'unknown', text: part.delta ?? '' });
          break;
        case 'tool-input-end':
          await onEvent({ type: 'tool-input-end', id: part.id, name: names.get(part.id) ?? 'unknown', ...withMeta(asMeta(part.providerMetadata)) });
          break;
        case 'tool-call':
          names.set(part.toolCallId, part.toolName);
          // Old event order. The old harness consumed the stream through extra scheduler hops and with back-pressure: a
          // tool ran until its first real I/O suspension (child session created, question or todo published, an
          // `output: ""` metadata frame, a permission ask after a path scan ...) BEFORE the call reached the processor
          // that marks it `running`, and the next call's chunks were not parsed (nor its tool started) until then.
          // Reproduced explicitly: a tool starts when the consumer receives its call (so it cannot run ahead of the
          // consumer through the SDK's buffering), and the consumer then yields one macrotask, so microtask-only
          // prefixes finish first while I/O-bound ones (a cold parser load, a parked ask) have not. See
          // 06-parity-report "Event ordering".
          if (!part.providerExecuted) {
            opened.add(part.toolCallId);
            gates.get(part.toolCallId)?.();
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          await onEvent({
            type: 'tool-call',
            id: part.toolCallId,
            name: part.toolName,
            input: part.input,
            ...(part.providerExecuted === undefined ? {} : { providerExecuted: part.providerExecuted }),
            ...withMeta(asMeta(part.providerMetadata)),
          });
          break;
        case 'tool-result':
          await onEvent({
            type: 'tool-result',
            id: part.toolCallId,
            name: names.get(part.toolCallId) ?? part.toolName,
            output: part.output,
            ...(part.providerExecuted === undefined ? {} : { providerExecuted: part.providerExecuted }),
          });
          names.delete(part.toolCallId);
          break;
        case 'tool-error':
          await onEvent({ type: 'tool-error', id: part.toolCallId, name: names.get(part.toolCallId) ?? part.toolName, error: part.error });
          names.delete(part.toolCallId);
          break;
        case 'finish-step': {
          const metadata = asMeta(part.providerMetadata);
          const { cost, tokens } = getUsage({ model: input.model, usage: normalizeUsage(part.usage) ?? {}, metadata });
          const provider = providerIdentity(part.response);
          const reason = finishReason(part.finishReason);
          last = { reason, tokens, cost, ...(provider ? { provider } : {}) };
          const cache = providerCache(part.usage, tokens);
          await onEvent({ type: 'finish-step', reason, tokens, cost, ...(provider ? { provider } : {}), cache, ...withMeta(metadata) });
          break;
        }
        case 'finish':
          await onEvent({ type: 'finish', reason: finishReason(part.finishReason) });
          break;
        case 'error':
          // a failure caused by our own abort (terminated socket, cancelled body) is an abort, not a retryable error
          throw input.signal.aborted ? abortError() : part.error;
        case 'abort':
          aborted = true;
          break;
        default:
          break; // source, file, raw, tool-output-denied, tool-approval-request: not used
      }
    }
  } catch (error) {
    if (input.signal.aborted) throw abortError();
    throw error;
  }

  if (aborted || input.signal.aborted) throw abortError();
  if (!last) throw new Error('LLM stream ended without a finish-step');
  return last;
}

export type { LlmTool, ModelMessage };
