// ensurePreviewAfterTurn (run/preview.ts): the ladder wired to Vessel's
// container state, bridge-IP addressing and forced boot — no Docker.
import { describe, expect, it, vi, type Mock } from 'vitest';
import { ensurePreviewAfterTurn, type PreviewAfterTurnDeps } from '../run/preview.js';
import { WorkspaceNotBootableError } from './workspace-bootable.js';
import type { ContainerState } from './sandbox.types.js';

const HOST = '172.28.0.9';
const PAD = '<div id="root">hello</div>'.padEnd(120, ' ');
const GOOD = `<html><body>${PAD}<script src="/_next/static/chunks/main.js"></script></body></html>`;
const REGISTERED: Partial<ContainerState> = { status: 'running', containerId: 'c1', port: 3000, containerIp: HOST };

interface Server { page: { status: number; body: string } | null; chunk: number }

interface Harness {
  deps: PreviewAfterTurnDeps;
  server: Server;
  urls: string[];
  execs: string[];
  boot: Mock<unknown[], Promise<string | null>>;
  setState: Mock;
}

function harness(init: {
  server: Server;
  state?: Partial<ContainerState> | null;
  devProcess?: string;
  /** Whether the platform has booted a dev server here (`.dev-server.cmd`). Default true. */
  platformPreview?: boolean;
  /** What the narrow restart script reports, and what it does to the fake server. Default: nothing is bound. */
  narrowRestart?: (server: Server) => string;
  host?: string;
}): Harness {
  const server = init.server;
  let state = init.state === undefined ? REGISTERED : init.state;
  const urls: string[] = [];
  const execs: string[] = [];
  let t = 0;
  const boot = vi.fn<unknown[], Promise<string | null>>().mockResolvedValue('http://preview');
  const setState = vi.fn(async (_id: string, patch: Partial<ContainerState>) => { state = { ...state, ...patch }; });
  const deps: PreviewAfterTurnDeps = {
    container: {
      getContainerEndpoints: vi.fn(async () => ({ host: init.host ?? HOST, ports: { agent: 4096 } })),
      getState: vi.fn(async () => state as ContainerState | null),
      setState,
    } as unknown as PreviewAfterTurnDeps['container'],
    pipeline: {
      bootPreviewBestEffort: boot,
      makeExec: (_c: string, _u?: string) => async (cmd: string) => {
        execs.push(cmd);
        if (cmd.startsWith('ps ')) return init.devProcess ?? '';
        if (cmd.includes('.dev-server.cmd')) return init.platformPreview === false ? '' : '/app/.dev-server.cmd\n';
        if (cmd.includes('/proc/net/tcp')) return init.narrowRestart?.(server) ?? 'NO_LISTENER\n';
        return '';
      },
    } as unknown as PreviewAfterTurnDeps['pipeline'],
    log: { info: vi.fn(), warn: vi.fn() } as unknown as PreviewAfterTurnDeps['log'],
    fetchImpl: async (url, init) => {
      urls.push(url);
      // The settle fingerprint and the probe alike: a tenant's redirect is never followed.
      expect(init?.redirect).toBe('manual');
      const path = new URL(url).pathname;
      if (path === '/') {
        if (!server.page) throw new Error('ECONNREFUSED');
        return { status: server.page.status, text: async () => server.page!.body };
      }
      return { status: server.chunk, text: async () => '' };
    },
    sleep: async (ms) => { t += ms; },
    now: () => t,
  };
  return { deps, server, urls, execs, boot, setState };
}

const spec = { workspaceId: 'w1', containerId: 'c1' };

