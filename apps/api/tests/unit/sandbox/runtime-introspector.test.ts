import { describe, it, expect, vi } from 'vitest';
import { introspectRuntime, type IntrospectDeps } from '../../../src/services/sandbox/runtime-introspector.js';
import type { ClonedRepoRunner } from '../../../src/services/sandbox/dev-server.strategy.js';
import type { ContainerExecFn } from '../../../src/services/sandbox/install-runner.js';

const nodeRunner: ClonedRepoRunner = {
  command: 'nohup npm run dev > /app/.dev.log 2>&1 &',
  cwd: '/app',
  packageManager: 'npm',
  runtime: 'node',
  expectedPort: 3000,
  portIsGuessOnly: true,
};

/**
 * A stateful fake container: nothing is listening until startDevServer flips
 * `booted`, after which the dev server is on `port` and answers the given routes.
 */
function makeFake(opts: { port: number; routes: Record<string, number>; sqlite?: string }) {
  const state = { booted: false };
  const exec: ContainerExecFn = vi.fn(async (cmd: string) => {
    const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
    if (/\b(npm|pip|pnpm|yarn|bun|go|bundle)\b.*install|go mod download/.test(cmd)) return ok('added 10 packages');
    if (cmd.startsWith('cat ')) return ok(state.booted ? `Local: http://localhost:${opts.port}/` : '');
    if (cmd.startsWith('ss -ltn') || cmd.includes('/proc/net/tcp')) {
      return ok(state.booted ? `LISTEN 0 511 0.0.0.0:${opts.port} 0.0.0.0:*` : 'State Recv-Q');
    }
    if (cmd.includes('command -v sqlite3')) return ok(opts.sqlite ? 'yes' : '');
    if (cmd.includes(".schema")) return ok(opts.sqlite ?? '');
    const probe = /http:\/\/127\.0\.0\.1:(\d+)([^']*)'/.exec(cmd);
    if (probe) {
      const p = Number(probe[1]);
      const path = probe[2] || '/';
      if (!state.booted || p !== opts.port) return ok('000');
      return ok(String(opts.routes[path] ?? 200));
    }
    return ok('');
  });
  const startDevServer = vi.fn(async () => { state.booted = true; });
  return { exec, startDevServer, deps: { exec, startDevServer } as IntrospectDeps };
}

describe('introspectRuntime', () => {
  it('unknown runtime / empty command → ran=false, no boot attempted', async () => {
    const fake = makeFake({ port: 0, routes: {} });
    const r = await introspectRuntime(fake.deps, {
      runner: { ...nodeRunner, command: '', runtime: 'unknown', packageManager: null },
      files: new Set(),
    });
    expect(r.runtime.ran).toBe(false);
    expect(r.runtime.reason).toMatch(/no runnable dev-server/i);
    expect(fake.startDevServer).not.toHaveBeenCalled();
  });

  it('happy path: installs, boots, detects port, health up, confirms routes', async () => {
    const fake = makeFake({ port: 8000, routes: { '/': 200, '/api/health': 200, '/api/users': 200, '/api/admin': 401, '/api/missing': 404 } });
    const r = await introspectRuntime(fake.deps, {
      runner: { ...nodeRunner, runtime: 'python-fastapi', packageManager: null },
      files: new Set(['requirements.txt']),
      candidateRoutes: [
        { method: 'GET', path: '/api/health' },
        { method: 'GET', path: '/api/users' },
        { method: 'GET', path: '/api/admin' },
        { method: 'GET', path: '/api/missing' },
      ],
      bootTimeoutSeconds: 0,
    });
    expect(r.runtime.ran).toBe(true);
    expect(r.runtime.services_started).toEqual(['python-fastapi']);
    expect(r.runtime.health[0]).toMatchObject({ service: 'web', status: 'up', http_status: 200, url: 'http://localhost:8000/' });
    const byPath = Object.fromEntries(r.live_routes.map((x) => [x.path, x]));
    expect(byPath['/api/health']).toMatchObject({ reachable: true, http_status: 200 });
    expect(byPath['/api/admin']).toMatchObject({ reachable: true, http_status: 401 }); // 401 still reachable
    expect(byPath['/api/missing']).toMatchObject({ reachable: true, http_status: 404 });
    expect(fake.startDevServer).toHaveBeenCalledOnce();
  });

  it('install runs under the env -i clean-env wrapper (no secret leak into the build)', async () => {
    const fake = makeFake({ port: 8000, routes: { '/': 200 } });
    await introspectRuntime(fake.deps, { runner: { ...nodeRunner }, files: new Set(['package.json']), bootTimeoutSeconds: 0 });
    const installCall = (fake.exec as unknown as { mock: { calls: string[][] } }).mock.calls
      .find((c) => /npm install/.test(c[0]));
    expect(installCall).toBeDefined();
    expect(installCall![0].startsWith('env -i ')).toBe(true);
  });

  it('dev server never binds a port → degraded ran=false with a reason', async () => {
    const fake = makeFake({ port: 8000, routes: {} });
    // override startDevServer so the server never actually comes up
    fake.startDevServer.mockImplementation(async () => { /* stays down */ });
    const r = await introspectRuntime({ exec: fake.exec, startDevServer: fake.startDevServer }, {
      runner: { ...nodeRunner },
      files: new Set(['package.json']),
      bootTimeoutSeconds: 0,
    });
    expect(r.runtime.ran).toBe(false);
    expect(r.runtime.reason).toMatch(/did not bind a port|install failed/i);
    expect(r.live_routes).toEqual([]);
  });

  it('captures a sqlite schema when present', async () => {
    const fake = makeFake({
      port: 8000,
      routes: { '/': 200 },
      sqlite: 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, name TEXT);\nCREATE TABLE posts (id INTEGER, title TEXT);',
    });
    const r = await introspectRuntime(fake.deps, {
      runner: { ...nodeRunner, runtime: 'python-django', packageManager: null },
      files: new Set(['manage.py', 'db.sqlite3']),
      bootTimeoutSeconds: 0,
    });
    expect(r.db_schema).toEqual([
      { table: 'users', columns: ['id', 'email', 'name'] },
      { table: 'posts', columns: ['id', 'title'] },
    ]);
  });

  it('does NOT probe a route path carrying shell metacharacters (injection guard)', async () => {
    const fake = makeFake({ port: 8000, routes: { '/': 200, '/safe': 200 } });
    const r = await introspectRuntime(fake.deps, {
      runner: { ...nodeRunner },
      files: new Set(['package.json']),
      candidateRoutes: [
        { method: 'GET', path: '/safe' },
        { method: 'GET', path: "/x'; env > /app/leak #" }, // attacker-controlled
      ],
      bootTimeoutSeconds: 0,
    });
    const malicious = r.live_routes.find((lr) => lr.path.includes('env'));
    expect(malicious?.reachable).toBe(false);
    expect(malicious?.http_status).toBeNull();
    // The injection string never reached an exec'd command.
    const execMock = fake.exec as unknown as { mock: { calls: string[][] } };
    expect(execMock.mock.calls.some((c) => String(c[0]).includes('env > /app/leak'))).toBe(false);
  });

  it('never throws — an exec that rejects degrades to ran=false', async () => {
    const exec: ContainerExecFn = vi.fn(async () => { throw new Error('docker gone'); });
    const r = await introspectRuntime({ exec, startDevServer: async () => {} }, {
      runner: { ...nodeRunner },
      files: new Set(['package.json']),
      bootTimeoutSeconds: 0,
    });
    expect(r.runtime.ran).toBe(false);
    expect(r.runtime.reason).toMatch(/introspection error|docker gone/i);
  });
});
