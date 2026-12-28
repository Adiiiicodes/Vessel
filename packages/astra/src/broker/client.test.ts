import { describe, expect, it } from 'vitest';
import { BrokerError, brokerConfigured, callBroker, type BrokerOptions } from './client.js';

const ENV = { ASTRA_BROKER_URL: 'http://host.docker.internal:3000/internal/astra-broker/', ASTRA_BROKER_TOKEN: 'cid.s3cret-token' };
const ok = (result: unknown): Response => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
const fail = (status: number, message: string, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ ok: false, error: { code: 'x', message } }), { status, headers });

interface Seen {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: string;
}

/** a scripted fetch: each call takes the next entry (a Response, or a function for custom behaviour) */
function script(...entries: (Response | ((init: RequestInit) => Promise<Response>))[]): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  let i = 0;
  const impl = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    seen.push({ url: String(input), method: init.method, headers: init.headers as Record<string, string>, body: String(init.body) });
    const entry = entries[Math.min(i++, entries.length - 1)];
    if (!entry) throw new Error('no script');
    return typeof entry === 'function' ? entry(init) : entry.clone();
  };
  return { fetch: impl as typeof fetch, seen };
}

const delays: number[] = [];
const base = (s: ReturnType<typeof script>, extra: BrokerOptions = {}): BrokerOptions => ({
  env: ENV,
  fetch: s.fetch,
  sleep: (ms) => {
    delays.push(ms);
    return Promise.resolve();
  },
  ...extra,
});

const failure = async (promise: Promise<unknown>): Promise<BrokerError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BrokerError);
    return error as BrokerError;
  }
  throw new Error('expected a BrokerError');
};

describe('callBroker', () => {
  it('POSTs the payload as JSON to <base>/<op> with the bearer token and returns the result', async () => {
    const s = script(ok({ hits: [1, 2] }));
    await expect(callBroker('websearch', { query: 'q' }, base(s))).resolves.toEqual({ hits: [1, 2] });
    expect(s.seen).toEqual([
      {
        url: 'http://host.docker.internal:3000/internal/astra-broker/websearch',
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer cid.s3cret-token' },
        body: '{"query":"q"}',
      },
    ]);
  });

  it('is not configured without both variables, and rejects a malformed op, without calling the network', async () => {
    const s = script(ok(1));
    expect((await failure(callBroker('websearch', {}, base(s, { env: { ASTRA_BROKER_URL: ENV.ASTRA_BROKER_URL } })))).code).toBe('not_configured');
    expect((await failure(callBroker('../etc', {}, base(s)))).code).toBe('bad_request');
    expect(s.seen).toHaveLength(0);
    expect(brokerConfigured(ENV)).toBe(true);
    expect(brokerConfigured({})).toBe(false);
  });

  it('maps final statuses to typed errors with the host message, and does not retry them', async () => {
    for (const [status, code] of [[400, 'bad_request'], [401, 'unauthorized'], [404, 'not_found'], [501, 'not_implemented'], [500, 'upstream']] as const) {
      const s = script(fail(status, 'nope'));
      const error = await failure(callBroker('websearch', {}, base(s)));
      expect(error.code).toBe(code);
      expect(error.message).toBe(`Broker websearch failed (${code}): nope`);
      expect(s.seen).toHaveLength(1);
    }
  });

  it('retries 502/503/429 and network errors a bounded number of times with doubling backoff, honouring Retry-After', async () => {
    delays.length = 0;
    const s = script(fail(503, 'down'), fail(429, 'slow', { 'retry-after': '2' }), ok('fine'));
    await expect(callBroker('webfetch', {}, base(s))).resolves.toBe('fine');
    expect(delays).toEqual([250, 2000]);
    expect(s.seen).toHaveLength(3);

    delays.length = 0;
    const down = script(fail(502, 'bad gateway'));
    const error = await failure(callBroker('webfetch', {}, base(down)));
    expect(error.code).toBe('upstream');
    expect(down.seen).toHaveLength(3); // 1 + 2 retries
    expect(delays).toEqual([250, 500]);

    const refused = script(() => Promise.reject(new TypeError('fetch failed: connect ECONNREFUSED http://secret-host')));
    const net = await failure(callBroker('webfetch', {}, base(refused, { retries: 1 })));
    expect(net.code).toBe('network');
    expect(refused.seen).toHaveLength(2);
    expect(net.message).not.toContain('secret-host');
  });

  it('times out per attempt (then retries) and reports a timeout', async () => {
    const hang = (init: RequestInit): Promise<Response> => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    const s = script(hang);
    const error = await failure(callBroker('websearch', {}, base(s, { timeoutMs: 20, retries: 1 })));
    expect(error.code).toBe('timeout');
    expect(s.seen).toHaveLength(2);
  });

  it('stops at once when the caller aborts: no further attempt, typed aborted', async () => {
    const controller = new AbortController();
    const hang = (init: RequestInit): Promise<Response> => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    const s = script(hang);
    const pending = failure(callBroker('websearch', {}, base(s, { signal: controller.signal })));
    controller.abort();
    expect((await pending).code).toBe('aborted');
    expect(s.seen).toHaveLength(1);
    expect((await failure(callBroker('websearch', {}, base(s, { signal: controller.signal })))).code).toBe('aborted');
    expect(s.seen).toHaveLength(1);
  });

  it('caps the response size by Content-Length and by bytes actually read', async () => {
    const declared = new Response('x'.repeat(10), { status: 200, headers: { 'content-length': '5000' } });
    expect((await failure(callBroker('webfetch', {}, base(script(() => Promise.resolve(declared)), { maxResponseBytes: 100 })))).code).toBe('too_large');

    const encoder = new TextEncoder();
    let pulled = 0;
    const endless = new Response(
      new ReadableStream({
        pull(controller) {
          pulled++;
          controller.enqueue(encoder.encode('y'.repeat(60)));
        },
      }),
      { status: 200 },
    );
    const s = script(() => Promise.resolve(endless));
    expect((await failure(callBroker('webfetch', {}, base(s, { maxResponseBytes: 100 })))).code).toBe('too_large');
    expect(pulled).toBeLessThan(10); // the stream was cancelled, not drained
    expect(s.seen).toHaveLength(1);
  });

  it('a non-JSON or result-less answer is a bad_response; a proxy error page is never echoed', async () => {
    const answer = (response: Response): Promise<BrokerError> => failure(callBroker('websearch', {}, base(script(response))));
    expect((await answer(new Response('<html>oops</html>', { status: 200 }))).code).toBe('bad_response');
    expect((await answer(new Response('{"ok":false}', { status: 200 }))).code).toBe('bad_response');
    expect((await answer(new Response('<html>secret proxy page</html>', { status: 418 }))).message).toBe('Broker websearch failed (upstream): HTTP 418');
  });

  it('never puts the token in an error message', async () => {
    for (const entry of [fail(401, 'bad'), fail(500, 'x'), new Response('nope', { status: 200 })]) {
      const error = await failure(callBroker('websearch', {}, base(script(entry), { retries: 0 })));
      expect(error.message).not.toContain('s3cret');
      expect(JSON.stringify(error)).not.toContain('s3cret');
    }
  });
});
