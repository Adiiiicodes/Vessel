/**
 * The agent's caret, resolved against the file in front of you.
 *
 * `agent:cursor` says what the tool said: a `read` has a line, an `edit` has
 * only the first line of the text it replaces. This file has the text, so it
 * finds it, and selects it: the agent's caret sits on what it is about to
 * change. A selection also keeps the name label up (a bare caret's label fades
 * after three seconds, which suits a person who is typing and not an agent
 * that is sitting on one spot while it thinks).
 */

import type * as monaco from 'monaco-editor';

import type { AgentCursor } from '@/stores/workspace';
import type { Cursor } from '@/types/operation';

/** One colour for every agent, so it never reads as a teammate. */
export const AGENT_CARET_COLORS = { backgroundColor: '#8b5cf6', color: '#ffffff' };

/** A decoration key that is also a valid CSS class name (cursor-service puts
 *  it in `.cursor-<key>`). */
export function agentCursorKey(runId: string): string {
  return `agent-${runId.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

/** "Agent" for your own run, "ada's agent" for a teammate's. */
export function agentCursorLabel(
  startedBy: string,
  selfId: string | undefined,
  participants: readonly { userId: string; username: string }[],
): string {
  if (startedBy === selfId) return 'Agent';
  const who = participants.find((p) => p.userId === startedBy)?.username;
  return who ? `${who}'s agent` : 'Agent';
}

type FindableModel = Pick<monaco.editor.ITextModel, 'findMatches' | 'getLineCount' | 'getLineMaxColumn'>;

/**
 * Where to draw, selected so the label stays up:
 *   - an edit's text, where it is found;
 *   - else where this same move was last drawn (`previous`): once the edit lands
 *     its old text is gone, and the new text starts where the old one did;
 *   - else the line, clamped to the file.
 */
export function locateAgentCursor(
  model: FindableModel,
  c: AgentCursor,
  previous: Cursor | null = null,
): Cursor {
  const lines = Math.max(model.getLineCount(), 1);
  if (c.find) {
    const match = model.findMatches(c.find, false, false, true, null, false, 1)[0];
    if (match) {
      const r = match.range;
      return [r.startLineNumber, r.startColumn, r.startLineNumber, r.startColumn, r.endLineNumber, r.endColumn];
    }
    if (previous) return wholeLine(model, Math.min(previous[0], lines), lines);
  }
  return wholeLine(model, Math.min(Math.max(c.line ?? 1, 1), lines), lines);
}

function wholeLine(model: FindableModel, line: number, lines: number): Cursor {
  const end = model.getLineMaxColumn(line);
  // An empty line selects nothing, and a label with no selection fades; reach
  // to the start of the next line instead.
  if (end === 1 && line < lines) return [line, 1, line, 1, line + 1, 1];
  return [line, 1, line, 1, line, end];
}
