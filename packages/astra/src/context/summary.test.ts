import { describe, expect, it } from 'vitest';
import { EventBus, type BusEvent } from '../events/index.js';
import type { MessageInfo, MessageWithParts, UserMessage } from '../store/model.js';
import { createSessionSummary } from './summary.js';

const user: UserMessage = { id: 'msg_1', sessionID: 'ses_1', role: 'user', time: { created: 1 }, agent: 'build', model: { providerID: 'deepseek', modelID: 'm' } };
const history: MessageWithParts[] = [{ info: user, parts: [{ id: 'prt_1', sessionID: 'ses_1', messageID: 'msg_1', type: 'text', text: 'hi' }] }];

interface Setup {
  summary: ReturnType<typeof createSessionSummary>;
  log: string[];
  events: BusEvent[];
  updated: MessageInfo[];
}

function setup(messages: MessageWithParts[] = history, fail = false): Setup {
  const bus = new EventBus();
  const log: string[] = [];
  const events: BusEvent[] = [];
  const updated: MessageInfo[] = [];
  bus.subscribe((e) => {
    events.push(e);
    log.push(e.type);
  });
  const summary = createSessionSummary({
    bus,
    directory: '/app',
    messages: () => messages,
    sink: { updateMessage: (info) => void (updated.push(info), log.push('message.updated')), updatePart: () => undefined },
    setSessionSummary: (id, value) => {
      if (fail) throw new Error('db gone');
      log.push(`session.updated:${id}:${JSON.stringify(value)}`);
    },
  });
  return { summary, log, events, updated };
}

describe('SessionSummary.summarize', () => {
  it('sets the zero session summary, publishes an empty diff, then stamps the user message with empty diffs', async () => {
    const { summary, log, events, updated } = setup();
    await summary.summarize({ sessionID: 'ses_1', messageID: 'msg_1' });
    expect(log).toEqual(['session.updated:ses_1:{"additions":0,"deletions":0,"files":0}', 'session.diff', 'message.updated']);
    expect(events[0]).toMatchObject({ type: 'session.diff', properties: { sessionID: 'ses_1', diff: [] }, location: { directory: '/app' } });
    expect(updated).toEqual([{ ...user, summary: { diffs: [] } }]);
  });

  it('keeps title/body already on the summary', async () => {
    const { summary, updated } = setup([{ info: { ...user, summary: { title: 't', diffs: [1] } }, parts: [] }]);
    await summary.summarize({ sessionID: 'ses_1', messageID: 'msg_1' });
    expect(updated[0]).toMatchObject({ summary: { title: 't', diffs: [] } });
  });

  it('only touches the session when the message is not a user message of the session', async () => {
    const { summary, log } = setup([]);
    await summary.summarize({ sessionID: 'ses_1', messageID: 'msg_1' });
    expect(log).toEqual(['session.updated:ses_1:{"additions":0,"deletions":0,"files":0}', 'session.diff']);
    const other = setup();
    await other.summary.summarize({ sessionID: 'ses_1', messageID: 'msg_missing' });
    expect(other.updated).toEqual([]);
  });

  it('swallows failures like a forked side call', async () => {
    const { summary, log } = setup(history, true);
    await expect(summary.summarize({ sessionID: 'ses_1', messageID: 'msg_1' })).resolves.toBeUndefined();
    expect(log).toEqual([]);
  });
});
