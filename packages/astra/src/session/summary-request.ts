// The compaction summary request, as ONE value (system, tools, history, sampling overrides). The default below is the
// behaviour Astra has always had: the compaction agent's own system text, no tools, the head with media stripped and tool
// outputs cut to 2000 chars, then the anchored summary prompt as one user message. 09-phase2-design.md section 3.8
// (cache-safe fork, context/fork.ts) takes over when `compaction.fork` is on and the stash covers the head; any other case
// returns this default request, with `skipped` naming why. `lastRequest` is the stash of the last main-step request.
//
// E3 (10-cache-experiments.md): `tool_choice: "none"` makes DeepSeek drop the tools block from the prompt, so a fork must
// keep the SAME tools with `toolChoice` left at auto and discard any tool call the model emits (the processor discards it;
// context/compaction.ts retries once and then falls back to this default request).
import type { ModelMessage } from 'ai';
import type { AgentInfo } from '../agents/index.js';
import { forkRequest, type ForkSkipReason } from '../context/fork.js';
import { buildSummaryPrompt } from '../context/text.js';
import { toModelMessages } from '../llm/messages.js';
import { buildSystemPrompt } from '../llm/system-prompt.js';
import type { AgentLike, LlmTool, ModelInfo } from '../llm/types.js';
import type { StashedRequest } from '../phase2/index.js';
import type { MessageWithParts, UserMessage } from '../store/model.js';

/** Tool outputs in the summarised head are cut to this many characters. */
export const TOOL_OUTPUT_MAX_CHARS = 2_000;

export interface SummaryRequestInput {
  sessionID: string;
  /** the part of the history to summarise (the retained tail excluded) */
  head: MessageWithParts[];
  tailStartId?: string | undefined;
  previousSummary: string | undefined;
  model: ModelInfo;
  /** the hidden `compaction` agent */
  agent: AgentInfo;
  /** the user message that carries the `compaction` part */
  user: UserMessage;
  /** a provider overflow triggered this compaction: the request has to be smaller than what overflowed, never a fork */
  overflow: boolean;
  /** the last main-step request of the session; only present when `compaction.fork` is on */
  lastRequest?: StashedRequest | undefined;
  /** present when `compaction.fork` is on (`minOutput` = `compaction.forkMinOutput`); `history` is the whole visible history the fork's head is checked against */
  fork?: { minOutput: number; history: MessageWithParts[] } | undefined;
}

export interface SummaryRequest {
  system: string;
  tools: LlmTool[];
  messages: ModelMessage[];
  toolChoice?: 'auto' | 'required' | 'none';
  /** replaces the model's output limit for this request (the fork clamps it to the window) */
  maxOutputTokens?: number;
  /** true when the request shares the main prefix (reported to the `preCompaction` hook) */
  fork?: boolean;
  /** the main step's agent options and user tools/variant, so the forked request keeps the main provider options (E2) */
  step?: { agent: AgentLike; user: { tools?: Record<string, boolean> | undefined; variant?: string | undefined } };
  /** `compaction.fork` was on but the cold request was built (`astra_fork_skipped`) */
  skipped?: ForkSkipReason;
}

export async function buildSummaryRequest(input: SummaryRequestInput): Promise<SummaryRequest> {
  let skipped: ForkSkipReason | undefined;
  if (input.fork) {
    const forked = await forkRequest({
      stash: input.lastRequest,
      history: input.fork.history,
      tailStartId: input.tailStartId,
      previousSummary: input.previousSummary,
      agentPrompt: input.agent.prompt,
      model: input.model,
      overflow: input.overflow,
      minOutput: input.fork.minOutput,
    });
    if ('request' in forked) return forked.request;
    skipped = forked.skip;
  }
  const modelMessages = await toModelMessages(structuredClone(input.head), input.model, {
    stripMedia: true,
    toolOutputMaxChars: TOOL_OUTPUT_MAX_CHARS,
  });
  const prompt = buildSummaryPrompt({ previousSummary: input.previousSummary, context: [] });
  return {
    system: buildSystemPrompt({ model: input.model, agentPrompt: input.agent.prompt, blocks: [], userSystem: input.user.system }),
    tools: [],
    messages: [...modelMessages, { role: 'user', content: [{ type: 'text', text: prompt }] }],
    ...(skipped ? { skipped } : {}),
  };
}
