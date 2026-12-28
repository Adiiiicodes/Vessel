import type { EventBus } from '../events/index.js';
import type { MessageInfo, Part, Store } from '../store/index.js';

/** Persists a message or part and publishes `message.updated` / `message.part.updated`, like the old `Session.updateMessage/updatePart`. */
export interface MessageSink {
  updateMessage(info: MessageInfo): void | Promise<void>;
  updatePart(part: Part): void | Promise<void>;
}

/** The plain implementation: SQLite upsert, then the event, located in `directory`. */
export function createStoreSink(store: Store, bus: EventBus, directory: string): MessageSink {
  return {
    updateMessage(info) {
      store.upsertMessage(info);
      bus.publish(directory, 'message.updated', { sessionID: info.sessionID, info });
    },
    updatePart(part) {
      store.upsertPart(part);
      bus.publish(directory, 'message.part.updated', { sessionID: part.sessionID, part, time: Date.now() });
    },
  };
}
