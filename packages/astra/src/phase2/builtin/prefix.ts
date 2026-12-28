// B1-A cache-stable prefix (09 section 3.1 and 4). Installed when `cacheStable.freezeSystem` or `.freezeTools` is on; flags off registers
// nothing, so no table row is written and request bodies are byte-identical.
//
// At the first BUILD-CLASS step of a session (an agent not in `skipAgents`, default plan and answer: those keep their live prompt
// and tools, so BUILD_PERSONA is never demoted to an overlay) the system string and the tool definitions are stored in `session_prefix`.
// Every later request of the session replaces `system` and `tools` with those exact bytes, across agents, days and restarts. What would
// have changed is told to the model as persisted synthetic text instead (prefix/delta.ts):
//  - at a turn's first step: a part on the turn's own user message, which the provider has never seen yet, placed before the in-memory
//    plan/build reminders so the next step's store-based rendering is byte-identical;
//  - mid-turn (instruction file appears, day rolls over): a synthetic user message appended in `postStep` (the history only grows, the
//    update reaches the model one step later). `ctx.append` is never called from `requestPrepare`: its message would sort after the step's
//    own assistant message and be rendered in a different place on the next step.
// `persistReminders` additionally stores the plan/build reminder on the turn's user message and strips the in-memory copy the loop
// re-adds to whichever user message is last (breaker 5).
import { filterCompacted } from '../../llm/index.js';
import type { LlmTool } from '../../llm/types.js';
import { promptText } from '../../prompts/index.js';
import { deltas, knownState, overlayKey } from '../../prefix/delta.js';
import { buildRow, frozenTools, withTools, type ToolDef } from '../../prefix/frozen.js';
import { dropLastTrailing, insertBeforeReminders, persistedThisTurn, trailingReminders } from '../../prefix/messages.js';
import { parseSystem, withDate } from '../../prefix/system.js';
import { newPartId } from '../../ids/index.js';
import type { MessageWithParts } from '../../store/index.js';
import type { HookContext, PrepareRequest } from '../hooks.js';
import type { Installer } from './index.js';

/** Resolved per request: the active prompt set is chosen per directory instance, after this module is imported (`prompts.set=astra-v1` changes both texts). */
const reminderTexts = (): string[] => [promptText('session/plan.txt'), promptText('session/build-switch.txt')];
const DEFAULT_SKIP = ['plan', 'answer'];

const stringList = (value: unknown, fallback: string[]): string[] => (Array.isArray(value) && value.every((x) => typeof x === 'string') ? (value as string[]) : fallback);

/** The turn's user message has not been answered yet: nothing after it carries parts (the step's own assistant message is still empty). */
function atTurnStart(history: readonly MessageWithParts[]): boolean {
  let i = history.length - 1;
  while (i >= 0 && history[i]?.info.role !== 'user') i--;
  return i >= 0 && !history.slice(i + 1).some((m) => m.info.role === 'assistant' && m.parts.length > 0);
}

/** A synthetic text part on the stored user message `messageID` (no `astra_hook` metadata: it belongs to a real turn message). */
function persistPart(ctx: HookContext, messageID: string, text: string): void {
  const now = Date.now();
  ctx.store?.upsertPart({ id: newPartId(), messageID, sessionID: ctx.sessionID, type: 'text', synthetic: true, text, time: { start: now, end: now } });
}

