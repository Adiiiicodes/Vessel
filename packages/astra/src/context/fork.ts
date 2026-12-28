// Cache-safe compaction fork (09-phase2-design.md section 3.8, flag `compaction.fork`).
//
// The summary request is the LAST MAIN REQUEST byte for byte (system, tools, history as sent, stashed at the request seam)
// plus ONE appended user message with the summary instruction, so it hits the main prefix instead of re-billing the whole
// head cold. Rules that keep it a hit, each one a measured cache breaker:
//  - the SAME tools stay in the request and `toolChoice` stays unset (= auto): 10-cache-experiments.md E3, `tool_choice:"none"`
//    makes DeepSeek drop the tools block from the prompt. The model may still emit a tool call; the processor discards it
//    (`discardToolCalls`) and the compaction module retries / falls back when no summary text came out;
//  - the same model, agent options and variant as the main step (E2: toggling reasoning breaks the cache), so the stashed
//    agent and `user.variant` ride along as `SummaryRequest.step`;
//  - `execute` is stripped from the tools (the wire schema is identical) so a stray tool call can never run during a summary.
// The head may run PAST the stash: compaction fires after the step that crossed the window finished, so that step's assistant
// message and tool results are in the head but not in the request that was sent. Then the request is the stash byte for byte,
// then those newer head messages, then the instruction: the cached prefix is the whole stash and only the new tail is cold
// (docs/astra-rebuild/34-owner-run-perf.md section 2). Before this the whole fork was skipped (`head_not_in_stash`) and the
// summary was a cold 0% hit: 21-40 s and about $0.04 per compaction in the owner's runs.
// `forkRequest` returns either the request or the reason it does not apply (`astra_fork_skipped`).
import type { ModelMessage } from 'ai';
import { toModelMessages } from '../llm/messages.js';
import { maxOutputTokens } from '../llm/transform.js';
import type { LlmTool, ModelInfo } from '../llm/types.js';
import type { StashedRequest } from '../phase2/index.js';
import type { SummaryRequest } from '../session/summary-request.js';
import type { MessageWithParts } from '../store/model.js';
import { buildSummaryPrompt } from './text.js';

export type ForkSkipReason = 'overflow' | 'no_stash' | 'model_mismatch' | 'head_not_in_stash' | 'output_room';

export interface ForkInput {
  stash: StashedRequest | undefined;
  /** the whole visible history (prior compaction pair included) as the loop sent it, oldest first */
  history: MessageWithParts[];
  /** where the verbatim tail starts, if any */
  tailStartId: string | undefined;
  previousSummary: string | undefined;
  /** the compaction agent's prompt text (summarise only, do not answer, do not mention summarising) */
  agentPrompt: string | undefined;
  model: ModelInfo;
  overflow: boolean;
  /** `compaction.forkMinOutput` */
  minOutput: number;
}

/** About 3.7 characters per token on this content (cost-model calibration); `chars / 4` runs up to 11% low. */
const tokensOf = (text: string): number => Math.ceil(text.length / 3.7);

function stripExecute(tools: LlmTool[]): LlmTool[] {
  return tools.map(({ id, description, jsonSchema }) => ({ id, description, jsonSchema }));
}

/** Prompt tokens the provider counted for the stashed request: the usage of the last finished main step. */
function stashPromptTokens(history: MessageWithParts[]): number | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const info = history[i]?.info;
    if (info?.role !== 'assistant' || info.summary || !info.finish) continue;
    const tokens = info.tokens.input + info.tokens.cache.read + info.tokens.cache.write;
    if (tokens > 0) return tokens;
  }
  return undefined;
}

const sameMessage = (a: ModelMessage | undefined, b: ModelMessage | undefined): boolean =>
  a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b);

/** How the model finds where the kept tail starts: it never sees message ids, so quote the first message of the tail. */
function describeStart(message: ModelMessage): string {
  const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
  return `a ${message.role} message that begins ${JSON.stringify(text.slice(0, 160))}`;
}

