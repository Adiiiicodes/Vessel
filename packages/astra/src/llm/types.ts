// Shared shapes of the LLM request layer. `ModelInfo` is what the old harness called `Provider.Model`, built from the
// resolved config alone (the models.dev catalog is empty in this deployment, 02 section 7.2).
import type { ResolvedConfig } from '../config/index.js';

export type JsonRecord = Record<string, unknown>;

export interface ModelCapabilities {
  temperature: boolean;
  reasoning: boolean;
  toolcall: boolean;
  input: { text: boolean; image: boolean; audio: boolean; video: boolean; pdf: boolean };
  /** `{field}` moves reasoning text onto assistant messages as that field (DeepSeek `reasoning_content`) */
  interleaved: false | { field: string };
}

export interface ModelInfo {
  providerID: string;
  /** key in the provider's `models` map */
  id: string;
  api: { id: string; url?: string; npm: string };
  limit: { context: number; input?: number; output: number };
  /** USD per 1M tokens */
  cost: { input: number; output: number; cache: { read: number; write: number } };
  options: JsonRecord;
  headers: Record<string, string>;
  variants: Record<string, JsonRecord>;
  capabilities: ModelCapabilities;
  /** provider-level SDK options after loader defaults + config (`baseURL`, `apiKey`, `headers`, timeouts...) */
  providerOptions: JsonRecord;
}

/** A tool as the LLM layer needs it: wire schema plus an optional runner invoked inside the stream. */
export interface LlmTool {
  id: string;
  description: string;
  /** the exact JSON schema (before per-provider sanitising) */
  jsonSchema: JsonRecord;
  /**
   * Run during the stream (the AI SDK dispatches tool calls itself). The resolved value becomes the `tool-result`
   * event output, a throw becomes `tool-error`. Omit for tools whose execution the caller drives elsewhere.
   */
  execute?: (input: unknown, ctx: { toolCallId: string; abortSignal?: AbortSignal; messages: unknown[] }) => Promise<unknown>;
}

export interface AgentLike {
  name: string;
  /** agent prompt; replaces the provider default persona when set */
  prompt?: string;
  options?: JsonRecord;
  temperature?: number;
  topP?: number;
}

export type { ResolvedConfig };
