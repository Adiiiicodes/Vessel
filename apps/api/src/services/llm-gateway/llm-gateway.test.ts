import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import routeGuardPlugin from '../../plugins/route-guard.js';
import { agentLlmGatewayRoutes, productionAdmission } from './llm-gateway.routes.js';
import { llmGatewayBase, llmGatewayToken, verifyLlmGatewayToken } from './token.js';

const SECRET = 'test-internal-secret';
const REAL_KEY = 'sk-or-REAL-platform-key';

describe('gateway token', () => {
  it('verifies for the container it was minted for, and names it', () => {
    expect(verifyLlmGatewayToken(llmGatewayToken('ctr-a', SECRET)!, SECRET)).toBe('ctr-a');
  });

  it("refuses container A's signature presented as container B", () => {
    const a = llmGatewayToken('ctr-a', SECRET)!;
    expect(verifyLlmGatewayToken(`ctr-b.${a.split('.')[1]!}`, SECRET)).toBeNull();
  });

  it('refuses a truncated token, a bare id, and a token under another secret', () => {
    const a = llmGatewayToken('ctr-a', SECRET)!;
    expect(verifyLlmGatewayToken(a.slice(0, -1), SECRET)).toBeNull();
    expect(verifyLlmGatewayToken('ctr-a', SECRET)).toBeNull();
    expect(verifyLlmGatewayToken('ctr-a.', SECRET)).toBeNull();
    expect(verifyLlmGatewayToken(a, 'other-secret')).toBeNull();
  });

  it('is off without a secret', () => {
    expect(llmGatewayToken('ctr-a', '')).toBeNull();
    expect(verifyLlmGatewayToken('ctr-a.abc', '')).toBeNull();
  });

  // The hub and every agent client hold the agent password; it must not double
  // as a model credential.
  it('is not the agent password', async () => {
    const { agentPassword } = await import('../../utils/agent-auth.util.js');
    expect(llmGatewayToken('ctr-a', SECRET)).not.toContain(agentPassword('ctr-a', SECRET)!);
  });

  it('gives a base URL only when a token could be honoured', () => {
    const on = {
      agent: { llmGatewayEnabled: true, llmGatewayUrl: 'http://api:3000/' },
      internal: { sharedSecret: SECRET },
      docker: { publishHostPorts: false },
    };
    expect(llmGatewayBase(on)).toBe('http://api:3000/internal/agent-llm');
    expect(llmGatewayBase({ ...on, agent: { ...on.agent, llmGatewayEnabled: false } })).toBeNull();
    expect(llmGatewayBase({ ...on, internal: { sharedSecret: '' } })).toBeNull();
    expect(llmGatewayBase({ ...on, docker: { publishHostPorts: true } })).toBeNull();
    expect(llmGatewayBase({ ...on, agent: { ...on.agent, llmGatewayUrl: 'not a url' } })).toBeNull();
  });

  // A default URL the sandbox cannot reach (API on the host, or a firewall that
  // only opens Squid) is not an error: the harness retries a refused connection
  // without limit and the turn spins. So the URL has to be set on purpose.
  it('is not used unless a gateway URL is configured', async () => {
    const { agentEnvSchema } = await import('../../config/env/agent.js');
    const unset = agentEnvSchema.VESSEL_AGENT_LLM_GATEWAY_URL.default as string;
    expect(unset).toBe('');
    expect(
      llmGatewayBase({ agent: { llmGatewayEnabled: true, llmGatewayUrl: unset }, internal: { sharedSecret: SECRET }, docker: { publishHostPorts: false } }),
    ).toBeNull();
  });
});

// ── the route, over real sockets: the peer check and streaming are the point ──

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
  closedEarly: boolean;
}