export async function forkRequest(input: ForkInput): Promise<{ request: SummaryRequest } | { skip: ForkSkipReason }> {
  if (input.overflow) return { skip: 'overflow' };
  const { stash } = input;
  if (!stash) return { skip: 'no_stash' };
  const main = stash.input;
  if (main.model.id !== input.model.id || main.model.providerID !== input.model.providerID) return { skip: 'model_mismatch' };

  // the head (everything before the kept tail) must be a prefix of the stashed request, or the summary would miss messages
  const tailAt = input.tailStartId === undefined ? -1 : input.history.findIndex((m) => m.info.id === input.tailStartId);
  const before = tailAt < 0 ? input.history : input.history.slice(0, tailAt);
  const rendered = await toModelMessages(structuredClone(before), input.model);
  const last = rendered.at(-1);
  let end = -1;
  for (let i = rendered.length - 1; i < main.messages.length; i++) {
    if (sameMessage(main.messages[i], last)) {
      end = i;
      break;
    }
  }
  // the head runs past the stash: the stash is its exact prefix and the rest is what the step after the stash produced
  const stashLength = main.messages.length;
  const extendsStash = end < 0 && stashLength > 0 && rendered.length > stashLength && sameMessage(rendered[stashLength - 1], main.messages[stashLength - 1]) && sameMessage(rendered[0], main.messages[0]);
  if (end < 0 && !extendsStash) return { skip: 'head_not_in_stash' };
  const newer: ModelMessage[] = extendsStash ? rendered.slice(stashLength) : [];
  const kept = extendsStash ? 0 : main.messages.length - (end + 1);

  const boundary =
    kept > 0
      ? `The last ${kept} message${kept === 1 ? '' : 's'} of the conversation above, starting with ${describeStart(main.messages[end + 1] as ModelMessage)}, are kept word for word after your summary. Summarize only what comes before them.`
      : 'Summarize the whole conversation above.';
  const instruction = [
    input.agentPrompt?.trim(),
    'Do not call any tools. Reply with the summary as plain text only.',
    boundary,
    buildSummaryPrompt({ previousSummary: input.previousSummary, context: [] }),
  ]
    .filter(Boolean)
    .join('\n\n');

  const stashTokens = stashPromptTokens(input.history) ?? tokensOf(JSON.stringify([main.system, main.tools.map((t) => [t.id, t.description, t.jsonSchema]), main.messages]));
  const room = input.model.limit.context - stashTokens - (newer.length > 0 ? tokensOf(JSON.stringify(newer)) : 0) - tokensOf(instruction);
  if (room < input.minOutput) return { skip: 'output_room' };

  return {
    request: {
      system: main.system,
      tools: stripExecute(main.tools),
      messages: [...main.messages, ...newer, { role: 'user', content: [{ type: 'text', text: instruction }] }],
      maxOutputTokens: Math.min(maxOutputTokens(input.model), room),
      fork: true,
      step: { agent: main.agent, user: { tools: main.user.tools, variant: main.user.variant } },
    },
  };
}

// ---- summary retention check (09 section 5.2, rule 1) ----

export const SUMMARY_SECTIONS = ['## Objective', '## Important Details', '## Work State', '## Next Move', '## Relevant Files'] as const;

const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'multiedit', 'write_files']);

/** Files written in `head`: the `filePath` of write/edit parts and the paths named in apply_patch patches. */
export function writtenFiles(head: readonly MessageWithParts[]): string[] {
  const files = new Set<string>();
  for (const message of head) {
    for (const part of message.parts) {
      if (part.type !== 'tool' || !WRITE_TOOLS.has(part.tool) || part.state.status !== 'completed') continue;
      const input = part.state.input;
      if (typeof input['filePath'] === 'string') files.add(input['filePath']);
      for (const rows of [input['edits'], input['files']]) {
        if (Array.isArray(rows)) for (const row of rows) if (typeof (row as { filePath?: unknown })?.filePath === 'string') files.add((row as { filePath: string }).filePath);
      }
      if (typeof input['patchText'] === 'string') {
        for (const match of input['patchText'].matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) files.add((match[1] as string).trim());
      }
    }
  }
  return [...files];
}

const slashes = (value: string): string => value.replace(/\\/g, '/');

/**
 * The five template sections are present and every written file is named in the summary, by its full path or relative to
 * one of `roots` (the instance directory / worktree). Deterministic; a failure means retry, then the cold summary.
 */
export function checkRetention(input: { head: readonly MessageWithParts[]; summary: string; roots: readonly string[] }): { ok: boolean; missingSections: string[]; missingFiles: string[] } {
  const summary = slashes(input.summary);
  const missingSections = SUMMARY_SECTIONS.filter((section) => !summary.includes(section));
  const roots = input.roots.map((root) => slashes(root).replace(/\/+$/, '')).filter((root) => root.length > 0);
  const missingFiles = writtenFiles(input.head).filter((file) => {
    const full = slashes(file);
    if (summary.includes(full)) return false;
    return !roots.some((root) => full.startsWith(`${root}/`) && summary.includes(full.slice(root.length + 1)));
  });
  return { ok: missingSections.length === 0 && missingFiles.length === 0, missingSections: [...missingSections], missingFiles };
}
