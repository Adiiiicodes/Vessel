/**
 * The socket client's framing.
 *
 * Socket.io used to put the event name on the wire for us. It does not any
 * more: `emit` has to write `{ v, event, payload, ts }` and `on` has to read it
 * back out of exactly that shape, and nothing else in the app can tell the
 * difference between "the hub sent nothing" and "we framed it wrong". Hence a
 * fake WebSocket rather than a real one — what is under test is the bytes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONTRACT_VERSION, ClientEvents, ServerEvents } from '@vessel/contract';

/** Records what was sent and lets a test push frames back. */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: FakeWebSocket | null = null;

  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  closedWith: { code: number; reason: string } | null = null;

  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.last = this;
  }

  send(text: string): void {
    this.sent.push(text);
  }

  close(code: number, reason: string): void {
    this.closedWith = { code, reason };
    this.readyState = FakeWebSocket.CLOSED;
  }

  /** Complete the handshake. */
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  /** Deliver a text frame. */
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

type SocketModule = typeof import('./socket');

async function freshSocketModule(): Promise<SocketModule> {
  vi.resetModules();
  return import('./socket');
}

beforeEach(() => {
  FakeWebSocket.last = null;
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('connectSocket', () => {
  it('carries the access token in the query string', async () => {
    const { connectSocket, disconnectSocket } = await freshSocketModule();
    connectSocket('a token/with symbols');
    expect(FakeWebSocket.last?.url).toContain('token=a%20token%2Fwith%20symbols');
    disconnectSocket();
  });
});

describe('frame round trip', () => {
  it('emits { v, event, payload, ts } and dispatches an incoming frame by name', async () => {
    const { connectSocket, disconnectSocket } = await freshSocketModule();
    const socket = connectSocket('t');
    const ws = FakeWebSocket.last!;
    ws.open();

    socket.emit(ClientEvents.CommandRun, { commandId: 'c1', command: 'ls -la' });

    expect(ws.sent).toHaveLength(1);
    const frame = JSON.parse(ws.sent[0]);
    expect(frame.v).toBe(CONTRACT_VERSION);
    expect(frame.event).toBe('command:run');
    expect(frame.payload).toEqual({ commandId: 'c1', command: 'ls -la' });
    expect(typeof frame.ts).toBe('number');

    const received: unknown[] = [];
    socket.on(ServerEvents.CommandResult, (p) => received.push(p));
    const payload = {
      commandId: 'c1',
      command: 'ls -la',
      exitCode: 127,
      stdout: '',
      stderr: 'not found',
      cwd: '/workspace',
      durationMs: 4,
    };
    ws.deliver({ v: CONTRACT_VERSION, event: 'command:result', payload, ts: 1 });

    expect(received).toEqual([payload]);
    disconnectSocket();
  });

  it('queues frames produced before the handshake and flushes them in order', async () => {
    const { connectSocket, disconnectSocket } = await freshSocketModule();
    const socket = connectSocket('t');
    const ws = FakeWebSocket.last!;

    // The project page emits workspace:join immediately after connectSocket(),
    // while the upgrade is still in flight. Dropping it means never joining.
    socket.emit(ClientEvents.WorkspaceJoin, { workspaceId: 'w1' });
    socket.emit(ClientEvents.FileOpen, { path: 'a.ts' });
    expect(ws.sent).toHaveLength(0);

    ws.open();

    expect(ws.sent.map((t) => JSON.parse(t).event)).toEqual([
      'workspace:join',
      'file:open',
    ]);
    disconnectSocket();
  });

  it('takes the connection id off workspace:joined', async () => {
    const { connectSocket, disconnectSocket } = await freshSocketModule();
    const socket = connectSocket('t');
    const ws = FakeWebSocket.last!;
    ws.open();

    expect(socket.id).toBeNull();
    ws.deliver({
      v: CONTRACT_VERSION,
      event: 'workspace:joined',
      payload: {
        workspaceId: 'w1',
        connectionId: 'conn-7',
        presence: [],
        locks: [],
        notepad: { content: '', version: 0 },
        state: 'running',
      },
      ts: 1,
    });
    expect(socket.id).toBe('conn-7');
    disconnectSocket();
  });

  it('closes on an unknown contract version instead of guessing', async () => {
    const { connectSocket } = await freshSocketModule();
    const socket = connectSocket('t');
    const ws = FakeWebSocket.last!;
    ws.open();

    const seen: unknown[] = [];
    socket.on(ServerEvents.CommandResult, (p) => seen.push(p));
    ws.deliver({ v: CONTRACT_VERSION + 1, event: 'command:result', payload: {}, ts: 1 });

    expect(seen).toHaveLength(0);
    expect(ws.closedWith?.code).toBe(1002);
  });

  it('off() detaches one handler and leaves the others attached', async () => {
    const { connectSocket, disconnectSocket } = await freshSocketModule();
    const socket = connectSocket('t');
    const ws = FakeWebSocket.last!;
    ws.open();

    const a = vi.fn();
    const b = vi.fn();
    socket.on(ServerEvents.Error, a);
    socket.on(ServerEvents.Error, b);
    socket.off(ServerEvents.Error, a);

    ws.deliver({
      v: CONTRACT_VERSION,
      event: 'error',
      payload: { code: 'BOOM', message: 'boom' },
      ts: 1,
    });

    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    disconnectSocket();
  });
});
