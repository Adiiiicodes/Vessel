// Model resolution from the sealed config and construction of AI SDK language models for the four providers we ship.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModelV3 } from '@ai-sdk/provider';
import { mergeDeep } from '../config/index.js';
import type { ModelConfig, ResolvedConfig } from '../config/index.js';
import { HeaderTimeoutError, ResponseStreamError } from './errors.js';
import type { JsonRecord, ModelInfo } from './types.js';

export const OPENAI_HEADER_TIMEOUT_DEFAULT = 10_000;
export const ANTHROPIC_BETA = 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14';

export class ModelNotFoundError extends Error {
  public override readonly name = 'ProviderModelNotFoundError';
  constructor(
    public readonly providerID: string,
    public readonly modelID: string,
    public readonly suggestions: string[] = [],
  ) {
    super(`Model not found: ${providerID}/${modelID}.${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''}`);
  }
}

/**
 * The old harness's `Did you mean` list: fuzzysort (limit 3) over the ids, else the ids sharing the most
 * alphanumeric words with the request (ties by id). ponytail: fuzzysort's scoring is approximated by "is a subsequence,
 * tighter match first" -- exact for the one-to-few models a sealed provider carries; add fuzzysort if that changes.
 */
export function suggestIds(query: string, ids: string[]): string[] {
  const q = query.toLowerCase();
  const fuzzy = ids
    .map((id) => {
      const t = id.toLowerCase();
      let at = -1;
      let gaps = 0;
      for (const ch of q) {
        const next = t.indexOf(ch, at + 1);
        if (next === -1) return undefined;
        if (at !== -1) gaps += next - at - 1;
        at = next;
      }
      return { id, gaps };
    })
    .filter((m): m is { id: string; gaps: number } => m !== undefined)
    .sort((a, b) => a.gaps - b.gaps || a.id.length - b.id.length)
    .slice(0, 3)
    .map((m) => m.id);
  if (fuzzy.length) return fuzzy;
  const words = q.split(/[^a-z0-9]+/).filter((part) => part.length > 1);
  return ids
    .map((id) => ({ id, score: words.filter((word) => id.toLowerCase().includes(word)).length }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, 3)
    .map((item) => item.id);
}

/** `provider/model` split at the first slash (model ids may contain slashes). */
export function parseModel(value: string): { providerID: string; modelID: string } {
  const index = value.indexOf('/');
  if (index === -1) return { providerID: value, modelID: '' };
  return { providerID: value.slice(0, index), modelID: value.slice(index + 1) };
}

/** Provider-specific defaults the old harness applied under the config's `provider.<id>.options`. */
function loaderOptions(providerID: string): JsonRecord {
  if (providerID === 'anthropic') return { headers: { 'anthropic-beta': ANTHROPIC_BETA } };
  if (providerID === 'openai') return { headerTimeout: OPENAI_HEADER_TIMEOUT_DEFAULT };
  return {};
}

const isRec = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Builds a ModelInfo from config. Mirrors the old catalog merge with an empty models.dev catalog: capabilities
 * default to text-only/no-temperature, costs come from the config, DeepSeek-on-openai-compatible interleaves reasoning.
 */
export function resolveModel(
  config: ResolvedConfig,
  ref: { providerID: string; modelID: string },
  env: NodeJS.ProcessEnv = process.env,
): ModelInfo {
  const provider = config.provider?.[ref.providerID];
  const model: ModelConfig | undefined = provider?.models?.[ref.modelID];
  if (!provider || !model) {
    const suggestions = provider
      ? suggestIds(ref.modelID, Object.keys(provider.models ?? {}))
      : suggestIds(ref.providerID, Object.keys(config.provider ?? {}));
    throw new ModelNotFoundError(ref.providerID, ref.modelID, suggestions);
  }

  const npm = model.provider?.npm ?? provider.npm ?? '';
  const apiID = model.id ?? ref.modelID;
  const url = model.provider?.api ?? provider.api;
  const providerOptions = mergeDeep(loaderOptions(ref.providerID), provider.options ?? {});
  const apiKey = (provider.env ?? []).map((name) => env[name]).find(Boolean);
  if (providerOptions['apiKey'] === undefined && provider.env?.length === 1 && apiKey) providerOptions['apiKey'] = apiKey;

  const interleaved = model['interleaved'];
  return {
    providerID: ref.providerID,
    id: ref.modelID,
    api: { id: apiID, ...(url === undefined ? {} : { url }), npm },
    limit: {
      context: model.limit?.context ?? 0,
      ...(model.limit?.input === undefined ? {} : { input: model.limit.input }),
      output: model.limit?.output ?? 0,
    },
    cost: {
      input: model.cost?.input ?? 0,
      output: model.cost?.output ?? 0,
      cache: { read: model.cost?.cache_read ?? 0, write: model.cost?.cache_write ?? 0 },
    },
    options: model.options ?? {},
    headers: model.headers ?? {},
    variants: Object.fromEntries(
      Object.entries(model.variants ?? {}).filter(([, v]) => !(isRec(v) && v['disabled'])).map(([k, v]) => {
        const { disabled: _disabled, ...rest } = v;
        return [k, rest];
      }),
    ),
    capabilities: {
      temperature: model.temperature ?? false,
      reasoning: model.reasoning ?? false,
      toolcall: model.tool_call ?? true,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved:
        isRec(interleaved) && typeof interleaved['field'] === 'string'
          ? { field: interleaved['field'] }
          : npm === '@ai-sdk/openai-compatible' && apiID.includes('deepseek')
            ? { field: 'reasoning_content' }
            : false,
    },
    providerOptions,
  };
}

// ---- fetch wrapper: header / chunk / overall timeouts ----

function wrapSSE(res: Response, ms: number, controller: AbortController): Response {
  if (!(ms > 0) || !res.body || !res.headers.get('content-type')?.includes('text/event-stream')) return res;
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(out) {
      const part = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
        const timer = setTimeout(() => {
          const error = new ResponseStreamError('SSE read timed out');
          controller.abort(error);
          void reader.cancel(error);
          reject(error);
        }, ms);
        reader.read().then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        );
      });
      if (part.done) out.close();
      else out.enqueue(part.value);
    },
    async cancel(reason) {
      controller.abort(reason);
      await reader.cancel(reason);
    },
  });
  return new Response(body, { headers: new Headers(res.headers), status: res.status, statusText: res.statusText });
}

