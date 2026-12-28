import { describe, expect, it } from 'vitest';
import { EventBus } from './index.js';

describe('EventBus', () => {
  it('delivers envelope {id,type,properties} with a location to subscribers', () => {
    const bus = new EventBus();
    const seen: unknown[] = [];
    bus.subscribe((e) => seen.push(e));
    const ev = bus.publish('/app', 'session.idle', { sessionID: 'ses_1' });
    expect(seen).toEqual([ev]);
    expect(ev.id).toMatch(/^evt_/);
    expect(ev.location).toEqual({ directory: '/app' });
    expect(ev.properties).toEqual({ sessionID: 'ses_1' });
  });

  it('does not replay to late subscribers and supports unsubscribe', () => {
    const bus = new EventBus();
    bus.publish('/app', 'session.idle', { sessionID: 'a' });
    const seen: string[] = [];
    const off = bus.subscribe((e) => seen.push(e.type));
    bus.publish('/app', 'session.compacted', { sessionID: 'a' });
    off();
    bus.publish('/app', 'session.idle', { sessionID: 'a' });
    expect(seen).toEqual(['session.compacted']);
    expect(bus.size).toBe(0);
  });

  it('isolates faulty listeners and keeps publish order', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe((e) => seen.push(e.type));
    bus.publish('/d', 'session.idle', { sessionID: 'a' });
    bus.publish('/d', 'file.edited', { file: '/d/x' });
    expect(seen).toEqual(['session.idle', 'file.edited']);
  });

  it('keeps astra.file.writing out of the replay ring but still delivers it live', () => {
    const bus = new EventBus();
    bus.setReplay(3);
    const seen: string[] = [];
    bus.subscribe((e) => seen.push(e.type));
    const first = bus.publish('/d', 'session.idle', { sessionID: 'a' });
    for (let seq = 1; seq <= 10; seq++) {
      bus.publish('/d', 'astra.file.writing', { sessionID: 'a', callID: 'c', tool: 'write', index: 0, phase: 'delta', seq, field: 'content', offset: 0, text: 'x' });
    }
    const last = bus.publish('/d', 'session.compacted', { sessionID: 'a' });
    expect(seen.filter((t) => t === 'astra.file.writing')).toHaveLength(10);
    // ten frames did not push `first` out of a ring of 3
    expect(bus.replaySince('/d', first.id)?.map((f) => f.id)).toEqual([last.id]);
  });
});
