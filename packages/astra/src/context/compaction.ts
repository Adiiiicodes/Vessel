// Auto compaction (02 section 6.2), a port of the V1 path of the previous harness. Pruning (`compaction.prune`)
// is never enabled in our deployment and is deliberately not implemented.
//
// The module owns the DATA side: which messages are summarised, what the summary request looks like, which messages
// and parts are persisted and which events are published. The summary itself is produced by the session runtime's
// processor (so it gets step-start/step-finish parts, metering, retry and abort handling like any other step), which
// arrives as the injected `process` callback.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ModelMessage } from 'ai';
import type { AgentInfo } from '../agents/index.js';
import type { CompactionConfig } from '../config/types.js';
import type { EventBus } from '../events/index.js';
import { newMessageId, newPartId } from '../ids/index.js';
import { toModelMessages } from '../llm/messages.js';
import type { ModelInfo } from '../llm/types.js';
import type { HookContext, HookRegistry, StashedRequest } from '../phase2/index.js';
import { buildSummaryRequest, type SummaryRequest } from '../session/summary-request.js';
import type { AssistantMessage, CompactionPart, MessageWithParts, Part, TextPart, TokenUsage, UserMessage } from '../store/model.js';
import { checkRetention } from './fork.js';
import { isOverflow as overflowCheck, usable } from './overflow.js';
import { setText } from '../prompts/index.js';
import type { MessageSink } from './sink.js';
import { COMPACT_TOO_LARGE, COMPACT_TOO_LARGE_REPLAY, CONTINUE_TEXT, OVERFLOW_CONTINUE_PREFIX } from './text.js';

const DEFAULT_TAIL_TURNS = 2;
const MIN_PRESERVE_RECENT_TOKENS = 2_000;
const MAX_PRESERVE_RECENT_TOKENS = 8_000;

/**
 * Facts the host wants to survive a compaction (`.astra-engine/pinned.md` in the instance directory, written by the host per
 * generation: the photo URLs and the verification file paths of the build prompt). A summary is lossy by design; generation 835a43c1's
 * cut the optional URLs and the `backend.verify.json` path, and the model then spent about 245 s rediscovering them (doc 36 section 6).
 * They are appended to the summary text AFTER it is written, so the frozen system prefix and the forked summary request are untouched.
 * No file, no change: the parity rig and every host that does not write one are byte-identical.
 */
export const PINNED_FACTS_FILE = path.join('.astra-engine', 'pinned.md');
const MAX_PINNED_CHARS = 6_000;

function readPinnedFacts(directory: string): string {
  try {
    return readFileSync(path.join(directory, PINNED_FACTS_FILE), 'utf8').trim().slice(0, MAX_PINNED_CHARS);
  } catch {
    return '';
  }
}

/** `chars / 4`, rounded, as `Token.estimate` in the old harness. */
export const estimateTokens = (text: string): number => Math.max(0, Math.round(text.length / 4));

/** What the runtime's processor is asked to do for the summary step. */
export interface CompactionStepInput {
  user: UserMessage;
  /** the hidden `compaction` agent (its prompt is the system text; all tools denied) */
  agent: AgentInfo;
  model: ModelInfo;
  /** the persisted summary assistant message (`summary: true`, `mode: "compaction"`), zeroed usage */
  assistantMessage: AssistantMessage;
  /** legacy: always `[]` (the system text is `request.system`) */
  system: string[];
  /** legacy: always `{}` (the tools are `request.tools`) */
  tools: Record<string, never>;
  /** `request.messages`: history (media stripped, tool outputs cut to 2000 chars) followed by the summary prompt as one user message */
  messages: ModelMessage[];
  /** the whole summary request (session/summary-request.ts): system, tools, messages, sampling overrides */
  request: SummaryRequest;
  /** the loop's abort signal for this turn, passed through from `CompactionRequest` */
  signal?: AbortSignal | undefined;
}

export interface CompactionStepResult {
  /** `compact` = the summary request itself overflowed the context */
  result: 'compact' | 'stop' | 'continue';
  /** the summary assistant message after processing (usage, finish, error set by the processor) */
  message: AssistantMessage;
}

