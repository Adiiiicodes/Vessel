import { promptText } from '../prompts/index.js';
import { defineParams, defineTool, objectArray, str } from './schema.js';
import type { TodoItem, ToolDefinition } from './types.js';

const params = defineParams<{ todos: TodoItem[] }>({
  todos: objectArray(
    {
      content: str('Brief description of the task'),
      status: str('Current status of the task: pending, in_progress, completed, cancelled'),
      priority: str('Priority level of the task: high, medium, low'),
    },
    'The updated todo list',
  ),
});

export const todoWriteTool: ToolDefinition = defineTool({
  id: 'todowrite',
  description: promptText('tools/todowrite.txt'),
  params,
  async execute(args, ctx) {
    await ctx.ask({ permission: 'todowrite', patterns: ['*'], always: ['*'], metadata: {} });
    await ctx.updateTodos(args.todos);
    return {
      title: `${args.todos.filter((todo) => todo.status !== 'completed').length} todos`,
      output: JSON.stringify(args.todos, null, 2),
      metadata: { todos: args.todos },
    };
  },
});
