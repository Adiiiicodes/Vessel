// The in-process inject credential: it lets the brief's first turn run as its user
// after a boot long enough for their Bearer to expire, and nothing else.
import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import authPlugin, { injectAsUser } from './auth.js';

// The real verifier loads the whole env config; a Bearer is not what is under test.
vi.mock('../utils/access-token.util.js', () => ({
  verifyAccessToken: async (token: string) => {
    if (token === 'good') return { sub: '22222222-2222-4222-8222-222222222222', iat: 0 };
    throw new Error('bad token');
  },
}));

const USER = '11111111-1111-4111-8111-111111111111';

async function app(): Promise<FastifyInstance> {
  const f = Fastify({ logger: false });
  await f.register(fp(async (i) => { i.decorate('redis', { mget: async () => [null, null] } as never); }, { name: 'redis' }));
  await f.register(authPlugin);
  f.get('/me', { preHandler: [f.authenticate] }, async (req) => ({ userId: req.userId }));
  await f.ready();
  return f;
}

describe('injectAsUser', () => {
  it('authenticates an in-process inject as the named user', async () => {
    const f = await app();
    const res = await f.inject({ method: 'GET', url: '/me', headers: injectAsUser(USER) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: USER });
    await f.close();
  });

  it('refuses a guessed secret, and a user header on its own', async () => {
    const f = await app();
    const forged = { ...injectAsUser(USER), 'x-vessel-inject': 'a'.repeat(64) };
    expect((await f.inject({ method: 'GET', url: '/me', headers: forged })).statusCode).toBe(401);
    expect((await f.inject({ method: 'GET', url: '/me', headers: { 'x-vessel-inject-user': USER } })).statusCode).toBe(401);
    await f.close();
  });

  it('leaves the Bearer path as it was', async () => {
    const f = await app();
    const res = await f.inject({ method: 'GET', url: '/me', headers: { authorization: 'Bearer good' } });
    expect(res.json()).toEqual({ userId: '22222222-2222-4222-8222-222222222222' });
    await f.close();
  });
});