export interface CompactionDeps {
  sink: MessageSink;
  bus: EventBus;
  /** instance directory (event location and `path.cwd`) and worktree root (`path.root`, "/" for non-git) */
  directory: string;
  worktree: string;
  /** the sealed config's `compaction` block */
  compaction?: CompactionConfig | undefined;
  /** the `compaction` agent */
  agent(name: string): AgentInfo | undefined;
  resolveModel(providerID: string, modelID: string): ModelInfo;
  /** runs the summary step through the session processor */
  process(input: CompactionStepInput): Promise<CompactionStepResult>;
  outputTokenMax?: number | undefined;
  /** Phase 2 seams (hooks around the summary, the stash of the last main request); absent in unit tests */
  phase2?: {
    hooks: HookRegistry;
    stash(sessionID: string): StashedRequest | undefined;
    context(base: { sessionID: string; agent: string; model: UserMessage['model']; signal: AbortSignal }): HookContext;
  };
}

export interface CompactionRequest {
  /** the user message that carries the `compaction` part */
  parentID: string;
  /** the loop's `filterCompacted` view (oldest first), compaction user message last */
  messages: MessageWithParts[];
  sessionID: string;
  auto: boolean;
  overflow?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

interface Turn {
  start: number;
  end: number;
  id: string;
}

interface Tail {
  start: number;
  id: string;
}

const isCompactionUser = (msg: MessageWithParts): boolean => msg.parts.some((part) => part.type === 'compaction');

function summaryText(message: MessageWithParts): string | undefined {
  const text = message.parts
    .filter((part): part is TextPart => part.type === 'text')
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join('\n\n')
    .trim();
  return text || undefined;
}

/** Finished summary assistants whose parent is a compaction user message. */
function completedCompactions(messages: MessageWithParts[]): { userIndex: number; assistantIndex: number; summary: string | undefined }[] {
  const users = new Map<string, number>();
  messages.forEach((msg, i) => {
    if (msg.info.role === 'user' && isCompactionUser(msg)) users.set(msg.info.id, i);
  });
  return messages.flatMap((msg, assistantIndex) => {
    if (msg.info.role !== 'assistant') return [];
    if (!msg.info.summary || !msg.info.finish || msg.info.error) return [];
    const userIndex = users.get(msg.info.parentID);
    if (userIndex === undefined) return [];
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }];
  });
}

function turns(messages: MessageWithParts[]): Turn[] {
  const result: Turn[] = [];
  messages.forEach((msg, i) => {
    if (msg.info.role !== 'user' || isCompactionUser(msg)) return;
    result.push({ start: i, end: messages.length, id: msg.info.id });
  });
  for (let i = 0; i < result.length - 1; i++) (result[i] as Turn).end = (result[i + 1] as Turn).start;
  return result;
}

const estimate = async (messages: MessageWithParts[], model: ModelInfo): Promise<number> =>
  estimateTokens(JSON.stringify(await toModelMessages(messages, model)));

/** The tail of a turn that does not fit whole: the first suffix of its messages that fits the remaining budget. */
async function splitTurn(input: { messages: MessageWithParts[]; turn: Turn; model: ModelInfo; budget: number }): Promise<Tail | undefined> {
  if (input.budget <= 0) return undefined;
  if (input.turn.end - input.turn.start <= 1) return undefined;
  for (let start = input.turn.start + 1; start < input.turn.end; start++) {
    const size = await estimate(input.messages.slice(start, input.turn.end), input.model);
    if (size > input.budget) continue;
    return { start, id: (input.messages[start] as MessageWithParts).info.id };
  }
  return undefined;
}

/**
 * Which part of `messages` is summarised (`head`) and where the retained tail starts: the last `tail_turns` user turns
 * (default 2) that fit `preserveRecentBudget` = min(8000, max(2000, floor(usable * 0.25))) tokens, oldest dropped first,
 * a turn that does not fit may be cut down to its fitting suffix.
 */
