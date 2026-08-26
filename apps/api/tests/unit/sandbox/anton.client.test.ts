// Unit tests for AntonClient (B3). Uses undici's MockAgent to intercept the
// HTTP calls and assert wire format + retry/error behavior.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher, type Dispatcher } from 'undici';
import { AntonClient } from '../../../src/services/sandbox/anton.client.js';
import {
  ANTON_API_VERSION,
  HEADER_API_VERSION,
  HEADER_INTERNAL_TOKEN,
} from '../../../src/services/sandbox/anton.types.js';

const ORIGIN = 'http://10.20.0.5:3000';

describe('AntonClient', () => {
  let agent: MockAgent;
  let priorDispatcher: Dispatcher;

  beforeEach(() => {
    agent = new MockAgent();
    agent.disableNetConnect();
    priorDispatcher = getGlobalDispatcher();
    setGlobalDispatcher(agent);
  });

  afterEach(async () => {
    await agent.close();
    setGlobalDispatcher(priorDispatcher);
  });

  function makeClient(token = 'sekret') {
    return new AntonClient({
      bridgeIp: '10.20.0.5',
      port: 3000,
      authConfig: {
        internalSharedSecret: token,
        internalMtlsEnabled: false,
        internalMtlsCaPath: '',
        internalMtlsClientCertPath: '',
        internalMtlsClientKeyPath: '',
      },
      dispatcher: agent,
    });
  }

  it('GET /health returns the parsed body and sends required headers', async () => {
    // MockAgent matches against intercept().headers — if the client did NOT
    // send our expected version + token headers, this intercept would never
    // fire and the request would fail with MockNotMatchedError.
    agent
      .get(ORIGIN)
      .intercept({
        method: 'GET',
        path: '/health',
        headers: {
          [HEADER_API_VERSION]: ANTON_API_VERSION,
          [HEADER_INTERNAL_TOKEN]: 'sekret',
        },
      })
      .reply(200, { status: 'ok', version: '0.1.0', uptimeSeconds: 42 }, {
        headers: { 'content-type': 'application/json' },
      });

    const client = makeClient();
    const res = await client.health();
    expect(res.status).toBe('ok');
    expect(res.version).toBe('0.1.0');
  });

  it('POST /generate accepts a 202 response', async () => {
    agent
      .get(ORIGIN)
      .intercept({ method: 'POST', path: '/generate' })
      .reply(202, { accepted: true, generation_id: 'g1' });

    const res = await makeClient().generate({
      project_id: 'p1',
      generation_id: 'g1',
      user_id: 'u1',
      prompt: 'hello',
    });
    expect(res.accepted).toBe(true);
    expect(res.generation_id).toBe('g1');
  });

  it('POST /cancel returns cancelled=true', async () => {
    agent
      .get(ORIGIN)
      .intercept({ method: 'POST', path: '/cancel' })
      .reply(200, { cancelled: true });

    const res = await makeClient().cancel({ generation_id: 'g1' });
    expect(res.cancelled).toBe(true);
  });

  it('GET /status encodes the generation_id query param', async () => {
    agent
      .get(ORIGIN)
      .intercept({ method: 'GET', path: '/status?generation_id=gen%2Babc' })
      .reply(200, { status: 'running', files_written: 3, current_agent: 'frontend' });

    const res = await makeClient().status('gen+abc');
    expect(res.status).toBe('running');
    expect(res.files_written).toBe(3);
  });

  it('5xx maps to ANTON_5XX with 502 statusCode', async () => {
    agent
      .get(ORIGIN)
      .intercept({ method: 'GET', path: '/health' })
      .reply(503, { error: { code: 'INTERNAL', message: 'down' } });

    await expect(makeClient().health()).rejects.toMatchObject({
      code: 'ANTON_5XX',
      statusCode: 502,
    });
  });

  it('401 maps to UNAUTHORIZED_INTERNAL', async () => {
    agent
      .get(ORIGIN)
      .intercept({ method: 'POST', path: '/cancel' })
      .reply(401, { error: { code: 'UNAUTHORIZED_INTERNAL', message: 'bad token' } });

    await expect(
      makeClient().cancel({ generation_id: 'g1' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED_INTERNAL', statusCode: 401 });
  });

  it('426 maps to VERSION_MISMATCH', async () => {
    agent
      .get(ORIGIN)
      .intercept({ method: 'GET', path: '/health' })
      .reply(426, { error: { code: 'VERSION_MISMATCH', message: 'v1 expected' } });

    await expect(makeClient().health()).rejects.toMatchObject({
      code: 'VERSION_MISMATCH',
      statusCode: 426,
    });
  });

  it('snapshotSave + snapshotRestore round-trip', async () => {
    agent
      .get(ORIGIN)
      .intercept({ method: 'POST', path: '/snapshot/save' })
      .reply(200, { saved: true, bytes: 1024 });
    agent
      .get(ORIGIN)
      .intercept({ method: 'POST', path: '/snapshot/restore' })
      .reply(200, { restored: true });

    const c = makeClient();
    const saved = await c.snapshotSave({ project_id: 'p1', snapshot_key: 'k1' });
    expect(saved).toEqual({ saved: true, bytes: 1024 });
    const restored = await c.snapshotRestore({ project_id: 'p1', snapshot_key: 'k1' });
    expect(restored).toEqual({ restored: true });
  });
});
