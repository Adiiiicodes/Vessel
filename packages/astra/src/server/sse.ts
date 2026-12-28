import type { FastifyReply } from 'fastify';
import { newEventId } from '../ids/index.js';
import { EPHEMERAL_EVENTS, toWire, type BusEvent } from '../events/index.js';
import type { ServerContext } from './context.js';
import type { Instance } from './instance.js';

/** Frame format captured from the old harness (07 section 5): `data: <json>\n\n`, no `event:` line. */
export function frame(event: { id: string; type: string; properties: unknown }): string {
  return `data: ${JSON.stringify(toWire(event))}\n\n`;
}

/** With `sse.replayEvents` on, a bus frame also carries its id so the client can resume with `Last-Event-ID`. */
const frameWithId = (id: string, data: string): string => `id: ${id}
data: ${data}

`;

/** Live `GET /event` connections, so a server shutdown can end them instead of hanging on them. */
export class StreamSet {
  private readonly ends = new Set<() => void>();
  add(end: () => void): () => void {
    this.ends.add(end);
    return () => this.ends.delete(end);
  }
  endAll(): void {
    for (const end of [...this.ends]) end();
  }
}

/**
 * Serve `GET /event` for one directory instance: `server.connected` first, then bus events located in this
 * directory (locationless events are dropped), `server.heartbeat` every period, and the stream ends right
 * after `server.instance.disposed`. No replay: the listener is registered before the first byte is written.
 *
 * With `sse.replayEvents` > 0: bus frames get an `id:` line (`server.connected` and `server.heartbeat` do not: they are
 * per connection and not in the ring, so they must not move the client's last id). A client that reconnects with
 * `lastEventId` is answered `server.connected {resumed:true, from}` then every ring frame after it, once, in order, then
 * live frames; an id that is not in the ring is answered `server.connected {resumed:false, gap:true}` and nothing is
 * replayed (the client resynchronises from `GET /session/:id/message`). Replay and live subscription happen in the same
 * tick, so no frame is lost or doubled at the join.
 */
export function openEventStream(
  ctx: ServerContext,
  streams: StreamSet,
  instance: Instance,
  reply: FastifyReply,
  lastEventId?: string,
): void {
  const replay = ctx.features.sse.replayEvents > 0;
  const raw = reply.raw;
  void reply.hijack();
  let closed = false;
  const cleanup: (() => void)[] = [];

  const end = (): void => {
    if (closed) return;
    closed = true;
    for (const fn of cleanup.splice(0)) fn();
    raw.end();
  };
  const write = (text: string): void => {
    if (!closed) raw.write(text);
  };

  const deliver = (event: BusEvent): void => {
    if (event.location?.directory !== instance.directory) return;
    write(replay && !EPHEMERAL_EVENTS.has(event.type) ? frameWithId(event.id, JSON.stringify(toWire(event))) : frame(event));
    if (event.type === 'server.instance.disposed') end();
  };

  raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });
  const missed = replay && lastEventId ? ctx.bus.replaySince(instance.directory, lastEventId) : undefined;
  const connected = !(replay && lastEventId) ? {} : missed ? { resumed: true, from: lastEventId } : { resumed: false, gap: true };
  write(frame({ id: newEventId(), type: 'server.connected', properties: connected }));
  for (const missedFrame of missed ?? []) {
    write(frameWithId(missedFrame.id, missedFrame.data));
    if (missedFrame.type === 'server.instance.disposed') return end(); // the old instance died while the client was away
  }
  cleanup.push(ctx.bus.subscribe(deliver));

  const timer = setInterval(() => write(frame({ id: newEventId(), type: 'server.heartbeat', properties: {} })), ctx.heartbeatMs);
  cleanup.push(() => clearInterval(timer));
  cleanup.push(streams.add(end));
  raw.on('close', end);
}
