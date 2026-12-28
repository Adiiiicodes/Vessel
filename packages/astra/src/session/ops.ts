// Persist-then-publish helpers shared by the prompt, the loop and the processor. Every write goes to the store first
// and is then announced on the bus located in the session's directory. Payloads are snapshots (JSON round trip):
// callers keep mutating the same message object while the SSE writer may serialise later.
import type { EventBus, FileWritingProps } from '../events/index.js';
import type {
  AssistantMessage,
  MessageInfo,
  MessageWithParts,
  Part,
  SessionInfo,
  Store,
  UserMessage,
} from '../store/index.js';

const snapshot = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export class SessionOps {
  /** `astra.file.writing` sequence per session: a processor lives for one step, the counter for the session */
  private readonly fileWritingSeq = new Map<string, number>();

  constructor(
    readonly store: Store,
    readonly bus: EventBus,
    readonly directory: string,
  ) {}

  updateMessage<T extends MessageInfo>(info: T): T {
    this.store.upsertMessage(info);
    this.bus.publish(this.directory, 'message.updated', { sessionID: info.sessionID, info: snapshot(info) });
    return info;
  }

  updatePart<T extends Part>(part: T): T {
    this.store.upsertPart(part);
    this.bus.publish(this.directory, 'message.part.updated', { sessionID: part.sessionID, part: snapshot(part), time: Date.now() });
    return part;
  }

  /** Streaming delta: published only, the finished part is persisted by the caller. */
  updatePartDelta(input: { sessionID: string; messageID: string; partID: string; field: string; delta: string }): void {
    this.bus.publish(this.directory, 'message.part.delta', input);
  }

  /** Live code frame (flag `sse.toolInputDeltas`): published only, never persisted; `seq` is assigned here. */
  publishFileWriting(frame: Omit<FileWritingProps, 'seq'>): void {
    const seq = (this.fileWritingSeq.get(frame.sessionID) ?? 0) + 1;
    this.fileWritingSeq.set(frame.sessionID, seq);
    this.bus.publish(this.directory, 'astra.file.writing', { ...frame, seq });
  }

  getPart(sessionID: string, messageID: string, partID: string): Part | undefined {
    return this.store.getMessage(sessionID, messageID)?.parts.find((part) => part.id === partID);
  }

  publishSession(info: SessionInfo): SessionInfo {
    this.bus.publish(this.directory, 'session.updated', { sessionID: info.id, info: snapshot(info) });
    return info;
  }

  /** Session patch + `session.updated` (the old `Session.patch`). */
  patchSession(sessionID: string, patch: Parameters<Store['patchSession']>[1]): SessionInfo {
    return this.publishSession(this.store.patchSession(sessionID, patch));
  }

  publishError(sessionID: string, error: NonNullable<AssistantMessage['error']>): void {
    this.bus.publish(this.directory, 'session.error', { sessionID, error: snapshot(error) });
  }

  /** `SessionSummary`: stores the (always empty) change summary and announces it with `session.updated`. */
  setSessionSummary(sessionID: string): void {
    this.patchSession(sessionID, { summary: { additions: 0, deletions: 0, files: 0 } });
  }
}

/** Newest-first search over the stored session (ascending ids). */
export function findLast<T>(items: T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (predicate(items[i] as T)) return items[i];
  return undefined;
}

/** The last non-user message, else the newest message (the old `lastAssistant`). */
export function lastAssistantOf(messages: MessageWithParts[]): MessageWithParts | undefined {
  return findLast(messages, (m) => m.info.role !== 'user') ?? messages[messages.length - 1];
}

/** `MessageV2.latest`: newest user and assistant, newest finished assistant, pending compaction/subtask tasks. */
export function latest(messages: MessageWithParts[]): {
  user: UserMessage | undefined;
  assistant: AssistantMessage | undefined;
  finished: AssistantMessage | undefined;
  tasks: Part[];
} {
  let user: UserMessage | undefined;
  let assistant: AssistantMessage | undefined;
  let finished: AssistantMessage | undefined;
  for (const { info } of messages) {
    if (info.role === 'user' && (!user || info.id > user.id)) user = info;
    if (info.role === 'assistant' && (!assistant || info.id > assistant.id)) assistant = info;
    if (info.role === 'assistant' && info.finish && (!finished || info.id > finished.id)) finished = info;
  }
  const tasks = messages.flatMap((m) =>
    finished && m.info.id <= finished.id ? [] : m.parts.filter((p) => p.type === 'compaction' || p.type === 'subtask'),
  );
  return { user, assistant, finished, tasks };
}

/** Parts that `cleanup` left behind as interrupted tool calls are not pending work. */
export const isOrphanedInterruptedTool = (part: Part): boolean =>
  part.type === 'tool' && part.state.status === 'error' && part.state.metadata?.['interrupted'] === true;
