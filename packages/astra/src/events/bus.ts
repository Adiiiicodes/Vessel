import { newEventId } from '../ids/index.js';
import { EPHEMERAL_EVENTS, toWire, type BusEvent, type EventProperties, type EventType } from './types.js';

export type Listener = (event: BusEvent) => void;

/** One replayable frame: the event id and its wire JSON, serialised at publish time (the event's parts may be mutated later). */
export interface RingFrame {
  id: string;
  type: string;
  data: string;
}

/**
 * In-process event bus. No replay by default: a listener only sees events published after it subscribed.
 * `setReplay(n)` (flag `sse.replayEvents`) additionally keeps the last `n` located events per directory so an SSE
 * client that dropped can resume with `replaySince`.
 * Delivery is synchronous and in publish order; a throwing listener never affects other listeners
 * or the publisher.
 */
export class EventBus {
  private readonly listeners = new Set<Listener>();
  private ringSize = 0;
  private readonly rings = new Map<string, RingFrame[]>();

  /** 0 = off (and drops anything buffered). Rings are kept per directory, also after the instance is disposed. */
  setReplay(size: number): void {
    this.ringSize = Math.max(0, Math.floor(size));
    if (this.ringSize === 0) this.rings.clear();
  }

  /**
   * Frames of `directory` published after `lastId`, oldest first; `undefined` when `lastId` is not in the ring
   * (fell out, unknown, or replay is off): the caller cannot prove nothing was lost.
   */
  replaySince(directory: string, lastId: string): RingFrame[] | undefined {
    const ring = this.rings.get(directory);
    const at = ring ? ring.findIndex((frame) => frame.id === lastId) : -1;
    return ring && at >= 0 ? ring.slice(at + 1) : undefined;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get size(): number {
    return this.listeners.size;
  }

  /** Publish an event located in `directory` (the directory instance it belongs to). */
  publish<T extends EventType>(directory: string, type: T, properties: EventProperties[T]): BusEvent<T> {
    const event: BusEvent<T> = { id: newEventId(), type, properties, location: { directory } };
    this.emit(event);
    return event;
  }

  /** Low-level: deliver a prebuilt envelope. A locationless event is dropped by SSE (matches the old harness). */
  emit(event: BusEvent): void {
    const directory = event.location?.directory;
    // ephemeral frames (about 25/s while a file streams) would evict the real events from the ring and turn every reconnect into a gap
    if (this.ringSize > 0 && directory !== undefined && !EPHEMERAL_EVENTS.has(event.type)) {
      let ring = this.rings.get(directory);
      if (!ring) this.rings.set(directory, (ring = []));
      ring.push({ id: event.id, type: event.type, data: JSON.stringify(toWire(event)) });
      // ponytail: shift is O(n) on a 20k ring; swap for a circular buffer if publish rate ever shows up in a profile
      if (ring.length > this.ringSize) ring.shift();
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // a faulty subscriber must not break publishers
      }
    }
  }
}
