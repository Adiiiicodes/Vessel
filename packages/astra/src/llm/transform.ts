// Provider-specific request shaping, reproduced from the old harness for the four providers we ship
// (deepseek / moonshot via openai-compatible, anthropic, openai Responses). Branches that cannot be reached with
// that provider set (bedrock, vertex, gemini, mistral, copilot, gateway...) are intentionally not carried over.
import type { LanguageModelV3Prompt } from '@ai-sdk/provider';
import { mergeDeep } from '../config/index.js';
import type { JsonRecord, ModelInfo } from './types.js';

type Rec = Record<string, unknown>;

/** What the AI SDK middleware hands us, widened enough to edit generically. */
export interface PromptPart {
  type: string;
  text?: string;
  toolCallId?: string;
  mediaType?: string;
  filename?: string;
  data?: unknown;
  output?: { type: string; value: unknown };
  providerOptions?: Rec;
  [key: string]: unknown;
}
export interface PromptMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | PromptPart[];
  providerOptions?: Rec;
}

export const OUTPUT_TOKEN_MAX = 32_000;

const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value);

export function sanitizeSurrogates(content: string): string {
  return content.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
}

/** key the AI SDK reads provider options under, per package (undefined = providerID's own name) */
function sdkKey(npm: string): string | undefined {
  switch (npm) {
    case '@ai-sdk/openai':
      return 'openai';
    case '@ai-sdk/anthropic':
      return 'anthropic';
    default:
      return undefined;
  }
}

// ---- messages (run on the SDK's standardised prompt, inside the language-model middleware) ----

function sanitizeToolOutput(part: PromptPart): void {
  const out = part.output;
  if (!out) return;
  if ((out.type === 'text' || out.type === 'error-text') && typeof out.value === 'string') {
    out.value = sanitizeSurrogates(out.value);
  } else if (out.type === 'content' && Array.isArray(out.value)) {
    out.value = (out.value as PromptPart[]).map((item) => {
      if (item.type === 'text' && typeof item.text === 'string') item.text = sanitizeSurrogates(item.text);
      return item;
    });
  }
}

function normalizeMessages(msgs: PromptMessage[], model: ModelInfo): PromptMessage[] {
  for (const msg of msgs) {
    if (typeof msg.content === 'string') {
      msg.content = sanitizeSurrogates(msg.content);
      continue;
    }
    for (const part of msg.content) {
      if (msg.role === 'tool') {
        if (part.type === 'tool-result') sanitizeToolOutput(part);
      } else if (msg.role === 'user') {
        if (part.type === 'text' && typeof part.text === 'string') part.text = sanitizeSurrogates(part.text);
      } else if (msg.role === 'assistant') {
        if ((part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string') {
          part.text = sanitizeSurrogates(part.text);
        }
        if (part.type === 'tool-result') sanitizeToolOutput(part);
      }
    }
  }

  // Anthropic rejects empty content: drop empty strings, empty text parts and unsigned empty reasoning.
  if (model.api.npm === '@ai-sdk/anthropic') {
    const kept: PromptMessage[] = [];
    for (const msg of msgs) {
      if (typeof msg.content === 'string') {
        if (msg.content !== '') kept.push(msg);
        continue;
      }
      const filtered = msg.content.filter((part) => {
        if (part.type === 'text') return part.text !== '';
        if (part.type === 'reasoning') {
          const anthropic = part.providerOptions?.['anthropic'];
          const meta = isRec(anthropic) ? anthropic : undefined;
          return (
            (part.text ?? '').trim().length > 0 || meta?.['signature'] != null || meta?.['redactedData'] != null
          );
        }
        return true;
      });
      if (filtered.length > 0) kept.push({ ...msg, content: filtered });
    }
    msgs = kept;
  }

  if (model.api.id.includes('claude')) {
    const scrub = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, '_');
    msgs = msgs.map((msg) => {
      if ((msg.role === 'assistant' || msg.role === 'tool') && Array.isArray(msg.content)) {
        return {
          ...msg,
          content: msg.content.map((part) =>
            part.type === 'tool-call' || part.type === 'tool-result'
              ? { ...part, toolCallId: scrub(String(part.toolCallId)) }
              : part,
          ),
        };
      }
      return msg;
    });
  }

  // DeepSeek requires reasoning on every assistant message, even when empty.
  if (model.api.id.toLowerCase().includes('deepseek')) {
    msgs = msgs.map((msg) => {
      if (msg.role !== 'assistant') return msg;
      if (Array.isArray(msg.content)) {
        if (msg.content.some((part) => part.type === 'reasoning')) return msg;
        return { ...msg, content: [...msg.content, { type: 'reasoning', text: '' }] };
      }
      return {
        ...msg,
        content: [...(msg.content ? [{ type: 'text', text: msg.content }] : []), { type: 'reasoning', text: '' }],
      };
    });
  }

  const interleaved = model.capabilities.interleaved;
  if (typeof interleaved === 'object') {
    const field = interleaved.field;
    return msgs.map((msg) => {
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) return msg;
      const reasoningText = msg.content
        .filter((part) => part.type === 'reasoning')
        .map((part) => part.text ?? '')
        .join('');
      const openaiCompatible = msg.providerOptions?.['openaiCompatible'];
      // The field is always set, even when empty: DeepSeek needs it echoed back on every assistant message.
      return {
        ...msg,
        content: msg.content.filter((part) => part.type !== 'reasoning'),
        providerOptions: {
          ...msg.providerOptions,
          openaiCompatible: { ...(isRec(openaiCompatible) ? openaiCompatible : {}), [field]: reasoningText },
        },
      };
    });
  }

  return msgs;
}

