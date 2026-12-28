// `SessionSummary.summarize` (02 section 6.3). Snapshots are dropped, so the diff is always empty, but the side call
// is still observable on the wire (golden `bash/events.jsonl`): `session.updated` with
// `summary:{additions:0,deletions:0,files:0}`, then `session.diff {diff:[]}`, then `message.updated` for the user
// message with `summary:{diffs:[]}`. The loop forks it on step 1 and from every finish-step, ignoring failures.
import type { EventBus } from '../events/index.js';
import type { MessageWithParts } from '../store/model.js';
import type { MessageSink } from './sink.js';

export interface SessionSummaryDeps {
  sink: MessageSink;
  bus: EventBus;
  directory: string;
  /** every message of the session with parts, oldest first (`store.listMessages`) */
  messages(sessionID: string): MessageWithParts[];
  /**
   * Stores `session.summary` and publishes `session.updated` with it, bumping `time.updated`. The store has no
   * `summary` column yet: the session layer owns this (SessionInfo needs an optional `summary`).
   */
  setSessionSummary(sessionID: string, summary: { additions: number; deletions: number; files: number }): void | Promise<void>;
}

export function createSessionSummary(deps: SessionSummaryDeps): { summarize(input: { sessionID: string; messageID: string }): Promise<void> } {
  return {
    async summarize(input) {
      try {
        await deps.setSessionSummary(input.sessionID, { additions: 0, deletions: 0, files: 0 });
        deps.bus.publish(deps.directory, 'session.diff', { sessionID: input.sessionID, diff: [] });
        const all = deps.messages(input.sessionID);
        if (!all.length) return;
        const target = all.find((m) => m.info.id === input.messageID);
        if (!target || target.info.role !== 'user') return;
        // no snapshot parts exist, so the computed diff is always empty
        await deps.sink.updateMessage({ ...target.info, summary: { ...target.info.summary, diffs: [] } });
      } catch {
        // a forked side call: failures are ignored like `Effect.ignore`
      }
    },
  };
}
