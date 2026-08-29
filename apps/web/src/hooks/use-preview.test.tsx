/**
 * Where the preview's boot state comes from — T088.
 *
 * Three endpoints, and the point of the hook is that it asks the right one for
 * each question. `GET /workspaces/:id/status` knows what the container row says
 * and which port the workspace declared; `GET /sandbox/:id/readiness` is the
 * only one that carries a REASON; `GET /sandbox/preview-token/:id` mints the
 * credential the private lane demands, and is not worth asking for before
 * there is anything to look at.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@/lib/api-client', () => ({
  api: { get: holder.get },
  isApiError: (e: unknown) =>
    typeof e === 'object' && e !== null && 'error' in e && 'status' in e,
}));

import { usePreview } from './use-preview';

const WS = 'ws-1';

function Probe({ enabled = true }: { enabled?: boolean }) {
  const s = usePreview(WS, enabled);
  return (
    <dl>
      <dd data-testid="ready">{String(s.ready)}</dd>
      <dd data-testid="reason">{s.reason ?? '—'}</dd>
      <dd data-testid="container">{s.containerStatus ?? '—'}</dd>
      <dd data-testid="project">{s.projectStatus ?? '—'}</dd>
      <dd data-testid="port">{s.declaredPort ?? '—'}</dd>
      <dd data-testid="token">{s.token ?? '—'}</dd>
      <dd data-testid="error">{s.error ?? '—'}</dd>
      <dd data-testid="loading">{String(s.loading)}</dd>
    </dl>
  );
}

const statusBody = (over: Record<string, unknown> = {}) => ({
  id: WS,
  status: 'ready',
  terminationReason: null,
  container: { status: 'running', previewUrl: null, port: 3000 },
  ...over,
});

/** Route each mocked call by path, the way the real client does. */
function routes(handlers: Record<string, () => unknown>) {
  holder.get.mockImplementation((path: string) => {
    for (const [key, handler] of Object.entries(handlers)) {
      if (path.includes(key)) return Promise.resolve(handler());
    }
    return Promise.reject({ error: 'no route', status: 404 });
  });
}

const paths = () => holder.get.mock.calls.map((c) => c[0] as string);

// A BLOCK BODY, not an expression. `mockReset()` returns the mock, and vitest
// treats anything a `beforeEach` returns as a cleanup hook — so the concise
// form made vitest CALL `api.get()` with no arguments after every test, which
// blew up inside the route matcher and failed six tests for a reason that has
// nothing to do with the code under test.
beforeEach(() => {
  holder.get.mockReset();
});
afterEach(cleanup);

describe('when the workspace is up', () => {
  it('reports ready, the declared port and a freshly minted token', async () => {
    routes({
      '/status': () => statusBody(),
      '/readiness': () => ({ ready: true, bridgeIp: '172.18.0.9' }),
      '/preview-token/': () => ({
        token: 'tok.en',
        ttlSeconds: 3600,
        expiresAt: Date.now() + 3_600_000,
      }),
    });

    render(<Probe />);

    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('true'));
    expect(screen.getByTestId('token').textContent).toBe('tok.en');
    expect(screen.getByTestId('port').textContent).toBe('3000');
    expect(screen.getByTestId('container').textContent).toBe('running');
    expect(screen.getByTestId('reason').textContent).toBe('—');
    expect(screen.getByTestId('loading').textContent).toBe('false');
  });
});

describe('when it is not', () => {
  it('carries the readiness probe’s reason through untouched', async () => {
    routes({
      '/status': () => statusBody({ container: { status: 'stopped', previewUrl: null, port: 3000 } }),
      '/readiness': () => ({ ready: false, reason: 'stopped' }),
    });

    render(<Probe />);

    await waitFor(() => expect(screen.getByTestId('reason').textContent).toBe('stopped'));
    expect(screen.getByTestId('ready').textContent).toBe('false');
    expect(screen.getByTestId('container').textContent).toBe('stopped');
    // Minting a token for a preview there is nothing behind is noise.
    expect(paths().some((p) => p.includes('/preview-token/'))).toBe(false);
  });

  it('turns the readiness route’s 404 into the reason it actually is', async () => {
    routes({
      '/status': () => statusBody({ container: { status: null, previewUrl: null, port: null } }),
    });

    render(<Probe />);

    // The route 404s when no `project_containers` row exists — which IS the
    // reason, and a better one than "request failed".
    await waitFor(() =>
      expect(screen.getByTestId('reason').textContent).toBe('no_container'),
    );
  });

  it('says so when a ready workspace reports no reason at all', async () => {
    routes({
      '/status': () => statusBody(),
      '/readiness': () => ({ ready: false }),
    });

    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('reason').textContent).toBe('unknown'));
  });
});

describe('failures', () => {
  it('surfaces a status-endpoint failure without claiming readiness', async () => {
    holder.get.mockImplementation((path: string) => {
      if (path.includes('/status')) {
        return Promise.reject({ error: 'Session expired', status: 401 });
      }
      if (path.includes('/readiness')) return Promise.resolve({ ready: false, reason: 'stopped' });
      return Promise.reject({ error: 'no route', status: 404 });
    });

    render(<Probe />);

    await waitFor(() => expect(screen.getByTestId('error').textContent).toBe('Session expired'));
    expect(screen.getByTestId('ready').textContent).toBe('false');
  });
});

describe('while the pane is closed', () => {
  it('asks nothing at all', async () => {
    routes({ '/status': () => statusBody(), '/readiness': () => ({ ready: true }) });

    render(<Probe enabled={false} />);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(holder.get).not.toHaveBeenCalled();
    expect(screen.getByTestId('ready').textContent).toBe('false');
  });
});
