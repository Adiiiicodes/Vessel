import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findRg, makeHarness } from './__fixtures__/testkit.js';
import { InvalidArgumentsError } from './schema.js';
import { createSkillTool } from './skill.js';
import { createTaskTool, renderTaskOutput } from './task.js';
import { todoWriteTool } from './todowrite.js';
import { createWebSearchTool, parseMcpResponse } from './websearch.js';
import { createReadTool } from './read.js';
import { editTool } from './edit.js';
import type { SubagentRequest } from './types.js';

describe('argument validation (model-visible text)', () => {
  const h = makeHarness();
  const message = async (promise: Promise<unknown>): Promise<string> =>
    promise.then(
      () => 'no error',
      (error: unknown) => (error instanceof InvalidArgumentsError ? error.message : String(error)),
    );
  const wrap = (tool: string, detail: string): string =>
    `The ${tool} tool was called with invalid arguments: SchemaError(${detail}).\nPlease rewrite the input so it satisfies the expected schema.`;
  const read = createReadTool(h.deps);

  it('missing required keys, in schema order', async () => {
    expect(await message(read.run({}, h.ctx))).toBe(wrap('read', 'Missing key\n  at ["filePath"]'));
    expect(await message(editTool.run({ filePath: 'a' }, h.ctx))).toBe(wrap('edit', 'Missing key\n  at ["oldString"]'));
  });

  it('wrong types name the expected type (optional fields add "| undefined")', async () => {
    expect(await message(read.run({ filePath: 5 }, h.ctx))).toBe(wrap('read', 'Expected string, got 5\n  at ["filePath"]'));
    expect(await message(read.run({ filePath: 'a', offset: '3' }, h.ctx))).toBe(
      wrap('read', 'Expected number | undefined, got "3"\n  at ["offset"]'),
    );
    expect(await message(editTool.run({ filePath: 'a', oldString: 'b', newString: 'c', replaceAll: 'yes' }, h.ctx))).toBe(
      wrap('edit', 'Expected boolean | undefined, got "yes"\n  at ["replaceAll"]'),
    );
  });

  it('integer bounds', async () => {
    expect(await message(read.run({ filePath: 'a', offset: -1 }, h.ctx))).toBe(
      wrap('read', 'Expected a value greater than or equal to 0, got -1\n  at ["offset"]'),
    );
    expect(await message(read.run({ filePath: 'a', limit: 1.5 }, h.ctx))).toBe(wrap('read', 'Expected an integer, got 1.5\n  at ["limit"]'));
  });

  it('non-object input and nested todo problems', async () => {
    expect(await message(read.run('str', h.ctx))).toBe(wrap('read', 'Expected object, got "str"'));
    expect(await message(todoWriteTool.run({ todos: [{ content: 'a', status: 'pending' }] }, h.ctx))).toBe(
      wrap('todowrite', 'Missing key\n  at ["todos"][0]["priority"]'),
    );
    expect(await message(todoWriteTool.run({ todos: 'nope' }, h.ctx))).toBe(wrap('todowrite', 'Expected array, got "nope"\n  at ["todos"]'));
  });

  it('unknown keys are dropped, not rejected', async () => {
    await expect(todoWriteTool.run({ todos: [], extra: 1 }, h.ctx)).resolves.toBeDefined();
  });
});

describe('todowrite', () => {
  it('stores the list, counts the unfinished ones in the title and prints the JSON', async () => {
    const h = makeHarness();
    const todos = [
      { content: 'a', status: 'completed', priority: 'high' },
      { content: 'b', status: 'in_progress', priority: 'medium' },
      { content: 'c', status: 'cancelled', priority: 'low' },
    ];
    const result = await todoWriteTool.run({ todos }, h.ctx);
    expect(result.title).toBe('2 todos');
    expect(result.output).toBe(JSON.stringify(todos, null, 2));
    expect(result.metadata).toEqual({ todos });
    expect(h.todos).toEqual([todos]);
    expect(h.asks).toEqual([{ permission: 'todowrite', patterns: ['*'], always: ['*'], metadata: {} }]);
  });
});

