import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from './index.js';

const dir = mkdtempSync(join(tmpdir(), 'astra-auth-'));
const apps: ReturnType<typeof buildServer>[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

const server = (processEnv: NodeJS.ProcessEnv): ReturnType<typeof buildServer> => {
  const app = buildServer({ env: { dbPath: join(dir, 'a.db'), enableExa: false, globalConfigDir: join(dir, 'g') }, processEnv });
  apps.push(app);
  return app;
};
const basic = (user: string, password: string): string => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

describe('ASTRA_SERVER_PASSWORD', () => {
  it('requires matching Basic auth (user astra) on every route when set', async () => {
    const app = server({ ASTRA_SERVER_PASSWORD: 's3cret-per-container' });
    for (const url of ['/global/health', '/session', '/does-not-exist']) {
      for (const authorization of [undefined, 'Bearer s3cret-per-container', basic('astra', 'wrong'), basic('root', 's3cret-per-container'), 'Basic !!!']) {
        const res = await app.inject({ method: 'GET', url, ...(authorization ? { headers: { authorization } } : {}) });
        expect(res.statusCode, `${url} ${authorization ?? 'none'}`).toBe(401);
      }
    }
    const ok = await app.inject({ method: 'GET', url: '/global/health', headers: { authorization: basic('astra', 's3cret-per-container') } });
    expect(ok.statusCode).toBe(200);
  });

  it('behaves as before when unset or empty', async () => {
    for (const processEnv of [{}, { ASTRA_SERVER_PASSWORD: '' }]) {
      expect((await server(processEnv).inject({ method: 'GET', url: '/global/health' })).statusCode).toBe(200);
    }
  });
});
