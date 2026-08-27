/**
 * A stand-in for the workspace socket, for component tests.
 *
 * It keeps the one behaviour those tests are actually about — a registry of
 * handlers keyed by event name, which `dispatch()` fires — and none of the
 * transport. `handlerCount` is what makes "the listener attached" and "it
 * attached exactly once" separately checkable, which is the difference between
 * the two defects this fixture was written for (T079 defects 1 and 2).
 */
import type { Socket } from '@/lib/socket';

export interface FakeSocket {
  /** Pass this where a real socket goes. */
  socket: Socket;
  /** Frames the component sent. */
  emitted: Array<{ event: string; payload: unknown }>;
  /** Deliver a server frame to every handler registered for it. */
  dispatch(event: string, payload: unknown): void;
  /** How many handlers are attached for an event right now. */
  handlerCount(event: string): number;
}

export function createFakeSocket({ connected = true } = {}): FakeSocket {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const emitted: Array<{ event: string; payload: unknown }> = [];

  const socket = {
    connected,
    id: 'fake-connection',
    on(event: string, handler: (payload: unknown) => void) {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler);
      return socket;
    },
    off(event: string, handler?: (payload: unknown) => void) {
      if (!handler) {
        handlers.delete(event);
        return socket;
      }
      const set = handlers.get(event);
      if (set) {
        set.delete(handler);
        if (set.size === 0) handlers.delete(event);
      }
      return socket;
    },
    emit(event: string, payload: unknown) {
      emitted.push({ event, payload });
      return socket;
    },
    removeAllListeners() {
      handlers.clear();
      return socket;
    },
    disconnect() {},
  };

  return {
    // VesselSocket has private fields, so nothing can match it structurally.
    socket: socket as unknown as Socket,
    emitted,
    dispatch(event, payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
    handlerCount(event) {
      return handlers.get(event)?.size ?? 0;
    },
  };
}
