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
      <dd data-testid="registered">{s.registered === null ? '—' : String(s.registered)}</dd>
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

// ─────────────────────────────────────────────────────────────────────────────
// T112 — the third question: would the PROXY serve this?
//
// The container row and the readiness probe both answer yes several seconds
// before the preview lane registers, and a pane that framed the lane in that
// window got the proxy's error JSON inside a cross-origin iframe it cannot read.
// `preview.registered` on the status route is the missing half.
// ─────────────────────────────────────────────────────────────────────────────

describe('the preview lane', () => {
  it('carries the status route’s answer through, and it is not readiness', async () => {
    routes({
      '/status': () => statusBody({ preview: { registered: false, source: null, lanes: [] } }),
      '/readiness': () => ({ ready: true }),
      '/preview-token/': () => ({ token: 't', ttlSeconds: 3600, expiresAt: Date.now() + 3_600_000 }),
    });

    render(<Probe />);

    await waitFor(() => expect(screen.getByTestId('registered').textContent).toBe('false'));
    // READY AND NOT SERVING. Both are true at once for a few seconds on every
    // boot, and reporting either one as the other is the defect.
    expect(screen.getByTestId('ready').textContent).toBe('true');
    // The token is still minted: the frame needs it the instant the lane comes
    // up, and minting it is the slow half.
    expect(paths().some((p) => p.includes('/preview-token/'))).toBe(true);
  });

  it('says NOTHING when the API does not, rather than saying no', async () => {
    routes({
      '/status': () => statusBody(),
      '/readiness': () => ({ ready: true }),
      '/preview-token/': () => ({ token: 't', ttlSeconds: 3600, expiresAt: Date.now() + 3_600_000 }),
    });

    render(<Probe />);

    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('true'));
    // An API that predates the field, or a status read that failed. Unknown has
    // to degrade to the pre-T112 behaviour — a client that cannot ask must not
    // refuse to ever show a preview.
    expect(screen.getByTestId('registered').textContent).toBe('—');
  });

  it('keeps asking every 2.5 s while the lane is down, not every 15', async () => {
    vi.useFakeTimers();
    try {
      let registered = false;
      routes({
        '/status': () => statusBody({ preview: { registered, source: null, lanes: [] } }),
        '/readiness': () => ({ ready: true }),
        '/preview-token/': () => ({ token: 't', ttlSeconds: 3600, expiresAt: Date.now() + 3_600_000 }),
      });

      render(<Probe />);
      await vi.advanceTimersByTimeAsync(0);
      const first = paths().filter((p) => p.includes('/status')).length;

      // Dropping to the ready tick the moment the container answers is the
      // eight-minute stall in slow motion: nothing looks again for a quarter of
      // a minute at a time while the lane comes up.
      await vi.advanceTimersByTimeAsync(2_600);
      expect(paths().filter((p) => p.includes('/status')).length).toBe(first + 1);

      // And once it IS up, the poll slows down.
      registered = true;
      await vi.advanceTimersByTimeAsync(2_600);
      const settled = paths().filter((p) => p.includes('/status')).length;
      await vi.advanceTimersByTimeAsync(2_600);
      expect(paths().filter((p) => p.includes('/status')).length).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });
});