function applyCaching(msgs: PromptMessage[], model: ModelInfo): PromptMessage[] {
  const system = msgs.filter((msg) => msg.role === 'system').slice(0, 2);
  const final = msgs.filter((msg) => msg.role !== 'system').slice(-2);

  const providerOptions: Rec = {
    anthropic: { cacheControl: { type: 'ephemeral' } },
    bedrock: { cachePoint: { type: 'default' } },
    openaiCompatible: { cache_control: { type: 'ephemeral' } },
    copilot: { copilot_cache_control: { type: 'ephemeral' } },
    alibaba: { cacheControl: { type: 'ephemeral' } },
  };

  for (const msg of new Set([...system, ...final])) {
    const messageLevel = model.providerID === 'anthropic';
    if (!messageLevel && Array.isArray(msg.content) && msg.content.length > 0) {
      const last = msg.content[msg.content.length - 1];
      if (last && last.type !== 'tool-approval-request' && last.type !== 'tool-approval-response') {
        last.providerOptions = mergeDeep(last.providerOptions ?? {}, providerOptions);
        continue;
      }
    }
    msg.providerOptions = mergeDeep(msg.providerOptions ?? {}, providerOptions);
  }
  return msgs;
}

function mimeToModality(mime: string): 'image' | 'audio' | 'video' | 'pdf' | undefined {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf') return 'pdf';
  return undefined;
}

/** Media the model cannot read becomes an error sentence (every model, since the capability catalog is empty). */
function unsupportedParts(msgs: PromptMessage[], model: ModelInfo): PromptMessage[] {
  return msgs.map((msg) => {
    if (msg.role !== 'user' || !Array.isArray(msg.content)) return msg;
    const content = msg.content.map((part): PromptPart => {
      if (part.type !== 'file' && part.type !== 'image') return part;
      if (part.type === 'image') {
        const match = /^data:([^;]+);base64,(.*)$/.exec(String(part['image']));
        if (match && !match[2]) {
          return { type: 'text', text: 'ERROR: Image file is empty or corrupted. Please provide a valid image.' };
        }
      }
      const mime = part.type === 'image' ? String(part['image']).split(';')[0]!.replace('data:', '') : (part.mediaType ?? '');
      const modality = mimeToModality(mime);
      if (!modality) return part;
      if (model.capabilities.input[modality]) return part;
      const filename = part.type === 'file' ? part.filename : undefined;
      const name = filename ? `"${filename}"` : modality;
      return { type: 'text', text: `ERROR: Cannot read ${name} (this model does not support ${modality} input). Inform the user.` };
    });
    return { ...msg, content };
  });
}

function mapProviderOptions(msgs: PromptMessage[], transform: (options: Rec | undefined) => Rec | undefined): PromptMessage[] {
  return msgs.map((msg) => {
    const next: PromptMessage = { ...msg };
    const mapped = transform(msg.providerOptions);
    if (mapped !== undefined) next.providerOptions = mapped;
    if (Array.isArray(msg.content)) {
      next.content = msg.content.map((part) => {
        if (part.type === 'tool-approval-request' || part.type === 'tool-approval-response') return part;
        const out: PromptPart = { ...part };
        const m = transform(part.providerOptions);
        if (m !== undefined) out.providerOptions = m;
        return out;
      });
    }
    return next;
  });
}

