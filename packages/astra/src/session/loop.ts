// The prompt loop (old `SessionPrompt.runLoop`): one iteration is one LLM step. It looks at the stored history,
// decides whether the turn is over, otherwise builds the request (system prompt, history, permission-filtered tools),
// runs the step through the processor and acts on its verdict. Everything is re-read from the store every iteration,
// which is what lets a late user message (a joined prompt, a wind-down `noReply`) change the course of a running loop.
import os from 'node:os';
import type { AgentInfo } from '../agents/index.js';
import { newMessageId } from '../ids/index.js';
import {
  applyReminders,
  assembleSystemPrompt,
  cleanTitle,
  filterCompacted,
  generateTitle,
  parseModel,
  resolveModel,
  titleContext,
  toModelMessages,
  withMaxStepsReminder,
  type AgentLike,
  type ModelInfo,
} from '../llm/index.js';
import { disabledTools } from '../permission/index.js';
import type { PrepareRequest } from '../phase2/index.js';
import { buildTitleRecord, nextRecordIndex, publishRecord } from '../phase2/telemetry.js';
import { formatSkills } from '../skills/index.js';
import type { AssistantMessage, MessageWithParts, SessionInfo, UserMessage } from '../store/index.js';
import { isOrphanedInterruptedTool, lastAssistantOf, latest } from './ops.js';
import { StepProcessor } from './processor.js';
import type { InstanceState, SessionRuntimeOptions } from './state.js';
import { MAX_STOP_CONTINUES, shouldExit, stopWantsContinue } from './stop.js';
import type { SummaryRequest } from './summary-request.js';
import { resolveTools } from './tools.js';

export interface LoopEnv {
  options: SessionRuntimeOptions;
  state: InstanceState;
  env: NodeJS.ProcessEnv;
}

const log = (rt: LoopEnv, level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>): void =>
  rt.options.log?.(level, message, data);

export function agentLike(agent: AgentInfo): AgentLike {
  return {
    name: agent.name,
    ...(agent.prompt ? { prompt: agent.prompt } : {}),
    options: agent.options,
    ...(agent.temperature !== undefined ? { temperature: agent.temperature } : {}),
    ...(agent.topP !== undefined ? { topP: agent.topP } : {}),
  };
}

