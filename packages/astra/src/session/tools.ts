// The tools of one step as the LLM layer runs them (old `session/tools.ts`): the registry's visible tools plus the
// internal `invalid` repair target, each wrapped so that a call gets a full ToolContext - abort signal, permission
// asks that surface as `permission.asked` and park until answered, metadata streaming into the running part, file and
// todo events - and so that its result lands on the tool part even when the run was aborted meanwhile.
import { newPermissionId, newPartId, newQuestionId } from '../ids/index.js';
import type { AgentInfo } from '../agents/index.js';
import type { LlmTool, ModelInfo } from '../llm/index.js';
import { merge, QuestionRejectedError, type PermissionService } from '../permission/index.js';
import type { HookContext, Phase2 } from '../phase2/index.js';
import type { Instance } from '../server/index.js';
import type { FilePart, MessageWithParts, SessionInfo, ToolPart } from '../store/index.js';
import type { ToolContext, ToolDefinition, ToolMessage, ToolRegistry } from '../tools/index.js';
import type { SessionOps } from './ops.js';
import type { StepProcessor, ToolCompletion } from './processor.js';
import type { SubagentRunner } from '../subagent/index.js';

export interface ToolWiring {
  registry: ToolRegistry;
  permissions: PermissionService;
  ops: SessionOps;
  instance: Instance;
  session: SessionInfo;
  agent: AgentInfo;
  model: ModelInfo;
  processor: StepProcessor;
  /** the history the step was built from (read dedupe and the 3D checkpoint inspect it) */
  messages: MessageWithParts[];
  bypassAgentCheck: boolean;
  signal: AbortSignal;
  directory: string;
  worktree: string;
  subagent: SubagentRunner;
  /** `subagent_depth` of the sealed config (unset: 1) */
  subagentDepth: number | undefined;
  /** Phase 2 `preTool`/`postTool` hooks and this step's hook context */
  phase2?: { phase2: Phase2; ctx: HookContext };
}

export function resolveTools(w: ToolWiring): LlmTool[] {
  const { registry, ops, processor } = w;
  const messageID = processor.message.id;
  const sessionID = w.session.id;
  const ruleset = merge(w.agent.permission, w.session.permission ?? []);

  const definitions: ToolDefinition[] = [
    ...registry.modelTools({ modelId: w.model.api.id, agent: w.agent, sessionPermission: w.session.permission ?? [] }),
    registry.invalid,
  ];

  return definitions.map((definition) => ({
    id: definition.id,
    description: definition.description,
    jsonSchema: definition.jsonSchema,
    async execute(args, options) {
      const callID = options.toolCallId;
      const input = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : { value: args };
      const p2 = w.phase2;
      if (p2?.phase2.hooks.has('preTool')) {
        const verdict = await p2.phase2.hooks.preTool(p2.ctx, { tool: definition.id, args, callID });
        if (verdict) throw new Error(verdict.deny);
      }
      const abort = options.abortSignal ?? w.signal;
      const context: ToolContext = {
        sessionID,
        messageID,
        agent: w.agent.name,
        callID,
        abort,
        directory: w.directory,
        worktree: w.worktree,
        extra: { bypassAgentCheck: w.bypassAgentCheck, model: { id: w.model.id, apiId: w.model.api.id } },
        messages: w.messages as unknown as ToolMessage[],
        metadata: (value) => {
          processor.updateToolCall(callID, (match): ToolPart => {
            if (match.state.status !== 'running' && match.state.status !== 'pending') return match;
            return {
              ...match,
              state: {
                status: 'running',
                input,
                time: { start: Date.now() },
                ...(value.title !== undefined ? { title: value.title } : {}),
                ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
              },
            };
          });
        },
        ask: (request) =>
          w.permissions.ask({
            ...request,
            id: newPermissionId(),
            sessionID,
            tool: { messageID, callID },
            ruleset,
            signal: abort,
          }),
        askQuestion: (questions) =>
          new Promise<string[][]>((resolve, reject) => {
            const id = newQuestionId();
            const dismissed = (): void => {
              w.instance.pendingQuestions.delete(id);
              reject(new QuestionRejectedError());
            };
            abort.addEventListener('abort', dismissed, { once: true });
            // vessel: `questions` and `answer` let GET /question list it and POST /question/:id/reply settle it
            const answer = (answers: string[][]): void => {
              abort.removeEventListener('abort', dismissed);
              w.instance.pendingQuestions.delete(id);
              resolve(answers);
            };
            w.instance.pendingQuestions.set(id, { id, sessionID, questions, tool: { messageID, callID }, reject: dismissed, answer });
            ops.bus.publish(w.directory, 'question.asked', { id, sessionID, questions, tool: { messageID, callID } });
          }),
        fileEdited: (file) => void ops.bus.publish(w.directory, 'file.edited', { file }),
        fileWatcherUpdated: (file, event) => void ops.bus.publish(w.directory, 'file.watcher.updated', { file, event }),
        updateTodos: (todos) => {
          ops.store.setTodos(sessionID, todos);
          ops.bus.publish(w.directory, 'todo.updated', { sessionID, todos });
          return Promise.resolve();
        },
        runSubagent: (request) => w.subagent({ sessionID, messageID, abort })(request),
        checkSubagentDepth: () => {
          let depth = 0;
          for (let current: SessionInfo | undefined = w.session; current?.parentID; ) {
            depth++;
            current = ops.store.getSession(current.parentID);
          }
          const limit = w.subagentDepth ?? 1;
          if (depth >= limit) {
            throw new Error(`Subagent depth limit reached (${limit}). Increase "subagent_depth" to allow nested subagents.`);
          }
        },
      };

      const watcher = p2?.phase2.hooks.has('postTool') ? p2 : undefined;
      const started = watcher ? Date.now() : 0;
      let result: Awaited<ReturnType<ToolRegistry['execute']>>;
      try {
        result = await registry.execute(definition, args, context);
      } catch (error) {
        if (watcher) {
          const message = error instanceof Error ? error.message : String(error);
          await watcher.phase2.hooks.postTool(watcher.ctx, { tool: definition.id, args, callID, result: { error: message }, ms: Date.now() - started });
        }
        throw error;
      }
      if (watcher) await watcher.phase2.hooks.postTool(watcher.ctx, { tool: definition.id, args, callID, result, ms: Date.now() - started });
      const output: ToolCompletion = {
        title: result.title,
        metadata: result.metadata,
        output: result.output,
        ...(result.attachments
          ? {
              attachments: result.attachments.map(
                (attachment): FilePart => ({ ...attachment, id: newPartId(), sessionID, messageID }),
              ),
            }
          : {}),
      };
      // The stream stopped listening when the run was aborted: store the result ourselves.
      if (abort.aborted) processor.completeToolCall(callID, output);
      return output;
    },
  }));
}