export async function selectTail(input: {
  messages: MessageWithParts[];
  compaction?: CompactionConfig | undefined;
  model: ModelInfo;
  outputTokenMax?: number | undefined;
}): Promise<{ head: MessageWithParts[]; tail_start_id: string | undefined }> {
  const limit = input.compaction?.tail_turns ?? DEFAULT_TAIL_TURNS;
  if (limit <= 0) return { head: input.messages, tail_start_id: undefined };
  const budget =
    input.compaction?.preserve_recent_tokens ??
    Math.min(
      MAX_PRESERVE_RECENT_TOKENS,
      Math.max(
        MIN_PRESERVE_RECENT_TOKENS,
        Math.floor(usable({ compaction: input.compaction, model: input.model, outputTokenMax: input.outputTokenMax }) * 0.25),
      ),
    );
  const all = turns(input.messages);
  if (!all.length) return { head: input.messages, tail_start_id: undefined };
  const recent = all.slice(-limit);
  const sizes: number[] = [];
  for (const turn of recent) sizes.push(await estimate(input.messages.slice(turn.start, turn.end), input.model));

  let total = 0;
  let keep: Tail | undefined;
  for (let i = recent.length - 1; i >= 0; i--) {
    const turn = recent[i] as Turn;
    const size = sizes[i] as number;
    if (total + size <= budget) {
      total += size;
      keep = { start: turn.start, id: turn.id };
      continue;
    }
    const split = await splitTurn({ messages: input.messages, turn, model: input.model, budget: budget - total });
    if (split) keep = split;
    break;
  }

  if (!keep || keep.start === 0) return { head: input.messages, tail_start_id: undefined };
  return { head: input.messages.slice(0, keep.start), tail_start_id: keep.id };
}

const zeroTokens = (): TokenUsage => ({ output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } });
const isMediaMime = (mime: string): boolean => mime.startsWith('image/') || mime === 'application/pdf';

export interface Compaction {
  /** the check the loop runs on the last finished step (and the processor after every step-finish) */
  isOverflow(input: { tokens: TokenUsage; model: ModelInfo }): boolean;
  /** persists the pending request: a user message holding one `compaction` part. The loop picks it up next iteration. */
  create(input: { sessionID: string; agent: string; model: UserMessage['model']; auto: boolean; overflow?: boolean | undefined }): Promise<UserMessage>;
  /** runs one compaction; `stop` ends the loop, `continue` loops again */
  process(input: CompactionRequest): Promise<'continue' | 'stop'>;
}