describe('ensurePreviewAfterTurn', () => {
  it('a healthy, registered preview is verified at rung 0 over the bridge IP and left alone', async () => {
    const h = harness({ server: { page: { status: 200, body: GOOD }, chunk: 200 } });
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toEqual({ ok: true, lane: 'web', rungReached: 0, reason: null, notBootable: false });
    expect(h.boot).not.toHaveBeenCalled();
    expect(h.urls.every((u) => u.startsWith(`http://${HOST}:3000/`))).toBe(true);
  });

  it('rung 1: a serving preview the proxy cannot find is re-registered with the address the proxy dials', async () => {
    const h = harness({ server: { page: { status: 200, body: GOOD }, chunk: 200 }, state: { status: 'running', containerId: 'c1', port: 3000 } });
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: true, rungReached: 1 });
    expect(h.setState).toHaveBeenCalledWith('w1', { status: 'running', containerId: 'c1', containerIp: HOST, port: 3000 });
    expect(h.boot).not.toHaveBeenCalled();
  });

  it('rung 2: a clobbered .next (200 page, 404 chunks) restarts ONLY the supervised dev server, never through the boot path', async () => {
    const h = harness({
      server: { page: { status: 200, body: GOOD }, chunk: 404 },
      narrowRestart: (server) => { server.chunk = 200; return 'SUPERVISED_RESTART 41 42\n'; },
    });
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: true, rungReached: 2 });
    // The boot path's web-lane kill is `pkill -9 node`, which is the agent harness and every terminal.
    expect(h.boot).not.toHaveBeenCalled();
    expect(h.execs.some((c) => /pkill/.test(c))).toBe(false);
  });

  it('rung 3: when the restart does not help, the dist is dropped before the supervised server is bounced again', async () => {
    let restarts = 0;
    const h = harness({
      server: { page: { status: 200, body: GOOD }, chunk: 404 },
      narrowRestart: (server) => { if (++restarts === 2) server.chunk = 200; return 'SUPERVISED_RESTART 41\n'; },
    });
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: true, rungReached: 3 });
    const reset = h.execs.indexOf('rm -rf /app/.next');
    expect(reset).toBeGreaterThan(-1);
    expect(h.execs.slice(reset + 1).some((c) => c.includes('/proc/net/tcp'))).toBe(true);
    expect(h.boot).not.toHaveBeenCalled();
  });

  it('the platform boot is the fallback only when NOTHING is bound, forced, then full on the rebuild', async () => {
    const h = harness({ server: { page: null, chunk: 200 }, devProcess: '' });
    h.boot.mockImplementation(async (...args: unknown[]) => { if (args[4] === false) h.server.page = { status: 200, body: GOOD }; return 'http://preview'; });
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: true, rungReached: 3 });
    // (containerId, port, workspaceId, workDir, resume, backendPort, liveBackendTier, lane, forceRestart)
    expect(h.boot).toHaveBeenNthCalledWith(1, 'c1', 3000, 'w1', '/app', true, undefined, false, 'web', true);
    expect(h.boot).toHaveBeenLastCalledWith('c1', 3000, 'w1', '/app', false, undefined, false, 'web', true);
  });

  it('a port held by a server no supervisor owns is reported, never killed or booted over', async () => {
    const h = harness({ server: { page: { status: 200, body: GOOD }, chunk: 404 }, narrowRestart: () => 'FOREIGN_LISTENER\n' });
    const res = await ensurePreviewAfterTurn(h.deps, spec);
    expect(res).toMatchObject({ ok: false, rungReached: 2 });
    expect(res.reason).toContain('answered 404');
    expect(h.boot).not.toHaveBeenCalled();
  });

  it('a page that ANSWERS broken is a defect: reported at rung 0, the dev server the user is watching is not touched', async () => {
    for (const page of [
      { status: 200, body: `<html><body>${PAD}<h1>Failed to compile</h1></body></html>` },
      { status: 500, body: 'Internal Server Error' },
    ]) {
      const h = harness({ server: { page, chunk: 200 } });
      const res = await ensurePreviewAfterTurn(h.deps, spec);
      expect(res).toMatchObject({ ok: false, rungReached: 0, notBootable: false });
      expect(res.reason).toMatch(/framework error page|answered 500/);
      expect(h.boot).not.toHaveBeenCalled();
      expect(h.execs.some((c) => c.includes('/proc/net/tcp') || c.startsWith('rm '))).toBe(false);
    }
  });

  it('a workspace the platform runs no web preview in is notBootable at once: no wait, no restart, no boot', async () => {
    // `vitest --watch` matches the dev-process grep; it must not buy the 90 s compile wait.
    const h = harness({ server: { page: null, chunk: 200 }, platformPreview: false, devProcess: 'node vitest --watch' });
    const sleep = vi.fn(h.deps.sleep!);
    h.deps.sleep = sleep;
    const res = await ensurePreviewAfterTurn(h.deps, spec);
    expect(res).toMatchObject({ ok: false, rungReached: 0, notBootable: true });
    expect(sleep).not.toHaveBeenCalled();
    expect(h.boot).not.toHaveBeenCalled();
    expect(h.execs.some((c) => c.includes('/proc/net/tcp') || c.startsWith('ps '))).toBe(false);
  });

  it('a healthy server with no document at / (a JSON API, a 404 root) passes and is left alone', async () => {
    for (const page of [{ status: 404, body: 'Cannot GET /' }, { status: 401, body: '' }]) {
      const h = harness({ server: { page, chunk: 200 }, platformPreview: false });
      expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: true, rungReached: 0 });
      expect(h.boot).not.toHaveBeenCalled();
    }
  });

  it('an asset that has not answered yet under a live bundler is waited for, not restarted (a cold Expo bundle)', async () => {
    const h = harness({ server: { page: { status: 200, body: GOOD }, chunk: 200 }, devProcess: 'expo start --web' });
    let assetCalls = 0;
    const inner = h.deps.fetchImpl!;
    h.deps.fetchImpl = async (url, init) => {
      if (new URL(url).pathname !== '/' && ++assetCalls <= 3) throw new Error('The operation was aborted due to timeout');
      return inner(url, init);
    };
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: true, rungReached: 0 });
    expect(h.boot).not.toHaveBeenCalled();
    expect(h.execs.some((c) => c.includes('/proc/net/tcp'))).toBe(false);
  });

  it('publish mode: the API host\'s own loopback is never probed on the in-container port, nor registered', async () => {
    const unregistered = harness({ server: { page: { status: 200, body: GOOD }, chunk: 200 }, host: '127.0.0.1', state: { status: 'running', containerId: 'c1' } });
    expect(await ensurePreviewAfterTurn(unregistered.deps, spec)).toMatchObject({ ok: false, rungReached: 0, notBootable: true });
    expect(unregistered.urls).toEqual([]);
    expect(unregistered.setState).not.toHaveBeenCalled();
    expect(unregistered.boot).not.toHaveBeenCalled();

    // With a registration, the published address it holds is the one dialled.
    const published = harness({ server: { page: { status: 200, body: GOOD }, chunk: 200 }, host: '127.0.0.1', state: { status: 'running', containerId: 'c1', containerIp: '127.0.0.1', port: 49213 } });
    expect(await ensurePreviewAfterTurn(published.deps, spec)).toMatchObject({ ok: true, rungReached: 0 });
    expect(published.urls.length).toBeGreaterThan(0);
    expect(published.urls.every((u) => u.startsWith('http://127.0.0.1:49213/'))).toBe(true);
    expect(published.setState).not.toHaveBeenCalled();
  });

  it('a server that is alive but not answering yet is waited for, not restarted (still compiling)', async () => {
    const h = harness({ server: { page: null, chunk: 200 }, devProcess: 'next-server (v15)' });
    let probes = 0;
    const inner = h.deps.fetchImpl!;
    h.deps.fetchImpl = async (url, init) => {
      // settle's first fetch + two probes fail, then the compile finishes
      if (new URL(url).pathname === '/' && ++probes === 4) h.server.page = { status: 200, body: GOOD };
      return inner(url, init);
    };
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: true, rungReached: 0 });
    expect(h.boot).not.toHaveBeenCalled();
  });

  it('a dead server with no dev process is restarted at once', async () => {
    const h = harness({ server: { page: null, chunk: 200 }, devProcess: '' });
    const sleep = vi.fn(h.deps.sleep!);
    h.deps.sleep = sleep;
    h.boot.mockImplementation(async () => { h.server.page = { status: 200, body: GOOD }; return 'http://preview'; });
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: true, rungReached: 2 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a workspace with nothing to boot is reported as such and never rebuilt', async () => {
    const h = harness({ server: { page: null, chunk: 200 } });
    h.boot.mockRejectedValue(new WorkspaceNotBootableError('w1', '/app'));
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: false, rungReached: 2, notBootable: true });
    expect(h.boot).toHaveBeenCalledTimes(1);
  });

  it('an unreachable container is not climbed for', async () => {
    const h = harness({ server: { page: null, chunk: 200 } });
    (h.deps.container.getContainerEndpoints as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    expect(await ensurePreviewAfterTurn(h.deps, spec)).toMatchObject({ ok: false, rungReached: 0, reason: 'the workspace container is not reachable' });
    expect(h.boot).not.toHaveBeenCalled();
    expect(h.urls).toEqual([]);
  });

  it('a cancelled turn does not start a restart', async () => {
    const h = harness({ server: { page: { status: 200, body: GOOD }, chunk: 404 } });
    const res = await ensurePreviewAfterTurn(h.deps, { ...spec, signal: AbortSignal.abort() });
    expect(res).toMatchObject({ ok: false, rungReached: 0, reason: 'aborted' });
    expect(h.boot).not.toHaveBeenCalled();
  });
});
