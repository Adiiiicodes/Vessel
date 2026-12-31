/**
 * The workspace socket client.
 *
 * The source platform ran Socket.io; the Vessel hub is Go with
 * `coder/websocket` and speaks
 * plain WebSocket JSON frames — `{ v, event, payload, ts }`, one object per text
 * frame, per `docs/specs/socket-contract.md` § 1. This module is the whole of
 * that difference: it keeps Socket.io's *call shape* (`on` / `off` / `emit`,
 * `connected`, `id`) so the components that were written against it did not have
 * to be rewritten around a raw `onmessage` switch, and it supplies by hand the
 * three things Socket.io used to supply for free:
 *
 *   1. THE EVENT NAME — carried in the frame's `event` field, dispatched here.
 *   2. RECONNECTION — Socket.io's `reconnection*` options, reimplemented below
 *      with the same numbers the source used (10 attempts, 1 s → 5 s).
 *   3. LIFECYCLE EVENTS — `connect` / `connect_error` / `disconnect` are
 *      delivered through the same `on()` as wire events. They are LOCAL: they
 *      never appear on the wire and are not part of the contract.
 *
 * What it deliberately does NOT supply is ACK CALLBACKS. `socket.emit(ev, data,
 * cb)` has no equivalent on a raw socket, and the contract names a reply event
 * for each of the four places the source used one (§ 1 rule 5) — so callers
 * listen for `voice:participants` / `workspace:status` instead of passing a
 * callback. `emit()` takes exactly two arguments and there is nowhere to put a
 * third, which is the point: a silently-ignored callback would look like it
 * worked.
 *
 * Usage is unchanged from the source:
 *
 *   const socket = connectSocket(accessToken);
 *   socket.on(ServerEvents.WorkspaceJoined, (p) => …);
 *   socket.emit(ClientEvents.WorkspaceJoin, { workspaceId });
 *   disconnectSocket();
 */

import {
  CONTRACT_VERSION,
  ServerEvents,
  type ClientEventName,
  type ClientPayloads,
  type ServerEventName,
  type ServerPayloads,
  type SocketMessage,
} from '@vessel/contract';

import type { AiClientEventName, AiServerEventName } from './ai-events';
import { getToken } from './api-client';
import { WS_URL } from './constants';

// ── Event names this client accepts ──────────────────────────────────────────

/** Connection lifecycle. Local to this module — never sent or received. */
export type LifecycleEventName = 'connect' | 'connect_error' | 'disconnect';

/** Anything a caller can listen for. */
export type IncomingEventName =
  | ServerEventName
  | AiServerEventName
  | LifecycleEventName;

/** Anything a caller can send. */
export type OutgoingEventName = ClientEventName | AiClientEventName;

/**
 * The payload a handler receives. Contract events are fully typed; the AI
 * events (see `./ai-events`) are `unknown` because the contract does not
 * describe them and inventing a shape here would be a second, unchecked
 * contract.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export type IncomingPayload<E extends IncomingEventName> = E extends ServerEventName
  ? ServerPayloads[E]
  : E extends 'connect'
    ? void
    : E extends 'connect_error'
      ? { message: string }
      : E extends 'disconnect'
        ? { reason: string; code: number }
        : any;

export type OutgoingPayload<E extends OutgoingEventName> = E extends ClientEventName
  ? ClientPayloads[E]
  : any;
/* eslint-enable @typescript-eslint/no-explicit-any */

type AnyHandler = (payload: never) => void;

// ── Reconnection policy — the source's Socket.io numbers, kept ───────────────

const MAX_RECONNECT_ATTEMPTS = 10;
const RECONNECT_DELAY_MS = 1000;
const RECONNECT_DELAY_MAX_MS = 5000;

/** WebSocket close code for "protocol error" — used for an unknown `v`. */
const CLOSE_PROTOCOL_ERROR = 1002;
/** WebSocket close code for a deliberate, final close by this client. */
const CLOSE_NORMAL = 1000;

export class VesselSocket {
  private ws: WebSocket | null = null;
  private readonly listeners = new Map<string, Set<AnyHandler>>();
  /** Frames produced before the socket opened. Flushed in order on `connect`. */
  private readonly outbox: string[] = [];
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUs = false;
  private connectionId: string | null = null;

  constructor(private readonly url: string) {
    this.open();
  }