export function createCompaction(deps: CompactionDeps): Compaction {
  const { sink } = deps;

  return {
    isOverflow: (input) =>
      overflowCheck({ compaction: deps.compaction, tokens: input.tokens, model: input.model, outputTokenMax: deps.outputTokenMax }),

    async create(input) {
      const message: UserMessage = {
        id: newMessageId(),
        role: 'user',
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: { created: Date.now() },
      };
      await sink.updateMessage(message);
      const part: CompactionPart = {
        id: newPartId(),
        messageID: message.id,
        sessionID: message.sessionID,
        type: 'compaction',
        auto: input.auto,
        ...(input.overflow === undefined ? {} : { overflow: input.overflow }),
      };
      await sink.updatePart(part);
      return message;
    },

    async process(input) {
      const parent = [...input.messages].reverse().find((m) => m.info.id === input.parentID);
      if (!parent || parent.info.role !== 'user') throw new Error(`Compaction parent must be a user message: ${input.parentID}`);
      const userMessage = parent.info;
      const compactionPart = parent.parts.find((part): part is CompactionPart => part.type === 'compaction');

      let messages = input.messages;
      let replay: MessageWithParts | undefined;
      if (input.overflow) {
        // the request that overflowed is the user message before this one: summarise what came before it, replay it after
        const idx = input.messages.findIndex((m) => m.info.id === input.parentID);
        for (let i = idx - 1; i >= 0; i--) {
          const msg = input.messages[i] as MessageWithParts;
          if (msg.info.role === 'user' && !isCompactionUser(msg)) {
            replay = msg;
            messages = input.messages.slice(0, i);
            break;
          }
        }
        const hasContent = replay && messages.some((m) => m.info.role === 'user' && !isCompactionUser(m));
        if (!hasContent) {
          replay = undefined;
          messages = input.messages;
        }
      }

      const agent = deps.agent('compaction');
      if (!agent) throw new Error('Agent not found: "compaction"');
      const model = agent.model
        ? deps.resolveModel(agent.model.providerID, agent.model.modelID)
        : deps.resolveModel(userMessage.model.providerID, userMessage.model.modelID);

      const history = compactionPart && messages.at(-1)?.info.id === input.parentID ? messages.slice(0, -1) : messages;
      const prior = completedCompactions(history);
      const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]));
      const previousSummary = prior.at(-1)?.summary;
      const selected = await selectTail({
        messages: history.filter((_, index) => !hidden.has(index)),
        compaction: deps.compaction,
        model,
        outputTokenMax: deps.outputTokenMax,
      });
      const hookCtx = (): HookContext =>
        (deps.phase2 as NonNullable<CompactionDeps['phase2']>).context({
          sessionID: input.sessionID,
          agent: userMessage.agent,
          model: userMessage.model,
          signal: input.signal ?? new AbortController().signal,
        });
      const forkFlags = deps.phase2 ? hookCtx().features.compaction : undefined;
      const summaryInput = {
        sessionID: input.sessionID,
        head: selected.head,
        tailStartId: selected.tail_start_id,
        previousSummary,
        model,
        agent,
        user: userMessage,
        overflow: input.overflow === true,
      };
      let request = await buildSummaryRequest({
        ...summaryInput,
        lastRequest: deps.phase2?.stash(input.sessionID),
        ...(forkFlags?.fork ? { fork: { minOutput: forkFlags.forkMinOutput, history } } : {}),
      });
      if (request.skipped) hookCtx().emit('astra_fork_skipped', { sessionID: input.sessionID, reason: request.skipped });
      if (deps.phase2?.hooks.has('preCompaction')) {
        const plan = { headTokens: estimateTokens(JSON.stringify(request.messages)), fork: request.fork === true };
        // a skip ends this attempt (the loop stops) before anything is persisted
        if ((await deps.phase2.hooks.preCompaction(hookCtx(), plan)).skip) return 'stop';
      }

      const assistant: AssistantMessage = {
        id: newMessageId(),
        role: 'assistant',
        parentID: input.parentID,
        sessionID: input.sessionID,
        mode: 'compaction',
        agent: 'compaction',
        ...(userMessage.model.variant === undefined ? {} : { variant: userMessage.model.variant }),
        summary: true,
        path: { cwd: deps.directory, root: deps.worktree },
        cost: 0,
        tokens: zeroTokens(),
        modelID: model.id,
        providerID: model.providerID,
        time: { created: Date.now() },
      };
      await sink.updateMessage(assistant);

      const run = (req: SummaryRequest): Promise<CompactionStepResult> =>
        deps.process({
          user: userMessage,
          agent,
          model,
          assistantMessage: assistant,
          system: [],
          tools: {},
          messages: req.messages,
          request: req,
          signal: input.signal,
        });
      let processed = await run(request);
      if (request.fork) {
        // Why the forked summary is not usable (undefined = usable). A provider error or an overflow goes straight to the
        // cold request; an empty answer (the model insisted on a tool call) or a summary that lost required facts is
        // retried once on the fork (it hits the cache, so the retry is cheap) before that.
        const text = (): string => {
          const stored = hookCtx().messages().find((m) => m.info.id === assistant.id);
          return stored ? (summaryText(stored) ?? '') : '';
        };
        // A summary that has its five sections but does not name every written file is completed from the tool log instead of being
        // redone: the list of written files is deterministic, so appending the missing paths satisfies the rule exactly, where a
        // retry or the cold request costs 13-40 s and about $0.04 (owner build g=3b9be349: a 54-step build writes far more files
        // than a 2k-token summary can name, so this fired on every long build).
        const verdict = async (): Promise<{ reason: string; missing?: string[] } | undefined> => {
          if (processed.result === 'compact') return { reason: 'overflow' };
          if (processed.message.error) return { reason: 'error' };
          const summaryBody = text();
          if (!summaryBody) return { reason: 'no_summary' };
          const check = checkRetention({ head: selected.head, summary: summaryBody, roots: [deps.directory, deps.worktree] });
          if (check.ok) return undefined;
          if (check.missingSections.length === 0) {
            const stored = hookCtx().messages().find((m) => m.info.id === assistant.id);
            const part = stored?.parts.find((p): p is TextPart => p.type === 'text' && p.text.trim().length > 0);
            if (part) {
              const list = check.missingFiles.map((file) => `- ${file}`).join('\n');
              await sink.updatePart({ ...part, text: `${part.text.trimEnd()}\n\nOther files written in the summarised part (added from the tool log):\n${list}\n` });
              return undefined;
            }
          }
          return { reason: 'retention', missing: [...check.missingSections, ...check.missingFiles] };
        };
        // the failed attempt's message is reused: blank its text, drop its error, so only one summary remains
        const reset = async (): Promise<void> => {
          for (const part of hookCtx().messages().find((m) => m.info.id === assistant.id)?.parts ?? []) {
            if (part.type === 'text' && part.text) await sink.updatePart({ ...part, text: '' });
          }
          delete assistant.error;
          delete assistant.finish;
          await sink.updateMessage(assistant);
        };
        const aborted = (): boolean => input.signal?.aborted === true;
        let failure = await verdict();
        if (failure && failure.reason !== 'error' && failure.reason !== 'overflow' && !aborted()) {
          await reset();
          processed = await run(request);
          failure = await verdict();
        }
        if (failure && !aborted()) {
          hookCtx().emit('astra_fork_fallback', { sessionID: input.sessionID, ...failure });
          await reset();
          request = await buildSummaryRequest(summaryInput);
          processed = await run(request);
        }
      }
      const summary = processed.message;

      if (processed.result === 'compact') {
        // the summary request overflowed too: give up on this run
        summary.error = { name: 'ContextOverflowError', data: { message: replay ? COMPACT_TOO_LARGE_REPLAY : COMPACT_TOO_LARGE } };
        summary.finish = 'error';
        await sink.updateMessage(summary);
        return 'stop';
      }

      // The pinned facts ride in the summary itself, on the fork and the cold path alike. Needs the stored summary text, so only where the
      // phase 2 context (which reads the store) exists, which is every real run.
      if (processed.result === 'continue' && !summary.error && deps.phase2) {
        const pin = readPinnedFacts(deps.directory);
        const stored = pin ? hookCtx().messages().find((m) => m.info.id === assistant.id) : undefined;
        const part = stored?.parts.find((p): p is TextPart => p.type === 'text' && p.text.trim().length > 0);
        if (pin && part && !part.text.includes(pin)) await sink.updatePart({ ...part, text: `${part.text.trimEnd()}\n\n${pin}\n` });
      }

      // the tail is recorded only now: until the summary exists `filterCompacted` must not hide anything
      if (compactionPart && selected.tail_start_id && compactionPart.tail_start_id !== selected.tail_start_id) {
        await sink.updatePart({ ...compactionPart, tail_start_id: selected.tail_start_id });
      }

      if (processed.result === 'continue' && input.auto) {
        if (replay) {
          const original = replay.info as UserMessage;
          const replayMessage: UserMessage = {
            id: newMessageId(),
            role: 'user',
            sessionID: input.sessionID,
            time: { created: Date.now() },
            agent: original.agent,
            model: original.model,
            ...(original.format === undefined ? {} : { format: original.format }),
            ...(original.tools === undefined ? {} : { tools: original.tools }),
            ...(original.system === undefined ? {} : { system: original.system }),
          };
          await sink.updateMessage(replayMessage);
          for (const part of replay.parts) {
            if (part.type === 'compaction') continue;
            const replayPart: Part =
              part.type === 'file' && isMediaMime(part.mime)
                ? { id: part.id, messageID: part.messageID, sessionID: part.sessionID, type: 'text', text: `[Attached ${part.mime}: ${part.filename ?? 'file'}]` }
                : part;
            await sink.updatePart({ ...replayPart, id: newPartId(), messageID: replayMessage.id, sessionID: input.sessionID });
          }
        } else {
          const continueMessage: UserMessage = {
            id: newMessageId(),
            role: 'user',
            sessionID: input.sessionID,
            time: { created: Date.now() },
            agent: userMessage.agent,
            model: userMessage.model,
          };
          await sink.updateMessage(continueMessage);
          const now = Date.now();
          await sink.updatePart({
            id: newPartId(),
            messageID: continueMessage.id,
            sessionID: input.sessionID,
            type: 'text',
            // marks auto-compaction followups apart from manual post-compaction prompts
            metadata: { compaction_continue: true },
            synthetic: true,
            text: (input.overflow ? `${setText('context/overflow-continue.txt', OVERFLOW_CONTINUE_PREFIX.trimEnd())}\n\n` : '') + setText('context/continue.txt', CONTINUE_TEXT),
            time: { start: now, end: now },
          });
        }
      }

      if (summary.error) return 'stop';
      if (processed.result === 'continue') deps.bus.publish(deps.directory, 'session.compacted', { sessionID: input.sessionID });
      if (deps.phase2?.hooks.has('postCompaction')) {
        await deps.phase2.hooks.postCompaction(hookCtx(), { summaryTokens: summary.tokens.output, cost: summary.cost });
      }
      return processed.result;
    },
  };
}
