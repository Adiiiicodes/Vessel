// Child sessions for the task tool (02 section 5). `tools/task.ts` is only the model-facing shell; this is what
// `ToolContext.runSubagent` delegates to: depth limit, child session creation or resume, permission derivation, the
// child prompt, abort propagation and the failure texts.
//
// The child's agent loop is the session runtime's job and arrives as `runPrompt`. The runtime's loop publishes the
// child's `message.part.updated` (step-finish) / `session.status` events under the CHILD session id; the host meters
// them from there (01 section 4.10, adoption by `session.created.info.parentID`). This module contributes the
// `session.created` event with `parentID` that makes the adoption possible.
import { AgentTable, type AgentInfo } from '../agents/index.js';
import type { EventBus, EventType } from '../events/index.js';
import { newEventId } from '../ids/index.js';
import { checkSubagentResult, type Routing } from '../routing/index.js';
import { partialMarker, type Roster } from './roster.js';
import type { SubagentRequest, SubagentResult } from '../tools/types.js';
import type { MessageWithParts, SessionInfo, Store } from '../store/index.js';
import { resolvePromptParts, type PromptParts, type PromptPartsDeps } from './prompt-parts.js';

/** What the runtime needs to run one child turn (the old `PromptInput` the task tool built). */
export interface SubagentPromptInput {
  /** fresh `msg_` id of the child's user message */
  messageID: string;
  sessionID: string;
  model: { providerID: string; modelID: string };
  /** the calling message's variant; absent when the subagent pins its own model */
  variant?: string;
  agent: string;
  parts: PromptParts;
}

/** The calling tool invocation: the parent session, its assistant message (model source) and the call's abort signal. */
export interface SubagentCaller {
  sessionID: string;
  messageID: string;
  abort: AbortSignal;
}

export interface SubagentDeps {
  store: Pick<Store, 'getSession' | 'createSession' | 'getMessage' | 'listMessages'>;
  bus: EventBus;
  agents: { get(name: string): AgentInfo | undefined };
  /** the sealed config's `subagent_depth` (unset: 1, a subagent cannot spawn subagents) */
  config: { subagent_depth?: number | undefined };
  /** `stat` of the file system, for `@path` mentions in the prompt; the worktree root ("/" for non-git) */
  fs: Pick<PromptPartsDeps, 'stat' | 'worktree'>;
  /**
   * Runs one prompt on the child session through the normal loop and resolves with the LAST assistant message
   * (a provider error recorded on the message resolves, it does not throw). `signal` aborts the child's run; an
   * aborted child may resolve with its interrupted message or reject with an AbortError.
   */
  runPrompt(sessionID: string, input: SubagentPromptInput, signal: AbortSignal): Promise<MessageWithParts>;
  newMessageId(): string;
  /** B2-R: model routing, present only with `routing.enabled`; absent means this module behaves exactly as without it */
  routing?: Routing;
  /** P3-D1: present only with `agents.roster`; absent means this module behaves exactly as without it */
  roster?: Roster;
}

export type SubagentRunner = (caller: SubagentCaller) => (request: SubagentRequest) => Promise<SubagentResult>;

const isAbortError = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';

