// What changed since the freeze, and the text that tells the model (09 section 4.2). Nothing here is stored besides the text itself:
// "already announced" is read back from markers in the persisted synthetic parts, so a restart or a compaction needs no extra state.
//   <agent-overlay name="X" key="K">   persona / skills / unavailable tools of the current agent differ from the frozen prefix
//   <env-update date="D">              the day changed
//   <instructions-update path="P" hash="H">   an instruction file appeared or changed
import type { MessageWithParts } from '../store/index.js';
import { shortHash, type ParsedSystem } from './system.js';

const AGENT_MARKER = /<agent-overlay name="[^"]*" key="([0-9a-f]+)">/g;
const ENV_MARKER = /<env-update date="([^"]*)">/g;
const INSTR_MARKER = /<instructions-update path="([^"]*)" hash="([0-9a-f]+)">/g;
const esc = (value: string): string => value.replace(/"/g, '&quot;');

/** key of an agent's variable parts: persona, skills it may use, tools it may not */
export const overlayKey = (p: Pick<ParsedSystem, 'persona' | 'skillNames'>, unavailable: readonly string[]): string =>
  shortHash(JSON.stringify([p.persona, [...p.skillNames].sort(), [...unavailable].sort()]));

export interface Known {
  overlayKey: string;
  date: string;
  instructions: Map<string, string>;
}

/** The state the model has been told about: the frozen prefix, then every marker after the freeze anchor in message order. */
export function knownState(frozen: ParsedSystem, frozenKey: string, history: readonly MessageWithParts[], anchor: string): Known {
  const known: Known = { overlayKey: frozenKey, date: frozen.date, instructions: new Map(frozen.instructions.map((i) => [i.path, shortHash(i.content)])) };
  for (const message of history) {
    if (message.info.id <= anchor) continue;
    for (const part of message.parts) {
      if (part.type !== 'text' || part.synthetic !== true) continue;
      for (const m of part.text.matchAll(AGENT_MARKER)) known.overlayKey = m[1] as string;
      for (const m of part.text.matchAll(ENV_MARKER)) known.date = m[1] as string;
      for (const m of part.text.matchAll(INSTR_MARKER)) known.instructions.set(m[1] as string, m[2] as string);
    }
  }
  return known;
}

export interface DeltaInput {
  agent: string;
  frozen: ParsedSystem;
  live: ParsedSystem;
  known: Known;
  frozenToolIds: readonly string[];
  liveToolIds: readonly string[];
  freezeDate: boolean;
  instructionDrift: 'reminder' | 'ignore';
}

/** The pieces to deliver, in a fixed order; empty when the model already knows the current state. */
export function deltas(input: DeltaInput): string[] {
  const { frozen, live, known } = input;
  const out: string[] = [];
  const liveIds = new Set(input.liveToolIds);
  const unavailable = input.frozenToolIds.filter((id) => id !== 'invalid' && !liveIds.has(id));
  const key = overlayKey(live, unavailable);
  if (key !== known.overlayKey) {
    const lines: string[] = [];
    if (live.persona === frozen.persona) lines.push('Persona: the instructions at the top of the system prompt apply unchanged.');
    else if (live.persona.startsWith(frozen.persona)) lines.push(`Persona addition:\n${live.persona.slice(frozen.persona.length).replace(/^\n/, '')}`);
    else lines.push(`Persona for this mode (replaces the one at the top of the system prompt):\n${live.persona}`);
    const same = live.skillNames.length === frozen.skillNames.length && live.skillNames.every((n) => frozen.skillNames.includes(n));
    lines.push(same ? 'Skills: as listed in the system prompt.' : `Skills you may use in this mode: ${live.skillNames.join(', ') || 'none'}.`);
    if (unavailable.length > 0) lines.push(`Tools not available in this mode: ${unavailable.join(', ')}.`);
    out.push(`<agent-overlay name="${esc(input.agent)}" key="${key}">\n${lines.join('\n')}\n</agent-overlay>`);
  }
  if (input.freezeDate && live.date !== '' && live.date !== known.date) {
    out.push(`<env-update date="${esc(live.date)}">\nToday's date is now ${live.date}.\n</env-update>`);
  }
  if (input.instructionDrift === 'reminder') {
    for (const file of live.instructions) {
      const hash = shortHash(file.content);
      if (known.instructions.get(file.path) !== hash) {
        out.push(`<instructions-update path="${esc(file.path)}" hash="${hash}">\n${file.content}\n</instructions-update>`);
      }
    }
  }
  return out;
}