interface Rig {
  url: string;
  seen: Seen[];
  /** let the fake provider send its second chunk and finish */
  release: () => void;
  upstreamFinished: () => boolean;
  close: () => Promise<void>;
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const AGENT = {
  model: 'openrouter/deepseek/deepseek-v4-pro',
  smallModel: 'openrouter/deepseek/deepseek-v4-flash',
  plannerModel: '',
  safetyClassifierModel: '',
};

async function makeRig(
  opts: {
    lookup?: (id: string) => Promise<string | null>;
    hasOpenRun?: (id: string) => Promise<boolean>;
    llmRoute?: string;
    apiKey?: string;
    maxInFlight?: number;
    maxPerMinute?: number;
  } = {},
): Promise<Rig> {
  const seen: Seen[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let finished = false;
  const upstream = http.createServer((req, res) => {
    const entry: Seen = { method: req.method, url: req.url, headers: req.headers, body: '', closedEarly: false };
    seen.push(entry);
    res.on('close', () => (entry.closedEarly = !res.writableFinished));
    req.on('data', (c: Buffer) => (entry.body += c.toString()));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'provider=session' });
      res.write('data: one\n\n');
      void gate.then(() => {
        finished = true;
        res.end('data: two\n\n');
      });
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));

  const app: FastifyInstance = Fastify();
  app.decorate('config', {
    internal: { sharedSecret: SECRET },
    llmRoute: opts.llmRoute ?? 'openrouter',
    openrouter: { apiKey: opts.apiKey ?? REAL_KEY },
    docker: { publishHostPorts: false },
    agent: AGENT,
  } as never);
  // The real deny-by-default guard, with an `authenticate` that refuses everyone:
  // the gateway must be reachable without a user token and only because of its
  // own checks.
  await app.register(
    fp(
      async (f) => {
        f.decorate('authenticate', async () => {
          throw Object.assign(new Error('jwt required'), { statusCode: 418 });
        });
      },
      { name: 'auth' },
    ),
  );
  await app.register(routeGuardPlugin);
  await app.register(agentLlmGatewayRoutes, {
    lookup: opts.lookup ?? (async (id: string) => (id === 'ctr-a' ? '127.0.0.1' : null)),
    hasOpenRun: opts.hasOpenRun ?? (async () => true),
    ...(opts.maxInFlight === undefined ? {} : { maxInFlight: opts.maxInFlight }),
    ...(opts.maxPerMinute === undefined ? {} : { maxPerMinute: opts.maxPerMinute }),
    upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/api/v1`,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,
    seen,
    release,
    upstreamFinished: () => finished,
    close: async () => {
      release();
      await app.close();
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
    },
  };
}

const TOKEN_A = llmGatewayToken('ctr-a', SECRET)!;
const BODY = JSON.stringify({ model: 'deepseek/deepseek-v4-pro', stream: true, messages: [] });

function call(r: Rig, init: { path?: string; token?: string | null; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  r.release(); // these callers do not care about pacing
  return fetch(`${r.url}${init.path ?? '/internal/agent-llm/openrouter/chat/completions'}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN_A}` }),
      ...init.headers,
    },
    body: init.body ?? BODY,
  });
}

/** Sends the headers and one byte of a body it never finishes; resolves with the status if one comes back. */
function callWithoutFinishingBody(r: Rig, headers: Record<string, string>, path = '/internal/agent-llm/openrouter/chat/completions'): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = http.request(`${r.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(20 * 1024 * 1024), ...headers } }, (res) => {
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    req.on('error', (err) => (req.destroyed ? undefined : reject(err)));
    req.write('{');
  });
}