/** Provider model for a stored reference; an unknown model is announced as `session.error` and fails the turn. */
export function getModel(rt: LoopEnv, ref: { providerID: string; modelID: string }, sessionID: string): ModelInfo {
  try {
    return resolveModel(rt.state.config, ref, rt.env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    rt.state.ops.publishError(sessionID, { name: 'UnknownError', data: { message } });
    throw error;
  }
}

/** The small model for side calls: the title agent's, else `small_model`, else the session's own. */
function smallModel(rt: LoopEnv, fallback: { providerID: string; modelID: string }): ModelInfo {
  const titleAgent = rt.state.agents.get('title');
  try {
    if (titleAgent?.model) return resolveModel(rt.state.config, titleAgent.model, rt.env);
    const small = rt.state.config.small_model;
    if (small) return resolveModel(rt.state.config, parseModel(small), rt.env);
  } catch {
    // an unusable small model falls back to the session model, like the old provider lookup
  }
  return resolveModel(rt.state.config, fallback, rt.env);
}

/** First real user message of a root session: name the conversation. A forked side call, never metered. */
async function ensureTitle(
  rt: LoopEnv,
  session: SessionInfo,
  history: MessageWithParts[],
  fallback: { providerID: string; modelID: string },
): Promise<void> {
  const titleCtx = titleContext({ parentID: session.parentID, title: session.title, history });
  if (!titleCtx) return;
  // The old title fiber ran after the loop step had applied its reminders to the shared history (see applyReminders).
  await new Promise<void>((resolve) => setImmediate(resolve));
  const titleAgent = rt.state.agents.get('title');
  if (!titleAgent) return;
  const model = smallModel(rt, fallback);
  const { phase2 } = rt.state;
  const metered = phase2.features.telemetry.enabled;
  const requestedAt = Date.now();
  const title = await generateTitle({
    model,
    sessionID: session.id,
    ctx: titleCtx,
    signal: rt.state.titleAbort.signal,
    ...(titleAgent.prompt ? { agentPrompt: titleAgent.prompt } : {}),
    ...(rt.options.fetch ? { fetch: rt.options.fetch } : {}),
    ...(rt.options.version ? { version: rt.options.version } : {}),
    ...(metered
      ? {
          onResult: (result) => {
            const ctx = phase2.context(rt.state.ops, { sessionID: session.id, agent: 'title', model: { providerID: model.providerID, modelID: model.id }, signal: rt.state.titleAbort.signal });
            publishRecord(ctx, phase2.features, phase2.log, buildTitleRecord({
              index: nextRecordIndex(phase2.telemetryCounters, `${session.id}:title`),
              sessionID: session.id,
              messageID: titleCtx.firstUser.id,
              model: `${model.providerID}/${model.id}`,
              result,
              requestedAt,
              respondedAt: Date.now(),
            }));
          },
        }
      : {}),
  });
  const cleaned = title === undefined ? undefined : cleanTitle(title);
  if (cleaned) rt.state.ops.patchSession(session.id, { title: cleaned });
}

async function skillsList(rt: LoopEnv, agent: AgentInfo): Promise<string | undefined> {
  if (disabledTools(['skill'], agent.permission).has('skill')) return undefined;
  return formatSkills(rt.state.skills.available(agent.permission), { verbose: true });
}

async function systemPrompt(rt: LoopEnv, agent: AgentInfo, model: ModelInfo, userSystem: string | undefined): Promise<string> {
  const { state, options } = rt;
  return assembleSystemPrompt({
    model,
    agentPrompt: agent.prompt,
    environment: {
      model,
      directory: state.instance.directory,
      worktree: state.worktree,
      isGit: false,
      ...(options.now ? { now: options.now() } : {}),
    },
    instructions: {
      config: state.config,
      globalConfigDir: options.ctx.env.globalConfigDir,
      home: options.home ?? os.homedir(),
      ...(options.instructionFs ? { fs: options.instructionFs } : {}),
    },
    skillsList: await skillsList(rt, agent),
    userSystem,
  });
}

/** The compaction summary step (called by the compaction module): a tool-less step on the summary message. */
export async function runSummaryStep(
  rt: LoopEnv,
  step: { user: UserMessage; agent: AgentInfo; model: ModelInfo; assistantMessage: AssistantMessage; messages: Parameters<typeof withMaxStepsReminder>[0]; request: SummaryRequest; signal?: AbortSignal | undefined },
): Promise<{ result: 'compact' | 'stop' | 'continue'; message: AssistantMessage }> {
  const { state, options } = rt;
  const signal = step.signal ?? new AbortController().signal;
  const processor = new StepProcessor({
    ops: state.ops,
    instance: state.instance,
    config: state.config,
    compactor: state.compaction,
    message: step.assistantMessage,
    model: step.model,
    signal,
    phase2: {
      phase2: state.phase2,
      ctx: state.phase2.context(state.ops, { sessionID: step.assistantMessage.sessionID, agent: step.agent.name, model: step.user.model, signal }),
      kind: 'summary',
    },
    fetch: options.fetch,
    sleep: options.sleep,
    askDoomLoop: () => Promise.reject(new Error('no tools in a summary step')),
    ...(step.request.fork ? { discardToolCalls: true } : {}),
    // the old processor summarises after every step, the compaction step included
    onStepFinish: (parentID) => void state.summarize({ sessionID: step.assistantMessage.sessionID, messageID: parentID }),
  });
  const result = await processor.process({
    model: step.model,
    sessionID: step.assistantMessage.sessionID,
    // a forked request keeps the main step's agent options, tool hide-list and variant (the same provider options, E2)
    agent: step.request.step?.agent ?? agentLike(step.agent),
    user: step.request.step ? { id: step.user.id, ...step.request.step.user } : { id: step.user.id, variant: step.user.model.variant },
    system: step.request.system,
    messages: step.request.messages,
    tools: step.request.tools,
    ...(step.request.toolChoice ? { toolChoice: step.request.toolChoice } : {}),
    ...(step.request.maxOutputTokens === undefined ? {} : { maxOutputTokens: step.request.maxOutputTokens }),
    ...(options.version ? { version: options.version } : {}),
  });
  return { result, message: processor.message };
}

export async function runLoop(rt: LoopEnv, sessionID: string, signal: AbortSignal): Promise<MessageWithParts> {
  const { state } = rt;
  const { ops, instance, phase2 } = state;
  const { store } = ops;
  let step = 0;
  let stopContinues = 0;
  /** user message of the step that just finished: its change summary is published on the next iteration */
  const summary: { pending: string | undefined } = { pending: undefined };

  for (;;) {
    if (signal.aborted) break; // an interrupted run publishes nothing more (no busy before the idle)
    instance.setStatus(sessionID, { type: 'busy' });
    log(rt, 'info', 'loop', { sessionID, step });

    let msgs = filterCompacted(store.listMessages(sessionID));
    const { user: lastUser, assistant: lastAssistant, finished: lastFinished, tasks } = latest(msgs);
    if (!lastUser) throw new Error('No user message found in stream. This should never happen.');

    const lastAssistantMsg = lastAssistant ? msgs.find((m) => m.info.id === lastAssistant.id) : undefined;
    // Some providers answer "stop" next to tool calls, and a length-truncated call becomes a completed `invalid`
    // tool part: both must go back to the model, so any live tool part keeps the loop running.
    const hasToolCalls = lastAssistantMsg?.parts.some((part) => part.type === 'tool' && !isOrphanedInterruptedTool(part)) ?? false;
    if (lastAssistant && shouldExit({ lastUser, lastAssistant, hasToolCalls })) {
      if (
        phase2.hooks.has('stop') &&
        stopContinues < MAX_STOP_CONTINUES &&
        (await stopWantsContinue({
          phase2,
          ops,
          ctx: phase2.context(ops, { sessionID, agent: lastUser.agent, model: lastUser.model, signal, step }),
          lastAssistant,
          lastAssistantMsg,
        }))
      ) {
        stopContinues++;
        continue;
      }
      log(rt, 'info', 'exiting loop', { sessionID });
      break;
    }

    step++;
    phase2.steps.set(sessionID, step);
    const session = store.requireSession(sessionID);
    // forked before the model is resolved, like the old loop (an unknown model still gets its title request)
    if (step === 1) {
      void ensureTitle(rt, session, msgs, lastUser.model).catch((error: unknown) =>
        log(rt, 'warn', 'failed to generate title', { error: String(error) }),
      );
    }
    const model = getModel(rt, lastUser.model, sessionID);

    const task = tasks.pop();
    if (task?.type === 'subtask') throw new Error('subtask prompt parts are not supported');
    if (task?.type === 'compaction') {
      const result = await state.compaction.process({
        messages: msgs,
        parentID: lastUser.id,
        sessionID,
        auto: task.auto,
        overflow: task.overflow,
        signal,
      });
      if (result === 'stop') break;
      continue;
    }

    if (lastFinished && lastFinished.summary !== true && state.compaction.isOverflow({ tokens: lastFinished.tokens, model })) {
      await state.compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true });
      continue;
    }

    const agent = state.agents.get(lastUser.agent);
    if (!agent) {
      const available = state.agents.list().filter((a) => !a.hidden).map((a) => a.name);
      const hint = available.length ? ` Available agents: ${available.join(', ')}` : '';
      const message = `Agent not found: "${lastUser.agent}".${hint}`;
      ops.publishError(sessionID, { name: 'UnknownError', data: { message } });
      throw new Error(message);
    }
    const isLastStep = step >= (agent.steps ?? Infinity);
    msgs = applyReminders(msgs, { agent: agent.name });

    const message: AssistantMessage = {
      id: newMessageId(),
      parentID: lastUser.id,
      role: 'assistant',
      mode: agent.name,
      agent: agent.name,
      ...(lastUser.model.variant !== undefined ? { variant: lastUser.model.variant } : {}),
      path: { cwd: instance.directory, root: state.worktree },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: model.id,
      providerID: model.providerID,
      time: { created: Date.now() },
      sessionID,
    };
    ops.updateMessage(message);

    // a run aborted before the processor took over still has to leave a finished message behind
    const finalizeInterrupted = (): void => {
      if (message.time.completed) return;
      message.error ??= { name: 'MessageAbortedError', data: { message: 'Aborted' } };
      message.time.completed = Date.now();
      ops.updateMessage(message);
    };

    const hookCtx = phase2.context(ops, { sessionID, agent: agent.name, model: lastUser.model, signal, step });
    const processor = new StepProcessor({
      ops,
      instance,
      config: state.config,
      compactor: state.compaction,
      message,
      model,
      signal,
      fetch: rt.options.fetch,
      sleep: rt.options.sleep,
      askDoomLoop: (input) =>
        state.permissions.ask({
          permission: 'doom_loop',
          patterns: [input.tool],
          sessionID,
          metadata: { tool: input.tool, input: input.input },
          always: [input.tool],
          ruleset: agent.permission,
          signal,
        }),
      onStepFinish: (parentID) => {
        summary.pending = parentID;
      },
      phase2: { phase2, ctx: hookCtx, kind: session.parentID ? (session.metadata?.['role'] === 'worker' ? 'fork-worker' : 'child') : 'step' },
      ...(phase2.features.invalid.echoCapChars > 0 ? { invalidEchoCapChars: phase2.features.invalid.echoCapChars } : {}),
      ...(phase2.features.sse.toolInputDeltas ? { liveFileWriting: true } : {}),
      ...(phase2.stashing
        ? {
            onPrepared: (prepared) => {
              const stashed = phase2.stash.get(sessionID);
              if (stashed) stashed.prepared = prepared;
            },
          }
        : {}),
    });

    let outcome: 'break' | 'continue';
    try {
      const bypassAgentCheck = findLastUser(msgs)?.parts.some((p) => p.type === 'agent') ?? false;
      const tools = resolveTools({
        registry: state.registry,
        permissions: state.permissions,
        ops,
        instance,
        session,
        agent,
        model,
        processor,
        messages: msgs,
        bypassAgentCheck,
        signal,
        directory: instance.directory,
        worktree: state.worktree,
        subagent: state.subagent,
        subagentDepth: state.config.subagent_depth,
        phase2: { phase2, ctx: hookCtx },
      });

      // the change summary of the previous step (or of this turn's first user message) lands before the request
      if (step === 1 || summary.pending !== undefined) {
        const owner = summary.pending ?? lastUser.id;
        summary.pending = undefined;
        await state.summarize({ sessionID, messageID: owner });
      }

      const system = await systemPrompt(rt, agent, model, lastUser.system);
      const modelMessages = await toModelMessages(msgs, model);
      let request: PrepareRequest = { system, messages: isLastStep ? withMaxStepsReminder(modelMessages) : modelMessages, tools };
      if (phase2.hooks.has('requestPrepare')) request = { ...request, ...(await phase2.hooks.requestPrepare(hookCtx, request)) };
      const stepInput: Parameters<StepProcessor['process']>[0] = {
        model,
        sessionID,
        ...(session.parentID ? { parentSessionID: session.parentID } : {}),
        agent: agentLike(agent),
        user: { id: lastUser.id, tools: lastUser.tools, variant: lastUser.model.variant },
        system: request.system,
        messages: request.messages,
        tools: request.tools,
        ...(rt.options.version ? { version: rt.options.version } : {}),
        // P3-D1: a roster child step is capped (the parent and every agent without a roster budget keep the model's limit)
        ...(session.parentID && phase2.roster?.maxOutputTokens(agent.name) ? { maxOutputTokens: phase2.roster.maxOutputTokens(agent.name) as number } : {}),
      };
      if (phase2.stashing) phase2.stash.set(sessionID, { input: stepInput, at: Date.now() });
      const result = await processor.process(stepInput);

      if (processor.contentFilter) {
        // surfaced as an error: the turn may have produced no visible output at all
        ops.updateMessage(message);
        if (message.error) ops.publishError(sessionID, message.error);
        outcome = 'break';
      } else if (result === 'stop') {
        outcome = 'break';
      } else {
        if (result === 'compact') {
          await state.compaction.create({ sessionID, agent: lastUser.agent, model: lastUser.model, auto: true, overflow: !message.finish });
        }
        outcome = 'continue';
      }
    } finally {
      if (signal.aborted) finalizeInterrupted();
    }
    if (outcome === 'break') break;
  }

  if (summary.pending !== undefined) state.trailingSummary.set(sessionID, summary.pending);
  return lastAssistantOf(store.listMessages(sessionID)) as MessageWithParts;
}

function findLastUser(msgs: MessageWithParts[]): MessageWithParts | undefined {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.info.role === 'user') return msgs[i];
  return undefined;
}
