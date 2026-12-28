import { promptText } from '../prompts/index.js';
import type { ToolDeps } from './deps.js';
import { defineParams, defineTool, optStr, str } from './schema.js';
import type { Metadata, ToolDefinition } from './types.js';

// Same property set the model has always seen: the experimental `background` flag is never offered.
const params = defineParams<{
  description: string;
  prompt: string;
  subagent_type: string;
  task_id?: string;
  command?: string;
}>({
  description: str('A short (3-5 words) description of the task'),
  prompt: str('The task for the agent to perform'),
  subagent_type: str('The type of specialized agent to use for this task'),
  task_id: optStr(
    'This should only be set if you mean to resume a previous task (you can pass a prior task_id and the task will continue the same subagent session as before instead of creating a fresh one)',
  ),
  command: optStr('The command that triggered this task'),
});

export function renderTaskOutput(input: { sessionID: string; state: 'running' | 'completed' | 'error'; text: string }): string {
  const tag = input.state === 'error' ? 'task_error' : 'task_result';
  return [`<task id="${input.sessionID}" state="${input.state}">`, `<${tag}>`, input.text, `</${tag}>`, '</task>'].join('\n');
}

/**
 * The task tool is only the model-facing shell: the child session itself (creation, depth limit, permissions,
 * running the loop, cancellation) is the session layer's job and arrives as `ctx.runSubagent`.
 */
export function createTaskTool(deps: Pick<ToolDeps, 'hasAgent'>): ToolDefinition {
  return defineTool({
    id: 'task',
    description: promptText('tools/task.txt'),
    params,
    async execute(args, ctx) {
      // the old tool checked the depth limit before it asked anything
      await ctx.checkSubagentDepth?.();
      if (!ctx.extra?.bypassAgentCheck) {
        await ctx.ask({
          permission: 'task',
          patterns: [args.subagent_type],
          always: ['*'],
          metadata: { description: args.description, subagent_type: args.subagent_type },
        });
      }
      if (!deps.hasAgent(args.subagent_type)) {
        throw new Error(`Unknown agent type: ${args.subagent_type} is not a valid agent type`);
      }

      let metadata: Metadata = {};
      const result = await ctx.runSubagent({
        description: args.description,
        prompt: args.prompt,
        subagentType: args.subagent_type,
        taskId: args.task_id,
        command: args.command,
        async onSession(info) {
          metadata = { parentSessionId: ctx.sessionID, sessionId: info.sessionId, model: info.model };
          await ctx.metadata({ title: args.description, metadata });
        },
      });

      return {
        title: args.description,
        metadata: { ...metadata, sessionId: result.sessionId, parentSessionId: ctx.sessionID },
        output: renderTaskOutput({ sessionID: result.sessionId, state: 'completed', text: result.text }),
      };
    },
  });
}
