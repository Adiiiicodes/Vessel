import path from 'node:path';
import { promptText } from '../prompts/index.js';
import type { ToolDeps } from './deps.js';
import { ripgrepFind } from './ripgrep.js';
import { defineParams, defineTool, str } from './schema.js';
import type { ToolDefinition } from './types.js';

const params = defineParams<{ name: string }>({
  name: str('The name of the skill from available_skills'),
});

export function createSkillTool(deps: ToolDeps): ToolDefinition {
  return defineTool({
    id: 'skill',
    description: promptText('tools/skill.txt'),
    params,
    async execute(args, ctx) {
      const info = deps.skills.require(args.name);

      await ctx.ask({ permission: 'skill', patterns: [args.name], always: [args.name], metadata: {} });

      const dir = path.dirname(info.location);
      // a sample (10) of the files that sit next to SKILL.md, so the model knows what it can read
      const files = await ripgrepFind({
        rg: deps.rg,
        cwd: dir,
        pattern: '!**/SKILL.md',
        hidden: true,
        follow: false,
        limit: 10,
        signal: ctx.abort,
      });

      return {
        title: `Loaded skill: ${info.name}`,
        output: [
          `<skill_content name="${info.name}">`,
          `# Skill: ${info.name}`,
          '',
          info.content.trim(),
          '',
          `Base directory for this skill: ${dir}`,
          'Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.',
          'Note: file list is sampled.',
          '',
          '<skill_files>',
          files.map((file) => `<file>${path.resolve(dir, file)}</file>`).join('\n'),
          '</skill_files>',
          '</skill_content>',
        ].join('\n'),
        metadata: { name: info.name, dir },
      };
    },
  });
}
