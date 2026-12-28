import { promptText } from '../prompts/index.js';
import { defineParams, defineTool, objectArray, optBool, str } from './schema.js';
import type { QuestionPrompt, ToolDefinition } from './types.js';

const params = defineParams<{ questions: QuestionPrompt[] }>({
  questions: objectArray(
    {
      question: str('Complete question'),
      header: str('Very short label (max 30 chars)'),
      options: objectArray(
        { label: str('Display text (1-5 words, concise)'), description: str('Explanation of choice') },
        'Available choices',
      ),
      multiple: optBool('Allow selecting multiple choices'),
    },
    'Questions to ask',
  ),
});

/** Registered like the old harness but hidden from the model: the sealed config denies `question` for every agent. */
export const questionTool: ToolDefinition = defineTool({
  id: 'question',
  description: promptText('tools/question.txt'),
  params,
  async execute(args, ctx) {
    const answers = await ctx.askQuestion(args.questions);
    const formatted = args.questions
      .map((q, i) => `"${q.question}"="${answers[i]?.length ? answers[i]?.join(', ') : 'Unanswered'}"`)
      .join(', ');
    return {
      title: `Asked ${args.questions.length} question${args.questions.length > 1 ? 's' : ''}`,
      output: `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`,
      metadata: { answers },
    };
  },
});