function createRunner(deps: SubagentDeps): SubagentRunner {
  const requireSession = (id: string): SessionInfo => {
    const session = deps.store.getSession(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    return session;
  };

  return (caller) => async (request) => {
    const parent = requireSession(caller.sessionID);

    let depth = 0;
    for (let current = parent; current.parentID; ) {
      depth++;
      current = requireSession(current.parentID);
    }
    const limit = deps.config.subagent_depth ?? 1;
    if (depth >= limit) {
      throw new Error(`Subagent depth limit reached (${limit}). Increase "subagent_depth" to allow nested subagents.`);
    }

    const next = deps.agents.get(request.subagentType);
    if (!next) throw new Error(`Unknown agent type: ${request.subagentType} is not a valid agent type`);

    // resuming reuses any stored session as is (no parent check, no new rules, no `session.created`)
    const createChild = (): SessionInfo => {
      // ponytail: the old harness also appended todowrite/task denies for `experimental.primary_tools`, which the
      // sealed config never sets; without it that list is exactly what the derivation already adds.
      const created = deps.store.createSession({
        directory: parent.directory,
        parentID: caller.sessionID,
        title: `${request.description} (@${next.name} subagent)`,
        agent: next.name,
        permission: AgentTable.subagentSessionPermission({ parentSessionPermission: parent.permission ?? [], subagent: next }),
      });
      deps.bus.publish(parent.directory, 'session.created', { sessionID: created.id, info: created });
      return created;
    };
    const child = (request.taskId ? deps.store.getSession(request.taskId) : undefined) ?? createChild();

    const message = deps.store.getMessage(caller.sessionID, caller.messageID);
    if (!message) throw new Error(`Message not found: ${caller.messageID}`);
    if (message.info.role !== 'assistant') throw new Error('Not an assistant message');

    // B2-R: an explicit agent pin wins, then the routing policy, then the calling message's model
    const callerModel = { modelID: message.info.modelID, providerID: message.info.providerID };
    const grant = next.model || !deps.routing ? undefined : await deps.routing.route(caller.sessionID, next.name, caller.abort);
    const model = next.model ?? grant?.model ?? callerModel;
    try {
      await request.onSession({ sessionId: child.id, model: { providerID: model.providerID, modelID: model.modelID } });
    } catch (error) {
      grant?.release();
      throw error;
    }

    // parent abort -> child abort; the listener is always removed again
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(caller.abort.reason);
    if (caller.abort.aborted) onAbort();
    else caller.abort.addEventListener('abort', onAbort, { once: true });
    // P3-D1 budget: wall clock for roster agents. On expiry the child is aborted and the caller gets what the child had, behind a marker (never a hang)
    const budget = deps.roster?.budget(next.name);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = budget
      ? new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort(new Error('subagent timeout'));
            resolve('timeout');
          }, budget.timeoutMs);
        })
      : undefined;
    const partialText = (sessionID: string): string => {
      const messages = deps.store.listMessages(sessionID);
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.info.role !== 'assistant') continue;
        for (const part of [...(messages[i]?.parts ?? [])].reverse()) if (part.type === 'text' && part.text.trim() !== '') return part.text;
      }
      return '';
    };
    // marker + one `astra.subagent.finished` record per roster child: agent, steps, cost, served model, outcome
    const finish = (sessionId: string, text: string): SubagentResult => {
      const roster = deps.roster;
      if (!roster || !budget) return { sessionId, text };
      const stats = roster.stats(sessionId);
      const reason = timedOut
        ? `timeout after ${Math.round(budget.timeoutMs / 1000)}s`
        : next.steps !== undefined && stats.steps >= next.steps
          ? `step limit ${next.steps} reached`
          : stats.lastFinish === 'length'
            ? 'output token limit reached'
            : undefined;
      deps.bus.emit({
        id: newEventId(),
        type: 'astra.subagent.finished' as EventType,
        properties: { sessionID: caller.sessionID, childSessionID: sessionId, kind: 'child', agent: next.name, steps: stats.steps, costUsd: stats.costUsd, model: `${model.providerID}/${model.modelID}`, ...(stats.servedModel ? { servedModel: stats.servedModel } : {}), outcome: reason ? 'partial' : 'ok', ...(reason ? { reason } : {}) } as never,
        location: { directory: parent.directory },
      });
      return { sessionId, text: reason ? `${partialMarker(reason)}
${text}` : text };
    };
    try {
      if (controller.signal.aborted) throw new Error('Task cancelled');
      const parts = await resolvePromptParts(request.prompt, {
        worktree: deps.fs.worktree,
        stat: deps.fs.stat,
        agent: (name) => deps.agents.get(name),
      });
      const run = async (session: SessionInfo, on: { providerID: string; modelID: string }, variant: string | undefined): Promise<SubagentResult> => {
        const pending = deps.runPrompt(
          session.id,
          {
            messageID: deps.newMessageId(),
            sessionID: session.id,
            model: { providerID: on.providerID, modelID: on.modelID },
            ...(variant === undefined ? {} : { variant }),
            agent: next.name,
            parts,
          },
          controller.signal,
        );
        // after the timeout fired, a late rejection of the aborted child is not an error
        const guarded = pending.catch((error: unknown) => {
          if (timedOut) return undefined;
          throw error;
        });
        const result = timeout ? await Promise.race([guarded, timeout]) : await guarded;
        if (result === undefined || result === 'timeout') return { sessionId: session.id, text: partialText(session.id) };
        let text = '';
        for (let i = result.parts.length - 1; i >= 0; i--) {
          const part = result.parts[i];
          if (part?.type === 'text') {
            text = part.text;
            break;
          }
        }
        return { sessionId: session.id, text };
      };
      // a routed child may not have the caller's variant
      const first = await run(child, model, next.model || grant ? undefined : message.info.variant).catch((error: unknown) => {
        if (!grant || controller.signal.aborted || isAbortError(error)) throw error;
        return { sessionId: child.id, text: '', error: error instanceof Error ? error.message : String(error) };
      });
      if (!grant || !deps.routing) return finish(first.sessionId, first.text);

      // B2-R quality guard (09 section 5.2): structural check, then ONE retry on the caller's model in a fresh child session
      const reason =
        'error' in first ? `error: ${first.error}` : controller.signal.aborted ? undefined : await checkSubagentResult(request.prompt, first.text, { directory: parent.directory, stat: deps.fs.stat });
      if (reason === undefined) return finish(first.sessionId, first.text);
      const count = deps.routing.escalated(caller.sessionID);
      deps.bus.emit({
        id: newEventId(),
        type: 'astra.routing.escalated' as EventType,
        properties: { call: `subagent:${next.name}`, from: `${model.providerID}/${model.modelID}`, to: `${callerModel.providerID}/${callerModel.modelID}`, reason, count, sessionID: caller.sessionID, childSessionID: child.id } as never,
        location: { directory: parent.directory },
      });
      const retry = createChild();
      await request.onSession({ sessionId: retry.id, model: { providerID: callerModel.providerID, modelID: callerModel.modelID } });
      const second = await run(retry, callerModel, message.info.variant);
      return finish(second.sessionId, second.text);
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) throw new Error('Task cancelled');
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(timer);
      grant?.release();
      caller.abort.removeEventListener('abort', onAbort);
    }
  };
}

/** With a roster the parent runs at most `maxConcurrent` children at once (C19); the rest wait for a slot, abort-aware. */
export function createSubagentRunner(deps: SubagentDeps): SubagentRunner {
  const run = createRunner(deps);
  const roster = deps.roster;
  if (!roster) return run;
  return (caller) => {
    const inner = run(caller);
    return async (request) => {
      const release = await roster.acquire(caller.sessionID, caller.abort);
      try {
        return await inner(request);
      } finally {
        release();
      }
    };
  };
}