/** `AbortSignal.any` (Node 20.3+; the pinned @types/node does not declare it). */
function anySignal(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function timeoutFetch(base: typeof fetch, options: JsonRecord): typeof fetch {
  const chunkTimeout = options['chunkTimeout'];
  const headerTimeout = options['headerTimeout'];
  const timeout = options['timeout'];
  return async (input, init) => {
    const opts: RequestInit = { ...init };
    const chunkController = typeof chunkTimeout === 'number' && chunkTimeout > 0 ? new AbortController() : undefined;
    const headerMs = typeof headerTimeout === 'number' ? headerTimeout : undefined;
    const headerController = headerMs === undefined ? undefined : new AbortController();
    const headerTimer =
      headerController && headerMs !== undefined ? setTimeout(() => headerController.abort(new HeaderTimeoutError(headerMs)), headerMs) : undefined;
    const signals: AbortSignal[] = [];
    if (opts.signal) signals.push(opts.signal);
    if (chunkController) signals.push(chunkController.signal);
    if (headerController) signals.push(headerController.signal);
    if (typeof timeout === 'number') signals.push(AbortSignal.timeout(timeout));
    if (signals.length === 1) opts.signal = signals[0]!;
    else if (signals.length > 1) opts.signal = anySignal(signals);

    const res = await base(input, opts).finally(() => clearTimeout(headerTimer));
    return chunkController ? wrapSSE(res, chunkTimeout as number, chunkController) : res;
  };
}

export interface CreateModelOptions {
  /** replaces the global fetch (tests record the outgoing request here) */
  fetch?: typeof fetch;
}

/** The SDK language model for `model`, OpenAI through the Responses API, the others as chat/messages. */
export function createLanguageModel(model: ModelInfo, opts: CreateModelOptions = {}): LanguageModelV3 {
  const options: JsonRecord = { ...model.providerOptions };
  if (model.api.npm === '@ai-sdk/openai-compatible' && options['includeUsage'] !== false) options['includeUsage'] = true;

  const configured = options['baseURL'];
  const baseURL = typeof configured === 'string' && configured !== '' ? configured : model.api.url;
  if (baseURL !== undefined) options['baseURL'] = baseURL;
  if (Object.keys(model.headers).length > 0) {
    options['headers'] = { ...(isRec(options['headers']) ? options['headers'] : {}), ...model.headers };
  }

  const baseFetch = opts.fetch ?? fetch;
  const wrapped = timeoutFetch(baseFetch, options);
  delete options['chunkTimeout'];
  delete options['headerTimeout'];
  delete options['timeout'];

  const settings = { name: model.providerID, ...options, fetch: wrapped } as never;
  switch (model.api.npm) {
    case '@ai-sdk/openai-compatible':
      return createOpenAICompatible(settings).languageModel(model.api.id);
    case '@ai-sdk/anthropic':
      return createAnthropic(settings).languageModel(model.api.id);
    case '@ai-sdk/openai':
      return createOpenAI(settings).responses(model.api.id);
    default:
      throw new Error(`Unsupported provider package ${model.api.npm}`);
  }
}
