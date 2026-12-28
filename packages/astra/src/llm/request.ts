// Assembles everything one provider request needs besides the stored history: system message, tool table, sampling
// parameters, provider options and headers (the old `LLMRequestPrep.prepare` plus the Codex plugin hooks).
import os from 'node:os';
import { jsonSchema, tool, type ModelMessage, type Tool } from 'ai';
import { mergeDeep } from '../config/index.js';
import {
  baseOptions,
  maxOutputTokens,
  providerOptions as wrapProviderOptions,
  smallOptions,
  temperature,
  toolSchema,
  topK,
  topP,
} from './transform.js';
import type { AgentLike, JsonRecord, LlmTool, ModelInfo } from './types.js';

export const USER_AGENT_PRODUCT = 'astra';

export interface RequestInput {
  model: ModelInfo;
  sessionID: string;
  /** set for subagent sessions */
  parentSessionID?: string | undefined;
  agent: AgentLike;
  user: {
    id: string;
    /** `tools: {name: false}` on the prompt body hides those tools for this turn */
    tools?: Record<string, boolean> | undefined;
    variant?: string | undefined;
  };
  /** the final system string, see `assembleSystemPrompt` */
  system: string;
  /** `toModelMessages` output (with in-memory reminders applied by the caller) */
  messages: ModelMessage[];
  /** tools already filtered by the permission rules; `invalid` stays in so repaired calls can run */
  tools: LlmTool[];
  /** title/summary side call: fewer provider options */
  small?: boolean;
  toolChoice?: 'auto' | 'required' | 'none';
  /** overrides the model's output limit for this request (the compaction summary clamps it to the window) */
  maxOutputTokens?: number;
  /** AI SDK retries (the harness retries itself, so 0 except title which uses 2) */
  retries?: number;
  /** build version in the User-Agent */
  version?: string;
  /** OS string for the OpenAI `User-Agent` hook, e.g. `linux 6.1; x64` */
  osInfo?: string;
}

export interface PreparedRequest {
  /** system message first, then history */
  messages: ModelMessage[];
  /** alphabetical (localeCompare), as sent on the wire */
  tools: Record<string, Tool>;
  /** everything except `invalid` */
  activeTools: string[];
  params: {
    temperature?: number;
    topP?: number;
    topK?: number;
    maxOutputTokens?: number;
  };
  /** after the SDK-key wrapping, ready for `streamText` */
  providerOptions: Record<string, JsonRecord>;
  /** merged options before wrapping (the prompt transform reads `store` from it) */
  options: JsonRecord;
  headers: Record<string, string>;
}

export function prepareRequest(input: RequestInput): PreparedRequest {
  const { model } = input;
  const variant = !input.small && input.user.variant ? model.variants[input.user.variant] : undefined;
  const base = input.small
    ? smallOptions(model)
    : baseOptions({ model, sessionID: input.sessionID, providerOptions: model.providerOptions });
  const options = mergeDeep(mergeDeep(mergeDeep(base, model.options), input.agent.options ?? {}), variant ?? {});

  const params: PreparedRequest['params'] = {};
  const temp = model.capabilities.temperature ? (input.agent.temperature ?? temperature(model)) : undefined;
  if (temp !== undefined) params.temperature = temp;
  const p = input.agent.topP ?? topP(model);
  if (p !== undefined) params.topP = p;
  const k = topK(model);
  if (k !== undefined) params.topK = k;
  // Codex hook: OpenAI requests carry no max output tokens (the compaction maths still uses the limit).
  if (model.providerID !== 'openai') params.maxOutputTokens = input.maxOutputTokens ?? maxOutputTokens(model);

  const version = input.version ?? 'local';
  const headers: Record<string, string> = {
    'x-session-affinity': input.sessionID,
    'X-Session-Id': input.sessionID,
    ...(input.parentSessionID ? { 'x-parent-session-id': input.parentSessionID } : {}),
    'User-Agent': `${USER_AGENT_PRODUCT}/${version}`,
    ...model.headers,
  };
  if (model.providerID === 'openai') {
    headers['originator'] = USER_AGENT_PRODUCT;
    headers['User-Agent'] = `${USER_AGENT_PRODUCT}/${version} (${input.osInfo ?? `${os.platform()} ${os.release()}; ${os.arch()}`})`;
    headers['session-id'] = input.sessionID;
  }

  const strict = model.api.npm === '@ai-sdk/openai';
  const entries: [string, Tool][] = [];
  for (const item of input.tools) {
    if (input.user.tools?.[item.id] === false) continue;
    const built: Tool = item.execute
      ? tool({
          description: item.description,
          inputSchema: jsonSchema(toolSchema(model, item.jsonSchema) as never),
          execute: (args, ctx) => item.execute!(args, { toolCallId: ctx.toolCallId, ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}), messages: ctx.messages }),
        })
      : tool({ description: item.description, inputSchema: jsonSchema(toolSchema(model, item.jsonSchema) as never) });
    // Codex parity: Responses-API function tools are registered with strict:false
    entries.push([item.id, strict ? ({ ...built, strict: false } as Tool) : built]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  const tools = Object.fromEntries(entries);

  const system: ModelMessage = { role: 'system', content: input.system };
  return {
    messages: [system, ...input.messages],
    tools,
    activeTools: Object.keys(tools).filter((name) => name !== 'invalid'),
    params,
    providerOptions: wrapProviderOptions(model, options),
    options,
    headers,
  };
}
