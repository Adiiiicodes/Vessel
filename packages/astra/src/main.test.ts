import { describe, expect, it } from 'vitest';
import { buildServer } from './main.js';

describe('astra main', () => {
  it('serves /global/health over a real socket', async () => {
    const app = buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/global/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ healthy: true, version: 'local' });
    } finally {
      await app.close();
    }
  });
});