  /**
   * The hub's per-socket id, the replacement for Socket.io's `socket.id`. It is
   * assigned by the server and arrives in `workspace:joined`, so it is null
   * until the workspace has been joined — voice signalling addresses peers by
   * it and must not run before then.
   */
  get id(): string | null {
    return this.connectionId;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  on<E extends IncomingEventName>(
    event: E,
    handler: (payload: IncomingPayload<E>) => void,
  ): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler as AnyHandler);
    return this;
  }

  /** Drops one handler, or every handler for `event` when none is given. */
  off<E extends IncomingEventName>(
    event: E,
    handler?: (payload: IncomingPayload<E>) => void,
  ): this {
    if (!handler) {
      this.listeners.delete(event);
      return this;
    }
    const set = this.listeners.get(event);
    if (set) {
      set.delete(handler as AnyHandler);
      if (set.size === 0) this.listeners.delete(event);
    }
    return this;
  }

  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }

  /**
   * Send one frame. Frames produced while the socket is still opening are
   * queued rather than dropped — the project page emits `workspace:join`
   * immediately after `connectSocket()`, before the upgrade has completed.
   */
  emit<E extends OutgoingEventName>(event: E, payload: OutgoingPayload<E>): this {
    const frame: SocketMessage<OutgoingPayload<E>> = {
      v: CONTRACT_VERSION,
      event,
      payload,
      ts: Date.now(),
    };
    const text = JSON.stringify(frame);

    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(text);
    } else if (!this.closedByUs) {
      this.outbox.push(text);
    }
    return this;
  }

  /** Close for good. A socket closed this way never reconnects. */
  disconnect(): void {
    this.closedByUs = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.outbox.length = 0;
    this.ws?.close(CLOSE_NORMAL, 'client disconnect');
    this.ws = null;
    this.connectionId = null;
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private open(): void {
    // Re-read the token on every (re)connect: the one baked into the URL at
    // first connect expires, and the api-client may have refreshed it since.
    const fresh = getToken();
    const url = fresh
      ? this.url.replace(/([?&]token=)[^&]*/, `$1${encodeURIComponent(fresh)}`)
      : this.url;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempts = 0;
      while (this.outbox.length > 0) {
        const text = this.outbox.shift();
        if (text) ws.send(text);
      }
      this.dispatch('connect', undefined);
    };

    ws.onmessage = (event: MessageEvent<string>) => {
      this.receive(event.data);
    };

    ws.onerror = () => {
      // The browser deliberately withholds the reason for a failed WebSocket
      // handshake, so there is nothing more specific to report than this.
      this.dispatch('connect_error', { message: 'WebSocket connection failed' });
    };

    ws.onclose = (event: CloseEvent) => {
      this.ws = null;
      this.connectionId = null;
      this.dispatch('disconnect', {
        reason: event.reason || 'connection closed',
        code: event.code,
      });
      this.scheduleReconnect();
    };
  }

  private receive(data: string): void {
    let frame: SocketMessage;
    try {
      frame = JSON.parse(data) as SocketMessage;
    } catch {
      console.warn('[socket] dropped a frame that was not JSON');
      return;
    }

    // § 1 rule 2: an unknown `v` closes the connection. Parsing a v2 payload as
    // v1 is exactly the bug the version field exists to prevent, so this does
    // not fall back and does not reconnect.
    if (frame.v !== CONTRACT_VERSION) {
      console.error(
        `[socket] contract version ${String(frame.v)} is not ${CONTRACT_VERSION} — closing`,
      );
      this.closedByUs = true;
      this.ws?.close(CLOSE_PROTOCOL_ERROR, 'unsupported contract version');
      return;
    }

    // The hub assigns the connection id and delivers it exactly once, with the
    // rest of the initial state.
    if (frame.event === ServerEvents.WorkspaceJoined) {
      const payload = frame.payload as ServerPayloads['workspace:joined'];
      this.connectionId = payload.connectionId;
    }

    this.dispatch(frame.event, frame.payload);
  }

  private dispatch(event: string, payload: unknown): void {
    const set = this.listeners.get(event);
    if (!set) return;
    // Copied first: a handler that calls `off()` on itself — which the
    // one-shot file-content handler does — must not mutate the set being
    // iterated.
    for (const handler of [...set]) {
      try {
        (handler as (p: unknown) => void)(payload);
      } catch (err) {
        console.error(`[socket] handler for "${event}" threw:`, err);
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.closedByUs) return;
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.dispatch('connect_error', {
        message: `gave up after ${MAX_RECONNECT_ATTEMPTS} reconnection attempts`,
      });
      return;
    }

    this.reconnectAttempts += 1;
    const delay = Math.min(
      RECONNECT_DELAY_MS * this.reconnectAttempts,
      RECONNECT_DELAY_MAX_MS,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUs) this.open();
    }, delay);
  }
}

/**
 * The prop type components annotate their `socket` with. Named `Socket` because
 * that is what it replaces (`import type { Socket } from 'socket.io-client'`).
 */
export type Socket = VesselSocket;

let socket: VesselSocket | null = null;

/**
 * Open — or reuse — the singleton connection.
 *
 * The access token goes in the query string, not a header: the browser
 * WebSocket API cannot set request headers, so `?token=` is the only place a
 * credential can ride on the upgrade. The hub reads it there.
 */
export const connectSocket = (token: string): VesselSocket => {
  if (socket?.connected) return socket;
  if (socket) socket.disconnect();

  const separator = WS_URL.includes('?') ? '&' : '?';
  socket = new VesselSocket(`${WS_URL}${separator}token=${encodeURIComponent(token)}`);
  return socket;
};

export const getSocket = (): VesselSocket | null => socket;

export const disconnectSocket = (): void => {
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
};
