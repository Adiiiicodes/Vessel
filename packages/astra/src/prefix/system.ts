// Parse the one system string of a step back into its pieces (llm/system-prompt.ts `buildSystemPrompt` joins, in this order and
// with "\n": persona, environment block, `Instructions from:` blocks, skills block, per-message override). The prefix freeze
// diffs the live string against the frozen one with this, to find what changed since the freeze (date, instruction files,
// persona, skills) and to deliver it as appended text instead of rewriting the head of the prompt (09 section 4).
import { createHash } from 'node:crypto';

const ENV_ANCHOR = /(^|\n)You are powered by the model named /;
const SKILLS_ANCHOR = /(^|\n)Skills provide specialized instructions and workflows for specific tasks\./;
const INSTRUCTION_ANCHOR = /(^|\n)Instructions from: /g;
const DATE_LINE = /^( {2}Today's date: )(.*)$/m;

export interface ParsedSystem {
  persona: string;
  /** `Today's date:` value, '' when the env block has none */
  date: string;
  instructions: { path: string; content: string }[];
  skillNames: string[];
}

export const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
export const shortHash = (text: string): string => sha(text).slice(0, 12);

export function parseSystem(system: string): ParsedSystem {
  const env = ENV_ANCHOR.exec(system);
  const persona = env ? system.slice(0, env.index) : system;
  const afterPersona = env ? system.slice(env.index + env[1]!.length) : '';
  const skills = SKILLS_ANCHOR.exec(afterPersona);
  const beforeSkills = skills ? afterPersona.slice(0, skills.index) : afterPersona;
  const skillsText = skills ? afterPersona.slice(skills.index + skills[1]!.length) : '';
  const envEnd = beforeSkills.indexOf('</env>');
  const rest = envEnd >= 0 ? beforeSkills.slice(envEnd + '</env>'.length) : '';
  const envText = envEnd >= 0 ? beforeSkills.slice(0, envEnd) : '';

  const instructions: ParsedSystem['instructions'] = [];
  const starts = [...rest.matchAll(INSTRUCTION_ANCHOR)].map((m) => m.index + m[1]!.length);
  starts.forEach((start, i) => {
    const end = i + 1 < starts.length ? (starts[i + 1] as number) - 1 : rest.length; // the joining "\n" belongs to no block
    const chunk = rest.slice(start + 'Instructions from: '.length, end);
    const newline = chunk.indexOf('\n');
    instructions.push(newline < 0 ? { path: chunk, content: '' } : { path: chunk.slice(0, newline), content: chunk.slice(newline + 1) });
  });

  return {
    persona: persona.replace(/\n$/, ''),
    date: DATE_LINE.exec(envText)?.[2] ?? '',
    instructions,
    skillNames: [...skillsText.matchAll(/<name>(.*?)<\/name>/g)].map((m) => m[1] as string),
  };
}

/** `system` with its `Today's date:` value replaced (freezeDate off: only the date stays live). */
export function withDate(system: string, date: string): string {
  return system.replace(DATE_LINE, (_all, head: string) => `${head}${date}`);
}
