// The SessionRuntime the HTTP layer delegates to: prompt (blocking), abort, permission and question replies, dispose.
// It owns the per-directory services (config, agents, skills, tools, permissions, runners) and builds them lazily on
// the first prompt of a directory instance; they die with the instance.
import { stat } from 'node:fs/promises';
import os from 'node:os';
import { AgentTable } from '../agents/index.js';
import { ENV_NAMES, fakeNow } from '../config/env.js';
import { createCompaction, createSessionSummary } from '../context/index.js';
import { forkCreate, forkJoin, forkRun, putWorkplan, type OrchestrationEnv } from '../fork/service.js';
import { startGitWatcher } from '../events/git-watcher.js';
import { newMessageId, newPartId } from '../ids/index.js';
import { instructionPaths, parseModel, resolveModel, type ModelInfo } from '../llm/index.js';
import { PermissionService } from '../permission/index.js';
import { promptSet, setPromptSet } from '../prompts/index.js';
import { createPhase2 } from '../phase2/index.js';
import type { Instance, OrchestrationRuntime, PermissionReply, PromptInput, SessionRuntime } from '../server/index.js';
import type { PendingPermission, PendingQuestion } from '../server/instance.js';
import { SkillCatalog } from '../skills/index.js';
import { createSubagentRunner } from '../subagent/index.js';
import type { MessageInfo, MessageWithParts, Part, SessionInfo, UserMessage } from '../store/index.js';
import { createInstructionResolver, defaultToolPaths, OutputTruncator, ToolRegistry } from '../tools/index.js';
import { runLoop, runSummaryStep, type LoopEnv } from './loop.js';
import { lastAssistantOf, SessionOps } from './ops.js';
import { Runner } from './runner.js';
import type { InstanceState, SessionRuntimeOptions } from './state.js';
import { snapshotsFor } from '../snapshot/index.js';
import { getLog } from '../log/logger.js';

/** JSON-clean copy without `undefined` keys (zod leaves absent optionals absent, but spreads can add them). */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