/** The old `ProviderTransform.message`, applied to the SDK-standardised prompt (so it sees system messages too). */
export function transformPrompt(prompt: LanguageModelV3Prompt, model: ModelInfo, options: JsonRecord): LanguageModelV3Prompt {
  let msgs = prompt as unknown as PromptMessage[];
  msgs = unsupportedParts(msgs, model);
  msgs = normalizeMessages(msgs, model);
  if (model.providerID === 'anthropic' || model.api.id.includes('claude') || model.api.npm === '@ai-sdk/anthropic') {
    msgs = applyCaching(msgs, model);
  }

  // providerOptions keys written under the stored provider id are renamed to the key the SDK reads.
  const key = sdkKey(model.api.npm);
  if (key && key !== model.providerID) {
    msgs = mapProviderOptions(msgs, (opts) => {
      if (!opts || !(model.providerID in opts)) return opts;
      const result = { ...opts };
      result[key] = result[model.providerID];
      delete result[model.providerID];
      return result;
    });
  }

  // Responses item ids are stripped so request bodies stay immutable (store:false).
  if (options['store'] !== true && key && model.api.npm === '@ai-sdk/openai') {
    msgs = mapProviderOptions(msgs, (opts) => {
      const own = opts?.[key];
      if (!isRec(own) || !('itemId' in own)) return opts;
      const metadata = { ...own };
      delete metadata['itemId'];
      return { ...opts, [key]: metadata };
    });
  }
  return msgs as unknown as LanguageModelV3Prompt;
}

// ---- sampling parameters ----

export function temperature(model: ModelInfo): number | undefined {
  const id = model.id.toLowerCase();
  if (id.includes('north-mini-code')) return 1.0;
  if (id.includes('qwen')) return 0.55;
  if (id.includes('claude')) return undefined;
  if (id.includes('gemini')) return 1.0;
  if (id.includes('glm-4.6') || id.includes('glm-4.7') || id.includes('minimax-m2')) return 1.0;
  if (id.includes('kimi-k2')) {
    if (['thinking', 'k2.', 'k2p', 'k2-5'].some((s) => id.includes(s))) return 1.0;
    return 0.6;
  }
  return undefined;
}

export function topP(model: ModelInfo): number | undefined {
  const id = model.id.toLowerCase();
  if (id.includes('qwen')) return 1;
  if (['minimax-m2', 'gemini', 'kimi-k2.5', 'kimi-k2p5', 'kimi-k2-5'].some((s) => id.includes(s))) return 0.95;
  return undefined;
}

export function topK(model: ModelInfo): number | undefined {
  const id = model.id.toLowerCase();
  if (id.includes('minimax-m2')) return ['m2.', 'm25', 'm21'].some((s) => id.includes(s)) ? 40 : 20;
  if (id.includes('gemini')) return 64;
  return undefined;
}

/** `min(limit.output, 32000)`, 32000 when the limit is 0/unset. */
export function maxOutputTokens(model: ModelInfo, outputTokenMax = OUTPUT_TOKEN_MAX): number {
  return Math.min(model.limit.output, outputTokenMax) || outputTokenMax;
}

// ---- provider options ----

const isOpenAIFamily = (model: ModelInfo): boolean => model.providerID === 'openai' || model.api.npm === '@ai-sdk/openai';

/** Base options before model/agent/variant overlays. `sessionID` becomes OpenAI's `promptCacheKey`. */
export function baseOptions(input: { model: ModelInfo; sessionID: string; providerOptions?: JsonRecord }): JsonRecord {
  const { model } = input;
  const result: JsonRecord = {};
  if (!model.api.id.includes('claude') && model.api.npm === '@ai-sdk/anthropic') result['toolStreaming'] = false;
  if (isOpenAIFamily(model)) result['store'] = false;
  if (input.providerOptions?.['setCacheKey'] !== false && (isOpenAIFamily(model) || input.providerOptions?.['setCacheKey'])) {
    result['promptCacheKey'] = input.sessionID;
  }
  // gpt-5 family extras (only reachable if a gpt-5 id is configured)
  if (model.api.id.includes('gpt-5') && !model.api.id.includes('gpt-5-chat')) {
    if (!model.api.id.includes('gpt-5-pro')) {
      result['reasoningEffort'] = 'medium';
      if (model.api.npm === '@ai-sdk/openai') {
        result['reasoningSummary'] = 'auto';
        result['include'] = ['reasoning.encrypted_content'];
      }
    }
    if (model.api.id.includes('gpt-5.') && !model.api.id.includes('codex') && !model.api.id.includes('-chat')) {
      result['textVerbosity'] = 'low';
    }
  }
  return result;
}

/** Title/summary side calls: OpenAI keeps `store:false`; everything else sends no base options. */
export function smallOptions(model: ModelInfo): JsonRecord {
  // `variants` is empty in this deployment (reasoning capability is false), so the first variant is {}.
  const small = Object.values(model.variants)[0] ?? {};
  if (isOpenAIFamily(model)) return mergeDeep({ store: false }, small);
  return small;
}