describe('skill tool', () => {
  const rg = findRg();

  it.skipIf(!rg)('returns the skill content with its base directory and a sample of its files', async () => {
    const dir = makeHarness().dir;
    const skillDir = path.join(dir, 'motion');
    mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    const location = path.join(skillDir, 'SKILL.md');
    writeFileSync(location, 'ignored');
    writeFileSync(path.join(skillDir, 'scripts', 'run.sh'), '');
    writeFileSync(path.join(skillDir, 'ref.md'), '');
    const h = makeHarness({ skills: { motion: { name: 'motion', description: 'd', location, content: '\n\n# Heading\nbody\n\n' } } });
    const result = await createSkillTool(h.deps).run({ name: 'motion' }, h.ctx);
    const files = [path.join(skillDir, 'ref.md'), path.join(skillDir, 'scripts', 'run.sh')];
    const listed = /<skill_files>\n([\s\S]*)\n<\/skill_files>/.exec(result.output)?.[1]?.split('\n').sort();
    expect(listed).toEqual(files.map((f) => `<file>${f}</file>`).sort());
    expect(result.output.replace(/<skill_files>[\s\S]*<\/skill_files>/, '<skill_files>X</skill_files>')).toBe(
      [
        '<skill_content name="motion">',
        '# Skill: motion',
        '',
        '# Heading\nbody',
        '',
        `Base directory for this skill: ${skillDir}`,
        'Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.',
        'Note: file list is sampled.',
        '',
        '<skill_files>X</skill_files>',
        '</skill_content>',
      ].join('\n'),
    );
    expect(result.title).toBe('Loaded skill: motion');
    expect(result.metadata).toEqual({ name: 'motion', dir: skillDir });
    expect(h.asks).toEqual([{ permission: 'skill', patterns: ['motion'], always: ['motion'], metadata: {} }]);
  });

  it('an unknown name fails before asking permission', async () => {
    const h = makeHarness({ skills: { one: { name: 'one', description: 'd', location: '/x/SKILL.md', content: '' } } });
    await expect(createSkillTool(h.deps).run({ name: 'nope' }, h.ctx)).rejects.toThrow('Skill "nope" not found. Available skills: one');
    expect(h.asks).toHaveLength(0);
  });
});

describe('task tool', () => {
  it('asks for the subagent type, delegates to the session layer and wraps the result', async () => {
    let seen: SubagentRequest | undefined;
    const h = makeHarness({
      runSubagent: async (request) => {
        seen = request;
        await request.onSession({ sessionId: 'ses_child', model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' } });
        return { sessionId: 'ses_child', text: 'found 3 files' };
      },
    });
    const tool = createTaskTool(h.deps);
    const result = await tool.run({ description: 'find files', prompt: 'look around', subagent_type: 'explore', task_id: 'ses_old' }, h.ctx);
    expect(h.asks).toEqual([
      { permission: 'task', patterns: ['explore'], always: ['*'], metadata: { description: 'find files', subagent_type: 'explore' } },
    ]);
    expect(seen).toMatchObject({ description: 'find files', prompt: 'look around', subagentType: 'explore', taskId: 'ses_old' });
    expect(result.output).toBe('<task id="ses_child" state="completed">\n<task_result>\nfound 3 files\n</task_result>\n</task>');
    expect(result.title).toBe('find files');
    expect(result.metadata).toEqual({
      parentSessionId: 'ses_test',
      sessionId: 'ses_child',
      model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' },
    });
    expect(h.metadataCalls).toEqual([
      {
        title: 'find files',
        metadata: { parentSessionId: 'ses_test', sessionId: 'ses_child', model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' } },
      },
    ]);
  });

  it('skips the ask for synthetic subtasks and rejects unknown agent types', async () => {
    const h = makeHarness({ runSubagent: async () => ({ sessionId: 's', text: '' }) });
    const tool = createTaskTool(h.deps);
    await tool.run({ description: 'd', prompt: 'p', subagent_type: 'general' }, { ...h.ctx, extra: { bypassAgentCheck: true } });
    expect(h.asks).toHaveLength(0);
    await expect(tool.run({ description: 'd', prompt: 'p', subagent_type: 'ghost' }, h.ctx)).rejects.toThrow(
      'Unknown agent type: ghost is not a valid agent type',
    );
  });

  it('renders running and error states', () => {
    expect(renderTaskOutput({ sessionID: 's', state: 'error', text: 'bad' })).toBe('<task id="s" state="error">\n<task_error>\nbad\n</task_error>\n</task>');
  });
});

describe('websearch', () => {
  it('parses plain JSON and SSE replies, preferring the first non-empty text', () => {
    const json = JSON.stringify({ result: { content: [{ type: 'text', text: 'hello' }] } });
    expect(parseMcpResponse(json)).toBe('hello');
    expect(parseMcpResponse(`event: message\ndata: ${json}\n\n`)).toBe('hello');
    expect(parseMcpResponse('data: not json\n')).toBeUndefined();
    expect(parseMcpResponse('')).toBeUndefined();
  });

  it('fills the year into the description and exposes the old schema', () => {
    const tool = createWebSearchTool({ env: {} });
    expect(tool.description).toContain(String(new Date().getFullYear()));
    expect(tool.description).not.toContain('{{year}}');
    expect(Object.keys((tool.jsonSchema as { properties: object }).properties)).toEqual([
      'query', 'numResults', 'livecrawl', 'type', 'contextMaxCharacters',
    ]);
  });
});