class AstraSessionRuntime implements SessionRuntime {
  private readonly states = new WeakMap<Instance, InstanceState>();
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: SessionRuntimeOptions) {
    this.env = options.env ?? process.env;
    const fake = fakeNow(this.env); // ASTRA_FAKE_NOW, test only
    if (fake && !options.now) options.now = fake;
  }

  // ---- per-directory services ----

  private loopEnv(state: InstanceState): LoopEnv {
    return { options: this.options, state, env: this.env };
  }

  private stateFor(instance: Instance): InstanceState {
    const existing = this.states.get(instance);
    if (existing) return existing;
    const state = this.buildState(instance);
    this.states.set(instance, state);
    return state;
  }

  private buildState(instance: Instance): InstanceState {
    const { ctx } = this.options;
    const directory = instance.directory;
    const config = ctx.config.get(directory);
    const worktree = this.options.worktree?.(directory) ?? '/';
    const paths = this.options.toolPaths ?? defaultToolPaths(this.env);
    const home = this.options.home ?? os.homedir();
    const ops = new SessionOps(ctx.store(), ctx.bus, directory);

    const phase2 = createPhase2({
      experimental: config['experimental'],
      envValue: this.env[ENV_NAMES.features],
      log: (level, message, data) => this.options.log?.(level, message, data),
      ...(this.options.phase2Hooks ? { extra: this.options.phase2Hooks } : {}),
    });
    // the prompt set must be chosen before the agent table below captures its prompts
    setPromptSet(phase2.features.prompts.set);
    if (promptSet() !== 'legacy') this.options.log?.('info', 'prompt set', { set: promptSet() });

    const skills = SkillCatalog.discover({
      directory,
      worktree,
      ...(config.skills?.paths ? { paths: config.skills.paths } : {}),
      configDirs: [ctx.env.globalConfigDir],
      home,
    });
    const agents = new AgentTable({
      config,
      paths: { dataDir: paths.dataDir, tmpDir: paths.tmpDir, toolOutputDir: paths.toolOutputDir, worktree },
      skillDirs: skills.dirs(),
    });
    const systemPaths = async (): Promise<Set<string>> =>
      new Set(
        await instructionPaths({
          config,
          globalConfigDir: ctx.env.globalConfigDir,
          home,
          ...(this.options.instructionFs ? { fs: this.options.instructionFs } : {}),
        }),
      );

    const limits = config.tool_output
      ? {
          ...(config.tool_output.max_lines !== undefined ? { maxLines: config.tool_output.max_lines } : {}),
          ...(config.tool_output.max_bytes !== undefined ? { maxBytes: config.tool_output.max_bytes } : {}),
        }
      : undefined;
    const truncator = new OutputTruncator(paths.toolOutputDir, limits);
    void truncator.cleanup();

    const registry = new ToolRegistry({
      truncator,
      paths,
      rg: this.options.rg ?? 'rg',
      shell: this.options.shell,
      bashDefaultTimeoutMs: phase2.features.bash.defaultTimeoutMs,
      bashMaxTimeoutMs: phase2.features.bash.maxTimeoutMs,
      invalidEchoCapChars: phase2.features.invalid.echoCapChars,
      failFast: phase2.features.tools.failFast,
      trackCd: phase2.features.tools.cdTrack,
      skills,
      instructions: createInstructionResolver({ directory, systemPaths }),
      env: this.env,
      agents: { get: (name) => agents.get(name), list: () => agents.list() },
      enableWebSearch: ctx.env.enableExa,
      extraTools: phase2.providedTools({ env: this.env, ops }),
    });

    const permissions = new PermissionService({
      onAsked: (request) => {
        instance.pendingPermissions.set(request.id, { ...request });
        ctx.bus.publish(directory, 'permission.asked', {
          id: request.id,
          sessionID: request.sessionID,
          permission: request.permission,
          patterns: request.patterns,
          metadata: request.metadata,
          always: request.always,
          ...(request.tool ? { tool: request.tool } : {}),
        });
      },
      onReplied: (event) => {
        instance.pendingPermissions.delete(event.requestID);
        ctx.bus.publish(directory, 'permission.replied', event);
      },
      onCancelled: (request) => void instance.pendingPermissions.delete(request.id),
    });

    const sink = { updateMessage: (info: MessageInfo): void => void ops.updateMessage(info), updatePart: (part: Part): void => void ops.updatePart(part) };
    const summary = createSessionSummary({
      sink,
      bus: ctx.bus,
      directory,
      messages: (sessionID) => ops.store.listMessages(sessionID),
      setSessionSummary: (sessionID) => ops.setSessionSummary(sessionID),
    });

    // The compaction and subagent modules call back into the loop; `rt` is bound right below.
    const rt = {} as LoopEnv;
    const compaction = createCompaction({
      sink,
      bus: ctx.bus,
      directory,
      worktree,
      compaction: config.compaction,
      agent: (name) => agents.get(name),
      resolveModel: (providerID, modelID): ModelInfo => resolveModel(config, { providerID, modelID }, this.env),
      process: (step) => runSummaryStep(rt, step),
      phase2: { hooks: phase2.hooks, stash: (sessionID) => phase2.stash.get(sessionID), context: (base) => phase2.context(ops, base) },
    });
    if (phase2.routing) {
      // route only to a model the sealed config declares: an undeclared one would fail mid-run as "model not found"
      phase2.routing.available = (ref) => {
        try {
          resolveModel(config, ref, this.env);
          return true;
        } catch {
          return false;
        }
      };
    }
    const subagent = createSubagentRunner({
      store: ops.store,
      bus: ctx.bus,
      agents: { get: (name) => agents.get(name) },
      config: { subagent_depth: config.subagent_depth },
      fs: {
        worktree,
        stat: async (filepath) => {
          try {
            return { isDirectory: (await stat(filepath)).isDirectory() };
          } catch {
            return undefined;
          }
        },
      },
      newMessageId,
      ...(phase2.routing ? { routing: phase2.routing } : {}),
      ...(phase2.roster ? { roster: phase2.roster } : {}),
      runPrompt: async (childID, input, signal) => {
        const child = ops.store.requireSession(childID);
        const onAbort = (): void => void this.abort(instance, childID);
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        try {
          return await this.prompt(instance, child, {
            messageID: input.messageID,
            model: input.model,
            agent: input.agent,
            parts: input.parts,
            ...(input.variant === undefined ? {} : { variant: input.variant }),
          });
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },
    });

    // The old harness starts its file watcher with the directory's services, on the first prompt (events/git-watcher.ts).
    const ignored = (config as { watcher?: { ignore?: unknown } }).watcher?.ignore;
    const stopWatcher = startGitWatcher(directory, (file, event) => void ctx.bus.publish(directory, 'file.watcher.updated', { file, event }), {
      disabled: ['1', 'true'].includes(String(this.env[ENV_NAMES.disableFileWatcher] ?? '').toLowerCase()),
      ...(Array.isArray(ignored) ? { ignoreConfig: ignored.filter((x): x is string => typeof x === 'string') } : {}),
    });
    if (stopWatcher) instance.onDispose(stopWatcher);

    const state: InstanceState = {
      instance,
      ops,
      config,
      worktree,
      skills,
      agents,
      registry,
      permissions,
      compaction,
      phase2,
      summarize: (input) => summary.summarize(input),
      subagent,
      runners: new Map(),
      trailingSummary: new Map(),
      titleAbort: new AbortController(),
      systemPaths,
    };
    Object.assign(rt, this.loopEnv(state));
    return state;
  }

  // ---- prompt ----

  private currentModel(state: InstanceState, session: SessionInfo): { providerID: string; modelID: string } {
    if (session.model) return { providerID: session.model.providerID, modelID: session.model.id };
    const user = [...state.ops.store.listMessages(session.id)].reverse().find((m) => m.info.role === 'user');
    if (user?.info.role === 'user') return { providerID: user.info.model.providerID, modelID: user.info.model.modelID };
    if (state.config.model) return parseModel(state.config.model);
    throw new Error('No model configured: pass `model` in the prompt or set `model` in the config');
  }

  /** The user message of a prompt, created under the append lock; a repeated `messageID` returns the saved one. */
  private saveUserMessage(state: InstanceState, session: SessionInfo, input: PromptInput): MessageWithParts {
    const { ops } = state;
    const existing = input.messageID ? ops.store.getMessage(session.id, input.messageID) : undefined;
    if (existing) return existing;

    const agent = input.agent ? state.agents.get(input.agent) : state.agents.defaultInfo();
    if (!agent) {
      const available = state.agents.list().filter((a) => !a.hidden).map((a) => a.name);
      const hint = available.length ? ` Available agents: ${available.join(', ')}` : '';
      const message = `Agent not found: "${input.agent}".${hint}`;
      ops.publishError(session.id, { name: 'UnknownError', data: { message } });
      throw new Error(message);
    }

    const model = input.model ?? agent.model ?? this.currentModel(state, session);
    let variant = input.variant;
    if (variant === undefined && agent.variant && agent.model && agent.model.providerID === model.providerID && agent.model.modelID === model.modelID) {
      try {
        if (resolveModel(state.config, model, this.env).variants[agent.variant]) variant = agent.variant;
      } catch {
        // an unknown model is reported when the loop resolves it
      }
    }

    const info: UserMessage = defined({
      id: input.messageID ?? newMessageId(),
      role: 'user' as const,
      sessionID: session.id,
      time: { created: Date.now() },
      tools: input.tools,
      agent: agent.name,
      model: defined({ providerID: model.providerID, modelID: model.modelID, variant }),
      system: input.system,
      format: input.format,
    }) as UserMessage;

    const current = ops.store.requireSession(session.id);
    if (
      current.agent !== info.agent ||
      current.model?.providerID !== info.model.providerID ||
      current.model?.id !== info.model.modelID ||
      (current.model?.variant === 'default' ? undefined : current.model?.variant) !== info.model.variant
    ) {
      ops.patchSession(session.id, {
        agent: info.agent,
        model: { id: info.model.modelID, providerID: info.model.providerID, variant: info.model.variant ?? 'default' },
      });
    }

    const parts: Part[] = input.parts.flatMap((part): Part[] => {
      const base = { messageID: info.id, sessionID: session.id };
      const id = part.id ?? newPartId();
      if (part.type === 'agent') {
        const hint = state.agents.get(agent.name) && agentDeniesTask(agent, part.name) ? ' . Invoked by user; guaranteed to exist.' : '';
        return [
          defined({ ...part, id, ...base }) as Part,
          {
            id: newPartId(),
            ...base,
            type: 'text',
            synthetic: true,
            text: ` Use the above message and context to generate a prompt and call the task tool with subagent: ${part.name}${hint}`,
          },
        ];
      }
      return [defined({ ...part, id, ...base }) as Part];
    });

    ops.updateMessage(info);
    for (const part of parts) ops.updatePart(part);
    return { info, parts };
  }

  private runnerFor(state: InstanceState, sessionID: string): Runner<MessageWithParts> {
    const existing = state.runners.get(sessionID);
    if (existing) return existing;
    const runner: Runner<MessageWithParts> = new Runner<MessageWithParts>({
      onIdle: () => {
        if (state.runners.get(sessionID) === runner) state.runners.delete(sessionID);
        state.instance.setStatus(sessionID, { type: 'idle' });
        const owed = state.trailingSummary.get(sessionID);
        if (owed !== undefined) {
          state.trailingSummary.delete(sessionID);
          void state.summarize({ sessionID, messageID: owed });
        }
      },
      onInterrupt: () => Promise.resolve(lastAssistantOf(state.ops.store.listMessages(sessionID)) as MessageWithParts),
    });
    state.runners.set(sessionID, runner);
    return runner;
  }

  /** Join the active run of the session or start one. */
  private loop(state: InstanceState, sessionID: string): Promise<MessageWithParts> {
    return this.runnerFor(state, sessionID).ensureRunning((signal) => runLoop(this.loopEnv(state), sessionID, signal));
  }

  async prompt(instance: Instance, session: SessionInfo, input: PromptInput): Promise<MessageWithParts> {
    const state = this.stateFor(instance);
    const { ops } = state;
    // creation of the user message is serialised process-wide; a repeated host messageID is idempotent
    const message = await ops.store.appendLock.run(() => this.saveUserMessage(state, session, input));
    ops.patchSession(session.id, {}); // touch

    const rules = Object.entries(input.tools ?? {}).map(([permission, enabled]) => ({
      permission,
      action: enabled ? ('allow' as const) : ('deny' as const),
      pattern: '*',
    }));
    if (rules.length > 0) ops.patchSession(session.id, { permission: rules });

    if (input.noReply === true) return message;
    await this.beginTurnSnapshot(instance, session, message.info.id);
    let answer = await this.loop(state, session.id);
    // A message that arrived while the active run emitted its final step was not necessarily consumed by it:
    // the run is idle by now, so the next loop drains it.
    while (answer.info.role === 'assistant' && !answer.info.error && answer.info.parentID < message.info.id) {
      answer = await this.loop(state, session.id);
    }
    return answer;
  }

  /**
   * vessel: remember the work tree this turn found, so the turn can be undone (src/snapshot). Root sessions only: a
   * subagent's writes belong to its parent's turn. Never fatal: a workspace where git cannot run still gets its turn,
   * it just cannot be undone.
   */
  private async beginTurnSnapshot(instance: Instance, session: SessionInfo, messageID: string): Promise<void> {
    if (session.parentID) return;
    const { ctx } = this.options;
    try {
      const { dropFrom } = await snapshotsFor(instance, ctx.env.dbPath).beginTurn(session.id, messageID);
      if (dropFrom === undefined) return;
      // The session was reverted and the user moved on: the undone turns are no longer part of the conversation.
      const store = ctx.store();
      for (const m of store.listMessages(session.id)) {
        if (m.info.id >= dropFrom && m.info.id !== messageID && store.deleteMessage(session.id, m.info.id)) {
          ctx.bus.publish(instance.directory, 'message.removed', { sessionID: session.id, messageID: m.info.id });
        }
      }
    } catch (error) {
      getLog().warn('snapshot.failed', `turn snapshot failed, this turn cannot be undone: ${error instanceof Error ? error.message : String(error)}`, { sessionID: session.id });
    }
  }

  // ---- parallel orchestration (docs/astra-rebuild/24): the flags are the instance's own, read from its Phase 2 bundle ----

  private orchestrationEnv(instance: Instance): OrchestrationEnv {
    const state = this.stateFor(instance);
    return {
      ops: state.ops,
      features: state.phase2.features,
      worktree: state.worktree,
      tmpDir: this.options.toolPaths?.tmpDir ?? defaultToolPaths(this.env).tmpDir,
      idle: (sessionID) => instance.getStatus(sessionID).type === 'idle',
      // the assignment message is already stored; a repeated messageID makes `prompt` run the loop on it instead of saving a new one
      prompt: (child, messageID) => this.prompt(instance, child, { messageID, parts: [] }),
      abort: (sessionID) => this.abort(instance, sessionID),
    };
  }

  readonly orchestration: OrchestrationRuntime = {
    putWorkplan: (instance, session, body) => putWorkplan(this.orchestrationEnv(instance), session, body),
    fork: (instance, session, body) => forkCreate(this.orchestrationEnv(instance), session, body),
    forkRun: (instance, session, body) => forkRun(this.orchestrationEnv(instance), session, body),
    forkJoin: (instance, session, forkId) => forkJoin(this.orchestrationEnv(instance), session, forkId),
  };

  // ---- lifecycle ----

  async abort(instance: Instance, sessionID: string): Promise<void> {
    const runner = this.states.get(instance)?.runners.get(sessionID);
    if (runner && (await runner.cancel())) return;
    instance.setStatus(sessionID, { type: 'idle' });
  }

  replyPermission(instance: Instance, request: PendingPermission, reply: PermissionReply): Promise<void> {
    const state = this.states.get(instance);
    if (!state) return Promise.reject(new Error(`No live state for ${instance.directory}`));
    state.permissions.reply({ requestID: request.id, reply: reply.reply, message: reply.message });
    return Promise.resolve();
  }

  rejectQuestion(instance: Instance, request: PendingQuestion): Promise<void> {
    instance.pendingQuestions.delete(request.id);
    this.options.ctx.bus.publish(instance.directory, 'question.rejected', { sessionID: request.sessionID, requestID: request.id });
    if (typeof request['reject'] === 'function') (request['reject'] as () => void)();
    return Promise.resolve();
  }

  replyQuestion(instance: Instance, request: PendingQuestion, answers: string[][]): Promise<void> {
    instance.pendingQuestions.delete(request.id);
    this.options.ctx.bus.publish(instance.directory, 'question.replied', { sessionID: request.sessionID, requestID: request.id, answers });
    if (typeof request['answer'] === 'function') (request['answer'] as (a: string[][]) => void)(answers);
    return Promise.resolve();
  }

  async disposeInstance(instance: Instance): Promise<void> {
    const state = this.states.get(instance);
    if (!state) return;
    this.states.delete(instance);
    state.titleAbort.abort();
    await Promise.all([...state.runners.values()].map((runner) => runner.cancel()));
    state.runners.clear();
    state.permissions.dispose();
    state.registry.reset();
  }
}

/** Whether `agent`'s rules deny the task tool for `name` (the user invoked it, so the hint says it must exist). */
function agentDeniesTask(agent: { permission: { permission: string; pattern: string; action: string }[] }, name: string): boolean {
  for (let i = agent.permission.length - 1; i >= 0; i--) {
    const rule = agent.permission[i];
    if (rule && (rule.permission === 'task' || rule.permission === '*') && (rule.pattern === '*' || rule.pattern === name)) {
      return rule.action === 'deny';
    }
  }
  return false;
}

export function createSessionRuntime(options: SessionRuntimeOptions): SessionRuntime {
  return new AstraSessionRuntime(options);
}