/** Wrap the merged options under the key the SDK reads (`{deepseek:{...}}`, `{anthropic:{...}}`, `{openai:{...}}`). */
export function providerOptions(model: ModelInfo, options: JsonRecord): Record<string, JsonRecord> {
  const usesGate = model.api.npm === '@ai-sdk/openai';
  const normalized =
    usesGate && (model.capabilities.reasoning || options['reasoningEffort'] !== undefined || options['reasoningSummary'] !== undefined)
      ? { ...options, forceReasoning: true }
      : options;
  const usesDotSplit = model.api.npm === '@ai-sdk/openai-compatible' || model.api.npm === '@ai-sdk/openai' || model.api.npm === '@ai-sdk/anthropic';
  const key = sdkKey(model.api.npm) ?? (usesDotSplit ? model.providerID.split('.')[0]! : model.providerID);
  return { [key]: normalized };
}

// ---- tool schemas ----

function sanitizeOpenAISchema(value: unknown): unknown {
  const types = ['string', 'number', 'boolean', 'integer', 'object', 'array', 'null'];
  const compositionKeys = ['anyOf', 'oneOf', 'allOf'];
  if (typeof value === 'boolean') return { type: 'string' };
  if (Array.isArray(value)) return value.map(sanitizeOpenAISchema);
  if (!isRec(value)) return value;

  const result: Rec = {};
  if (typeof value['$ref'] === 'string') result['$ref'] = value['$ref'];
  if (typeof value['description'] === 'string') result['description'] = value['description'];
  if ('const' in value) result['enum'] = [value['const']];
  else if (Array.isArray(value['enum'])) result['enum'] = value['enum'];

  if (isRec(value['properties'])) {
    result['properties'] = Object.fromEntries(Object.entries(value['properties']).map(([k, item]) => [k, sanitizeOpenAISchema(item)]));
  }
  if (Array.isArray(value['required'])) result['required'] = value['required'].filter((item) => typeof item === 'string');
  if ('items' in value) result['items'] = sanitizeOpenAISchema(value['items']);
  if ('additionalProperties' in value) {
    const ap = value['additionalProperties'];
    result['additionalProperties'] = typeof ap === 'boolean' ? ap : sanitizeOpenAISchema(ap);
  }
  for (const key of compositionKeys) {
    const list = value[key];
    if (Array.isArray(list)) result[key] = list.map(sanitizeOpenAISchema);
  }
  for (const key of ['$defs', 'definitions']) {
    const defs = value[key];
    if (isRec(defs)) result[key] = Object.fromEntries(Object.entries(defs).map(([name, item]) => [name, sanitizeOpenAISchema(item)]));
  }

  const rawType = value['type'];
  const schemaTypes: string[] =
    typeof rawType === 'string'
      ? types.includes(rawType) ? [rawType] : []
      : Array.isArray(rawType) ? rawType.filter((item): item is string => typeof item === 'string' && types.includes(item)) : [];

  if (schemaTypes.length === 0 && (typeof result['$ref'] === 'string' || compositionKeys.some((key) => key in result))) return result;

  // MCP schemas may omit `type` while using keywords that imply one.
  const inferred: string[] =
    schemaTypes.length > 0
      ? schemaTypes
      : ['properties', 'required', 'additionalProperties'].some((key) => key in value)
        ? ['object']
        : ['items', 'prefixItems'].some((key) => key in value)
          ? ['array']
          : 'enum' in result || 'format' in value
            ? ['string']
            : ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'].some((key) => key in value)
              ? ['number']
              : [];
  if (inferred.length === 0) return {};

  result['type'] = inferred.length === 1 ? inferred[0] : inferred;
  if (inferred.includes('object') && !('properties' in result)) result['properties'] = {};
  if (inferred.includes('array') && !('items' in result)) result['items'] = { type: 'string' };
  return result;
}

function sanitizeMoonshotSchema(obj: unknown): unknown {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeMoonshotSchema);
  const rec = obj as Rec;
  // Moonshot expands $ref before validation and rejects sibling keywords on the same node.
  if (typeof rec['$ref'] === 'string') return { $ref: rec['$ref'] };
  const result: Rec = Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, sanitizeMoonshotSchema(v)]));
  // tuple-style `items` arrays are unsupported; one schema for all items.
  if (Array.isArray(result['items'])) result['items'] = (result['items'] as unknown[])[0] ?? {};
  return result;
}

/** Per-provider tool schema lowering (`ProviderTransform.schema`). DeepSeek and Anthropic pass through untouched. */
export function toolSchema(model: ModelInfo, schema: JsonRecord): JsonRecord {
  let out = schema;
  if (model.api.npm === '@ai-sdk/openai') out = sanitizeOpenAISchema(out) as JsonRecord;
  if (model.providerID === 'moonshotai' || model.api.id.toLowerCase().includes('kimi')) {
    const sanitized = sanitizeMoonshotSchema(out);
    if (isRec(sanitized)) out = sanitized;
  }
  return out;
}
