// astra-v1 argument descriptions. Only `description` strings are replaced: names, types, enums, required lists and key order
// of every tool schema stay as they are (the schema shape is Astra's contract). Keys are `<tool>:<arg>`, nested arguments are
// dotted (`todowrite:todos.status`). Applied by the tool registry when the astra-v1 set is active.
import type { JsonSchema } from '../../../tools/types.js';

export const V1_PARAMS: Record<string, string> = {
  'bash:command': 'Command line to run',
  'bash:timeout': 'Kill the command after this many milliseconds',
  'bash:workdir': 'Directory to run in, instead of using cd',
  'read:filePath': 'Absolute path of the file or directory',
  'read:offset': 'First line to return, counting from 1',
  'read:limit': 'Maximum lines to return (default 2000)',
  'glob:pattern': 'Glob pattern for file paths',
  'glob:path': 'Directory to search; omit for the working directory',
  'grep:pattern': 'Regular expression to find in file contents',
  'grep:path': 'Directory to search; omit for the working directory',
  'grep:include': 'Glob limiting which files are searched, e.g. "*.ts"',
  'edit:filePath': 'Absolute path of the file to change',
  'edit:oldString': 'Exact text to replace',
  'edit:newString': 'Replacement text (must differ from oldString)',
  'edit:replaceAll': 'Replace every occurrence instead of requiring a unique match',
  'write:filePath': 'Absolute path of the file to write',
  'write:content': 'Complete file contents',
  'task:description': 'Short label, 3-5 words',
  'task:prompt': 'Complete instructions for the subagent',
  'task:subagent_type': 'Which subagent to run',
  'task:task_id': 'Id of an earlier task whose subagent session should continue',
  'task:command': 'Slash command that triggered this task, if any',
  'todowrite:todos': 'The complete, updated list',
  'todowrite:todos.content': 'What needs doing',
  'todowrite:todos.status': 'pending, in_progress, completed or cancelled',
  'todowrite:todos.priority': 'high, medium or low',
  'skill:name': 'Skill name exactly as listed',
  'apply_patch:patchText': 'The whole patch, in the envelope format',
  'question:questions': 'Questions to put to the user',
  'question:questions.question': 'The question text',
  'question:questions.header': 'Short label, 30 characters at most',
  'question:questions.options': 'Choices offered',
  'question:questions.options.label': 'Choice text, 1-5 words',
  'question:questions.options.description': 'What picking it means',
  'question:questions.multiple': 'Allow more than one choice',
  'websearch:query': 'Search query',
  'websearch:numResults': 'Results to return (default 8)',
  'websearch:livecrawl': 'fallback (default) or preferred',
  'websearch:type': 'auto (default), fast or deep',
  'websearch:contextMaxCharacters': 'Cap on the returned context text (default 10000)',
};

type Props = Record<string, JsonSchema>;

function overlay(tool: string, properties: Props, prefix: string): Props {
  return Object.fromEntries(
    Object.entries(properties).map(([name, schema]) => {
      const path = `${prefix}${name}`;
      let next: JsonSchema = schema;
      const text = V1_PARAMS[`${tool}:${path}`];
      if (text !== undefined) next = { ...next, description: text };
      const items = next['items'] as JsonSchema | undefined;
      const nested = items?.['properties'] as Props | undefined;
      if (items && nested) next = { ...next, items: { ...items, properties: overlay(tool, nested, `${path}.`) } };
      return [name, next];
    }),
  );
}

/** `schema` with the astra-v1 argument descriptions; key order and everything but `description` untouched. */
export function describeParams(tool: string, schema: JsonSchema): JsonSchema {
  const properties = schema['properties'] as Props | undefined;
  return properties ? { ...schema, properties: overlay(tool, properties, '') } : schema;
}