describe('POST /internal/agent-llm/:provider/*', () => {
  it('answers 401 with no token, a forged one, or the real key', async () => {
    rig = await makeRig();
    expect((await call(rig, { token: null })).status).toBe(401);
    expect((await call(rig, { token: `ctr-a.${'0'.repeat(64)}` })).status).toBe(401);
    expect((await call(rig, { token: REAL_KEY })).status).toBe(401);
    expect(rig.seen).toHaveLength(0);
  });

  it("answers 403 when the caller is not at the token's container address", async () => {
    rig = await makeRig({ lookup: async () => '172.28.0.9' });
    const res = await call(rig);
    expect(res.status).toBe(403);
    expect(rig.seen).toHaveLength(0);
  });

  it('answers 403 when the container is not running', async () => {
    rig = await makeRig({ lookup: async () => null });
    expect((await call(rig)).status).toBe(403);
    expect(rig.seen).toHaveLength(0);
  });

  it('refuses a request that came through a proxy, valid token or not', async () => {
    rig = await makeRig();
    for (const header of ['x-forwarded-for', 'x-real-ip', 'forwarded']) {
      expect((await call(rig, { headers: { [header]: '127.0.0.1' } })).status, header).toBe(403);
    }
    expect(rig.seen).toHaveLength(0);
  });

  it('forwards only the chat completion of the live provider', async () => {
    rig = await makeRig();
    expect((await call(rig, { path: '/internal/agent-llm/openrouter/models' })).status).toBe(404);
    expect((await call(rig, { path: '/internal/agent-llm/openrouter/chat/completions/../../keys' })).status).toBe(404);
    expect((await call(rig, { path: '/internal/agent-llm/deepinfra/chat/completions' })).status).toBe(404);
    expect(rig.seen).toHaveLength(0);
  });

  it('swaps the token for the real key and sends the body up untouched', async () => {
    rig = await makeRig();
    const res = await call(rig, { headers: { cookie: 'a=b', 'x-api-key': TOKEN_A, 'http-referer': 'https://vessel.dev' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('data: one\n\ndata: two\n\n');
    expect(res.headers.get('set-cookie')).toBeNull();

    expect(rig.seen).toHaveLength(1);
    const up = rig.seen[0]!;
    expect(up.method).toBe('POST');
    expect(up.url).toBe('/api/v1/chat/completions');
    expect(up.headers.authorization).toBe(`Bearer ${REAL_KEY}`);
    expect(up.body).toBe(BODY);
    expect(up.headers['http-referer']).toBe('https://vessel.dev');
    expect(up.headers.cookie).toBeUndefined();
    // the container's credential appears nowhere in what the provider receives
    expect(JSON.stringify(up)).not.toContain(TOKEN_A);
    expect(JSON.stringify(up)).not.toContain(TOKEN_A.split('.')[1]!);
  });

  it('streams: the first chunk reaches the container before the provider has finished', async () => {
    rig = await makeRig();
    const r = rig;
    const chunks: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        `${r.url}/internal/agent-llm/openrouter/chat/completions`,
        { method: 'POST', headers: { authorization: `Bearer ${TOKEN_A}`, 'content-type': 'application/json' } },
        (res) => {
          res.on('data', (c: Buffer) => {
            chunks.push(c.toString());
            if (chunks.length === 1) {
              try {
                expect(r.upstreamFinished()).toBe(false);
              } catch (err) {
                reject(err as Error);
              }
              r.release();
            }
          });
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.end(BODY);
    });
    expect(chunks[0]).toBe('data: one\n\n');
    expect(chunks.join('')).toBe('data: one\n\ndata: two\n\n');
  });

  it('hangs up on the provider when the container goes away mid-stream', async () => {
    rig = await makeRig();
    const r = rig;
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        `${r.url}/internal/agent-llm/openrouter/chat/completions`,
        { method: 'POST', headers: { authorization: `Bearer ${TOKEN_A}`, 'content-type': 'application/json' } },
        (res) => res.once('data', () => { req.destroy(); resolve(); }),
      );
      req.on('error', (err) => (req.destroyed ? undefined : reject(err)));
      req.end(BODY);
    });
    await vi.waitFor(() => expect(r.seen[0]?.closedEarly).toBe(true), { timeout: 2000 });
    expect(r.upstreamFinished()).toBe(false);
  });

  it('answers 502 when the provider cannot be reached', async () => {
    const app = Fastify();
    app.decorate('config', { internal: { sharedSecret: SECRET }, llmRoute: 'openrouter', openrouter: { apiKey: REAL_KEY }, docker: {}, agent: AGENT } as never);
    await app.register(agentLlmGatewayRoutes, { lookup: async () => '127.0.0.1', hasOpenRun: async () => true, upstream: 'http://127.0.0.1:1/api/v1' });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const res = await fetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/internal/agent-llm/openrouter/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN_A}` },
        body: BODY,
      });
      expect(res.status).toBe(502);
    } finally {
      await app.close();
    }
  });
  // The body is buffered (up to 32 MiB) before a handler runs, and this path is
  // exempt from the per-IP limiter. A refusal that waited for the handler would
  // buffer that for anyone. These bodies are never finished: an answer at all
  // means the refusal did not wait for one.
  it('refuses before reading the body: no token, wrong path, not its container, no open run', async () => {
    rig = await makeRig();
    expect(await callWithoutFinishingBody(rig, {})).toBe(401);
    expect(await callWithoutFinishingBody(rig, { authorization: `Bearer ${TOKEN_A}` }, '/internal/agent-llm/openrouter/models')).toBe(404);
    expect(await callWithoutFinishingBody(rig, { authorization: `Bearer ${TOKEN_A}`, 'x-forwarded-for': '1.2.3.4' })).toBe(403);
    await rig.close();
    rig = await makeRig({ lookup: async () => '172.28.0.9' });
    expect(await callWithoutFinishingBody(rig, { authorization: `Bearer ${TOKEN_A}` })).toBe(403);
    await rig.close();
    rig = await makeRig({ hasOpenRun: async () => false });
    expect(await callWithoutFinishingBody(rig, { authorization: `Bearer ${TOKEN_A}` })).toBe(403);
    expect(rig.seen).toHaveLength(0);
  });

  it('does not ask Docker about a path it will not serve', async () => {
    const lookup = vi.fn(async () => '127.0.0.1');
    rig = await makeRig({ lookup });
    expect((await call(rig, { path: '/internal/agent-llm/openrouter/nope' })).status).toBe(404);
    expect(lookup).not.toHaveBeenCalled();
  });

  // The token is readable from the workspace terminal. Outside a run nothing
  // meters a call made with it, so an empty wallet would buy completions.
  it('answers 403 while the workspace has no run open', async () => {
    rig = await makeRig({ hasOpenRun: async () => false });
    expect((await call(rig)).status).toBe(403);
    expect(rig.seen).toHaveLength(0);
  });

  it('forwards only the models the sealed config names', async () => {
    rig = await makeRig();
    const body = (o: object): string => JSON.stringify({ stream: true, messages: [], ...o });
    expect((await call(rig, { body: body({ model: 'anthropic/claude-opus-4' }) })).status).toBe(403);
    expect((await call(rig, { body: body({}) })).status).toBe(403);
    // OpenRouter's fallback list names models too
    expect((await call(rig, { body: body({ model: 'deepseek/deepseek-v4-pro', models: ['anthropic/claude-opus-4'] }) })).status).toBe(403);
    expect((await call(rig, { body: 'not json' })).status).toBe(400);
    expect(rig.seen).toHaveLength(0);
    expect((await call(rig, { body: body({ model: 'deepseek/deepseek-v4-flash' }) })).status).toBe(200);
    expect(rig.seen).toHaveLength(1);
  });

  it('on the DeepInfra route, allows the DeepInfra ids of the same models', async () => {
    rig = await makeRig({ llmRoute: 'deepinfra' });
    const path = '/internal/agent-llm/deepinfra/chat/completions';
    expect((await call(rig, { path })).status).toBe(403); // the OpenRouter slug
    expect((await call(rig, { path, body: JSON.stringify({ model: 'deepseek-ai/DeepSeek-V4-Pro' }) })).status).toBe(200);
  });

  // A Docker hiccup is not "container gone". 403 ends the turn in the harness
  // (not retryable); 503 is retried.
  it('answers 503, not 403, when the container could not be looked up', async () => {
    rig = await makeRig({ lookup: async () => { throw new Error('socket proxy timeout'); } });
    expect((await call(rig)).status).toBe(503);
    await rig.close();
    rig = await makeRig({ hasOpenRun: async () => { throw new Error('pool exhausted'); } });
    expect((await call(rig)).status).toBe(503);
    expect(rig.seen).toHaveLength(0);
  });

  it('asks Docker and the database once for a burst of calls, not once per call', async () => {
    const lookup = vi.fn(async () => '127.0.0.1');
    const hasOpenRun = vi.fn(async () => true);
    rig = await makeRig({ lookup, hasOpenRun });
    for (let i = 0; i < 3; i++) expect((await call(rig)).status).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(hasOpenRun).toHaveBeenCalledTimes(1);
  });

  it('answers 429 past the per-container rate', async () => {
    rig = await makeRig({ maxPerMinute: 2 });
    expect((await call(rig)).status).toBe(200);
    expect((await call(rig)).status).toBe(200);
    expect((await call(rig)).status).toBe(429);
    expect(rig.seen).toHaveLength(2);
  });

  it('answers 429 past the per-container concurrency, and frees the slot when a call ends', async () => {
    rig = await makeRig({ maxInFlight: 1 });
    const r = rig;
    const url = `${r.url}/internal/agent-llm/openrouter/chat/completions`;
    const init = { method: 'POST', headers: { authorization: `Bearer ${TOKEN_A}` }, body: BODY };
    const first = await fetch(url, init); // headers are back; the stream is held open by the gate
    expect(first.status).toBe(200);
    expect((await fetch(url, init)).status).toBe(429);
    r.release();
    await first.text();
    await vi.waitFor(async () => expect((await fetch(url, init)).status).toBe(200), { timeout: 2000 });
  });

  it('gives up on a provider that goes silent', async () => {
    const silent = http.createServer(() => { /* never answers */ });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const app = Fastify();
    app.decorate('config', { internal: { sharedSecret: SECRET }, llmRoute: 'openrouter', openrouter: { apiKey: REAL_KEY }, docker: {}, agent: AGENT } as never);
    await app.register(agentLlmGatewayRoutes, {
      lookup: async () => '127.0.0.1',
      hasOpenRun: async () => true,
      upstream: `http://127.0.0.1:${(silent.address() as AddressInfo).port}/api/v1`,
      upstreamIdleMs: 50,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const res = await fetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/internal/agent-llm/openrouter/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN_A}` },
        body: BODY,
        signal: AbortSignal.timeout(3000),
      });
      expect(res.status).toBe(502);
    } finally {
      await app.close();
      silent.closeAllConnections();
      await new Promise((resolve) => silent.close(resolve));
    }
  });
});

// The production lookups, against a fake Docker and database: the route tests
// above inject both.
describe('the default container and run lookups', () => {
  interface Prod {
    status: () => Promise<number>;
    close: () => Promise<void>;
    listContainers: Mock;
    query: Mock;
  }
  async function prod(over: { listContainers?: () => Promise<unknown[]>; rowCount?: number; publishHostPorts?: boolean }): Promise<Prod> {
    const listContainers = vi.fn(
      over.listContainers ??
        (async () => [
          {
            State: 'running',
            // what the launcher puts on a workspace-bound container
            Labels: { 'vessel.container_id': 'ctr-a', 'vessel.project_id': 'ws-of-ctr-a' },
            NetworkSettings: { Networks: { 'vessel-sandbox': { IPAddress: '127.0.0.1' } } },
          },
        ]),
    );
    const query = vi.fn(async () => ({ rowCount: over.rowCount ?? 1, rows: [] }));
    const upstream = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const app = Fastify();
    app.decorate('config', {
      internal: { sharedSecret: SECRET },
      llmRoute: 'openrouter',
      openrouter: { apiKey: REAL_KEY },
      docker: { publishHostPorts: over.publishHostPorts ?? false, sandboxNetworkName: 'vessel-sandbox' },
      agent: AGENT,
    } as never);
    app.decorate('containerService', { getDockerRef: () => ({ listContainers }) } as never);
    app.decorate('db', { query } as never);
    await app.register(agentLlmGatewayRoutes, { upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/api/v1` });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const status = async (): Promise<number> =>
      (
        await fetch(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/internal/agent-llm/openrouter/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN_A}` },
          body: BODY,
        })
      ).status;
    const close = async (): Promise<void> => {
      await app.close();
      await new Promise((resolve) => upstream.close(resolve));
    };
    return { status, close, listContainers: listContainers as Mock, query: query as Mock };
  }

  it('admits a running container on the sandbox network with a run open', async () => {
    const p = await prod({});
    try {
      expect(await p.status()).toBe(200);
      // running containers only, found by the tracking label
      expect(p.listContainers).toHaveBeenCalledWith({ filters: JSON.stringify({ label: ['vessel.container_id=ctr-a'] }) });
      // The open run is found by the WORKSPACE the container's label names. The row's container_id is Docker's
      // id, not the token's tracking id, so a join on it alone matched nothing on a live stack.
      expect(p.query.mock.calls[0]).toEqual([expect.stringMatching(/runs[\s\S]*'queued','running'[\s\S]*workspace_id/), ['ctr-a', 'ws-of-ctr-a']]);
    } finally {
      await p.close();
    }
  });

  it('403 for no such running container or no open run; 503 when Docker throws; 403 with published host ports', async () => {
    for (const [over, expected] of [
      [{ listContainers: async () => [] }, 403],
      [{ rowCount: 0 }, 403],
      [{ listContainers: async () => { throw new Error('ETIMEDOUT'); } }, 503],
      [{ publishHostPorts: true }, 403],
    ] as const) {
      const p = await prod(over);
      try {
        expect(await p.status(), JSON.stringify(over)).toBe(expected);
      } finally {
        await p.close();
      }
    }
  });
});

describe('the production admission (what the route asks Docker and Postgres)', () => {
  const TRACKING = 'e8f3ecfe-1896-474b-adf7-31db37eaca8c';
  const WORKSPACE = 'b7f1ff7f-6c53-4662-aed6-423a8861824d';
  const container = (labels: Record<string, string>): { Labels: Record<string, string>; NetworkSettings: { Networks: Record<string, { IPAddress: string }> } } => ({
    Labels: labels,
    NetworkSettings: { Networks: { vessel_sandbox: { IPAddress: '172.31.0.5' } } },
  });

  it("finds the open run through the container's workspace label: the row holds Docker's id, not the token's", async () => {
    const queries: unknown[][] = [];
    const admission = productionAdmission({
      listContainers: async (opts) => {
        expect(JSON.parse(opts.filters)).toEqual({ label: [`vessel.container_id=${TRACKING}`] });
        return [container({ 'vessel.container_id': TRACKING, 'vessel.project_id': WORKSPACE })];
      },
      // A database in which project_containers.container_id is a 64-hex Docker id: only the workspace id can match.
      query: async (_sql, params) => {
        queries.push(params);
        return { rowCount: params[1] === WORKSPACE ? 1 : 0 };
      },
      sandboxNetworkName: 'vessel_sandbox',
      publishHostPorts: false,
    });
    expect(await admission.lookup(TRACKING)).toBe('172.31.0.5');
    expect(await admission.hasOpenRun(TRACKING)).toBe(true);
    expect(queries[0]).toEqual([TRACKING, WORKSPACE]);
  });

  it('a warm container, launched for no workspace, has no open run to ride on', async () => {
    const admission = productionAdmission({
      listContainers: async () => [container({ 'vessel.container_id': TRACKING })],
      query: async (_sql, params) => ({ rowCount: params[1] ? 1 : 0 }),
      sandboxNetworkName: 'vessel_sandbox',
      publishHostPorts: false,
    });
    expect(await admission.lookup(TRACKING)).toBe('172.31.0.5');
    expect(await admission.hasOpenRun(TRACKING)).toBe(false);
  });

  it('forgets a workspace once its container is gone, and refuses outright with published host ports', async () => {
    let present = true;
    const seen: unknown[] = [];
    const admission = productionAdmission({
      listContainers: async () => (present ? [container({ 'vessel.project_id': WORKSPACE })] : []),
      query: async (_sql, params) => {
        seen.push(params[1]);
        return { rowCount: 0 };
      },
      sandboxNetworkName: 'vessel_sandbox',
      publishHostPorts: false,
    });
    await admission.lookup(TRACKING);
    present = false;
    expect(await admission.lookup(TRACKING)).toBeNull();
    await admission.hasOpenRun(TRACKING);
    expect(seen).toEqual([null]);

    const published = productionAdmission({
      listContainers: async () => {
        throw new Error('must not ask Docker');
      },
      query: async () => ({ rowCount: 1 }),
      sandboxNetworkName: 'vessel_sandbox',
      publishHostPorts: true,
    });
    expect(await published.lookup(TRACKING)).toBeNull();
  });
});