export const install: Installer = (registry, features) => {
  const flags = features.cacheStable;
  if (!flags.freezeSystem && !flags.freezeTools) return;
  const cacheBlock = typeof features.raw['cacheStable'] === 'object' && features.raw['cacheStable'] !== null ? (features.raw['cacheStable'] as Record<string, unknown>) : {};
  const skip = new Set(stringList(cacheBlock['skipAgents'], DEFAULT_SKIP));
  const drift = flags.instructionDrift === 'ignore' ? 'ignore' : 'reminder';
  /** mid-turn updates found at `requestPrepare`, delivered by `postStep` of the same step */
  const pending = new Map<string, string[]>();

  registry.register('prefix', {
    requestPrepare(ctx, req): Partial<PrepareRequest> | void {
      const store = ctx.store;
      if (!store) return;
      const model = `${ctx.model.providerID}/${ctx.model.modelID}`;
      const history = ctx.messages();
      let row = store.getPrefix(ctx.sessionID);
      if (!row || row.model !== model) {
        if (skip.has(ctx.agent)) return; // not build-class: live prompt and tools as today, frozen at the first build-class step
        const anchor = history[history.length - 1]?.info.id ?? '';
        row = buildRow({ sessionID: ctx.sessionID, system: req.system, tools: req.tools, model, agent: ctx.agent, anchor, now: Date.now() });
        store.setPrefix(row); // the freeze step sends exactly what it froze; it still persists the reminders below
      }
      if (flags.freezeTools) {
        const offered = new Set((JSON.parse(row.toolsJson) as ToolDef[]).map((t) => t.id));
        if (req.tools.some((t) => !offered.has(t.id))) {
          // a tool this session has not offered yet (the first agent had it hidden): the frozen set becomes the union, once (09 4.1)
          row = withTools(row, req.tools);
          store.setPrefix(row);
        }
      }

      const frozen = parseSystem(row.system);
      const live = parseSystem(req.system);
      const frozenIds = (JSON.parse(row.toolsJson) as ToolDef[]).map((t) => t.id);
      const liveIds = req.tools.map((t: LlmTool) => t.id);
      // what the model has been told: the markers it can still SEE (a compaction hides the messages that carried them)
      const known = knownState(frozen, overlayKey(frozen, []), filterCompacted(history), row.anchor);
      const items = deltas({
        agent: ctx.agent,
        frozen,
        live,
        known,
        frozenToolIds: flags.freezeTools ? frozenIds : liveIds,
        liveToolIds: liveIds,
        freezeDate: flags.freezeDate,
        instructionDrift: drift,
      });

      const patch: Partial<PrepareRequest> = {};
      if (flags.freezeSystem) patch.system = flags.freezeDate ? row.system : withDate(row.system, live.date || frozen.date);
      if (flags.freezeTools) patch.tools = frozenTools(row, req.tools);

      let messages = req.messages;
      const REMINDERS = reminderTexts();
      const reminders = trailingReminders(messages, REMINDERS);
      if (items.length > 0) {
        if (atTurnStart(history)) {
          const text = items.join('\n');
          const last = [...history].reverse().find((m) => m.info.role === 'user');
          if (last) {
            messages = insertBeforeReminders(messages, text, REMINDERS);
            persistPart(ctx, last.info.id, text);
          }
        } else {
          pending.set(ctx.sessionID, items);
        }
      }
      if (flags.persistReminders) {
        const last = [...history].reverse().find((m) => m.info.role === 'user');
        for (const text of new Set(reminders)) {
          const storedOnLast = last?.parts.some((p) => p.type === 'text' && p.synthetic === true && p.text === text) ?? false;
          const inMemory = reminders.filter((r) => r === text).length > (storedOnLast ? 1 : 0); // the loop re-adds it on the last user message every step
          if (persistedThisTurn(history, text)) {
            if (inMemory) messages = dropLastTrailing(messages, REMINDERS, text);
          } else if (last) persistPart(ctx, last.info.id, text);
        }
      }
      if (messages !== req.messages) patch.messages = messages;
      return patch;
    },

    postStep(ctx, step) {
      const items = pending.get(ctx.sessionID);
      if (!items) return;
      pending.delete(ctx.sessionID);
      // a turn that ends here keeps nothing pending: the next turn finds the same delta again and delivers it at its first step
      if (step.kind !== 'summary' && step.toolCalls.length > 0) ctx.append(items.join('\n'), { kind: 'prefix' });
    },
  });
};
