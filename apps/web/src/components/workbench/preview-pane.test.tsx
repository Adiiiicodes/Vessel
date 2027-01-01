/**
 * The preview pane — T088.
 *
 * The claim that matters is the boot state. A cross-origin iframe's status code
 * is not readable from this origin and `onload` fires for the proxy's 503
 * interstitial exactly as it fires for the app — so a pane that guessed from
 * the frame would show "starting…" over a working app, or worse, an error page
 * as if it were the user's. The state comes from the API, and what the pane
 * shows is the API's OWN reason: unmapped reasons are printed verbatim rather
 * than flattened into a friendlier lie.
 *
 * `usePreview` is mocked here and tested on its own in `use-preview.test.tsx`;
 * these are about what the pane does with an answer.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PreviewStatus } from '@/hooks/use-preview';
import { useWorkbenchUi } from '@/stores/workbench-ui';
import { useWorkspaceStore } from '@/stores/workspace';

const holder = vi.hoisted(() => ({
  status: null as unknown as PreviewStatus,
  refresh: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock('@/hooks/use-preview', () => ({
  usePreview: () => holder.status,
}));

import { PreviewPane } from './preview-pane';

const WS = 'ws-abc123';

function status(over: Partial<PreviewStatus> = {}): PreviewStatus {
  holder.refresh = vi.fn();
  return {
    ready: false,
    // Unknown by default, which is what an API that does not report the lane
    // answers — and which every test written before T112 assumed implicitly.
    registered: null,
    reason: null,
    containerStatus: null,
    projectStatus: null,
    terminationReason: null,
    declaredPort: null,
    token: null,
    error: null,
    loading: false,
    refresh: holder.refresh,
    ...over,
  };
}

const open = () =>
  act(() => {
    if (!useWorkbenchUi.getState().previewOpen) useWorkbenchUi.getState().togglePreview();
  });

beforeEach(() => {
  useWorkbenchUi.setState({
    previewOpen: false,
    previewPort: 3000,
    previewPortChosen: false,
    previewWidth: 480,
  });
  holder.status = status();
});
afterEach(cleanup);

describe('the toggle', () => {
  it('renders nothing at all while it is closed', () => {
    render(<PreviewPane workspaceId={WS} />);
    expect(screen.queryByTestId('preview-pane')).toBeNull();
  });

  it('closes itself from its own header', () => {
    open();
    render(<PreviewPane workspaceId={WS} />);
    fireEvent.click(screen.getByTestId('preview-close'));
    expect(useWorkbenchUi.getState().previewOpen).toBe(false);
  });
});

describe('the boot interstitial', () => {
  it('shows the API’s reason, not a guess', () => {
    holder.status = status({
      reason: 'agent_not_serving',
      containerStatus: 'running',
      projectStatus: 'ready',
    });
    open();
    render(<PreviewPane workspaceId={WS} />);

    expect(screen.queryByTestId('preview-frame')).toBeNull();
    expect(screen.getByTestId('preview-reason').textContent).toBe(
      'The container is running, but its agent is not answering yet.',
    );
    expect(screen.getByTestId('preview-container-status').textContent).toBe('running');
  });

  it('prints an unmapped reason verbatim rather than hiding it', () => {
    holder.status = status({ reason: 'ECONNREFUSED 172.18.0.9:8000' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    expect(screen.getByTestId('preview-reason').textContent).toBe(
      'ECONNREFUSED 172.18.0.9:8000',
    );
  });

  it('shows a transport failure ahead of a stale reason', () => {
    holder.status = status({ reason: 'stopped', error: 'Session expired' });
    open();
    render(<PreviewPane workspaceId={WS} />);
    expect(screen.getByTestId('preview-reason').textContent).toBe('Session expired');
  });

  it('says the workspace is stopped, and names the termination reason', () => {
    holder.status = status({
      reason: 'stopped',
      containerStatus: 'stopped',
      projectStatus: 'ready',
      terminationReason: 'idle_timeout',
    });
    open();
    render(<PreviewPane workspaceId={WS} />);

    expect(screen.getByTestId('preview-reason').textContent).toBe(
      'The workspace container is stopped.',
    );
    expect(screen.getByTestId('preview-detail').textContent).toContain('idle_timeout');
  });

  it('asks again on demand', () => {
    holder.status = status({ reason: 'stopped' });
    open();
    render(<PreviewPane workspaceId={WS} />);
    fireEvent.click(screen.getByTestId('preview-retry'));
    expect(holder.refresh).toHaveBeenCalled();
  });
});

describe('the frame', () => {
  it('appears only when the API says ready, with the token in the query', () => {
    holder.status = status({ ready: true, token: 'tok.en', containerStatus: 'running' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    expect(screen.queryByTestId('preview-interstitial')).toBeNull();
    const frame = screen.getByTestId('preview-frame');
    expect(frame.getAttribute('src')).toBe(
      'https://3000-ws-abc123.live.vessel.localhost/?preview_token=tok.en',
    );
  });

  it('is sandboxed for a dev app: its own origin, but no navigating the workbench', () => {
    holder.status = status({ ready: true, token: 't' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    const sandbox = screen.getByTestId('preview-frame').getAttribute('sandbox') ?? '';
    // Without allow-same-origin the frame gets an OPAQUE origin: no
    // localStorage, no HMR WebSocket, no cookies. It is still a different
    // origin from the IDE, so it cannot read this document.
    expect(sandbox).toContain('allow-same-origin');
    expect(sandbox).toContain('allow-scripts');
    expect(sandbox).toContain('allow-forms');
    // A preview must not be able to navigate the workbench away.
    expect(sandbox).not.toContain('allow-top-navigation');
  });

  it('remounts on reload, because a cross-origin frame cannot be told to refresh', () => {
    holder.status = status({ ready: true, token: 't' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    const before = screen.getByTestId('preview-frame');
    fireEvent.click(screen.getByTestId('preview-reload'));
    expect(screen.getByTestId('preview-frame')).not.toBe(before);
    expect(holder.refresh).toHaveBeenCalled();
  });

  it('opens in a new tab WITH the token — the lane is private', () => {
    holder.status = status({ ready: true, token: 'tok.en' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    const link = screen.getByTestId('preview-open');
    expect(link.getAttribute('href')).toContain('preview_token=tok.en');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
  });
});

describe('the address bar', () => {
  it('navigates the frame within the app', () => {
    holder.status = status({ ready: true, token: 't' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    const input = screen.getByTestId('preview-path');
    fireEvent.change(input, { target: { value: 'about' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);

    expect(screen.getByTestId('preview-frame').getAttribute('src')).toBe(
      'https://3000-ws-abc123.live.vessel.localhost/about?preview_token=t',
    );
  });

  it('shows the URL without the token — a credential is not an address', () => {
    holder.status = status({ ready: true, token: 'secret-token' });
    open();
    const { container } = render(<PreviewPane workspaceId={WS} />);
    const footer = container.querySelector('footer')!;
    expect(footer.textContent).toContain('https://3000-ws-abc123.live.vessel.localhost/');
    expect(footer.textContent).not.toContain('secret-token');
  });
});

describe('the port', () => {
  it('is typed into, and moves the frame', () => {
    holder.status = status({ ready: true, token: 't' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    const input = screen.getByTestId('preview-port');
    fireEvent.change(input, { target: { value: '5173' } });
    fireEvent.blur(input);

    expect(useWorkbenchUi.getState().previewPort).toBe(5173);
    expect(screen.getByTestId('preview-frame').getAttribute('src')).toContain(
      'https://5173-ws-abc123',
    );
  });

  it('adopts the port the workspace declared, while nobody has chosen one', () => {
    holder.status = status({ ready: true, token: 't', declaredPort: 4321 });
    open();
    render(<PreviewPane workspaceId={WS} />);

    expect(useWorkbenchUi.getState().previewPort).toBe(4321);
    expect(useWorkbenchUi.getState().previewPortChosen).toBe(false);
  });

  it('does NOT overrule a port the user chose', () => {
    holder.status = status({ ready: true, token: 't', declaredPort: 3000 });
    open();
    const view = render(<PreviewPane workspaceId={WS} />);

    const input = screen.getByTestId('preview-port');
    fireEvent.change(input, { target: { value: '8080' } });
    fireEvent.blur(input);
    expect(useWorkbenchUi.getState().previewPortChosen).toBe(true);

    // A later poll reporting 3000 must not undo "show me 8080".
    view.rerender(<PreviewPane workspaceId={WS} />);
    expect(useWorkbenchUi.getState().previewPort).toBe(8080);
  });

  it('offers the declared port as a one-click switch when it differs', () => {
    holder.status = status({ ready: true, token: 't', declaredPort: 3000 });
    open();
    render(<PreviewPane workspaceId={WS} />);

    fireEvent.change(screen.getByTestId('preview-port'), { target: { value: '9999' } });
    fireEvent.blur(screen.getByTestId('preview-port'));

    fireEvent.click(screen.getByTestId('preview-declared-port'));
    expect(useWorkbenchUi.getState().previewPort).toBe(3000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// T112 — the frame needs TWO yeses
// ─────────────────────────────────────────────────────────────────────────────

describe('the preview lane gate', () => {
  it('does NOT frame a lane the proxy has not registered', () => {
    holder.status = status({
      ready: true,
      registered: false,
      token: 'tok.en',
      containerStatus: 'running',
      projectStatus: 'ready',
    });
    open();
    render(<PreviewPane workspaceId={WS} />);

    // The frame would load `{"error":"Preview not available",
    // "reason":"not_registered"}`, and a cross-origin body is not readable from
    // here — so the pane would have no way to tell that from the application.
    expect(screen.queryByTestId('preview-frame')).toBeNull();
    expect(screen.getByTestId('preview-reason').textContent).toBe(
      'The app is running. Its preview address is still being set up.',
    );
    expect(screen.getByTestId('preview-lane').textContent).toBe('not registered');
    expect(screen.getByTestId('preview-state').getAttribute('data-serving')).toBe('false');
  });

  it('frames it once both answers agree', () => {
    holder.status = status({ ready: true, registered: true, token: 'tok.en' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    expect(screen.queryByTestId('preview-interstitial')).toBeNull();
    expect(screen.getByTestId('preview-frame')).toBeTruthy();
    expect(screen.getByTestId('preview-state').getAttribute('data-serving')).toBe('true');
  });

  it('mounts a NEW document when the lane comes back', () => {
    holder.status = status({ ready: true, registered: true, token: 't' });
    open();
    const view = render(<PreviewPane workspaceId={WS} />);
    const before = screen.getByTestId('preview-frame');

    // The lane lapses — its Redis key has a TTL, and a resume rewrites it.
    holder.status = status({ ready: true, registered: false, token: 't' });
    view.rerender(<PreviewPane workspaceId={WS} />);
    expect(screen.queryByTestId('preview-frame')).toBeNull();

    holder.status = status({ ready: true, registered: true, token: 't' });
    view.rerender(<PreviewPane workspaceId={WS} />);
    // A frame that loaded the proxy's error page can never reload itself. It
    // does not have to: it was unmounted while the lane was down, so what comes
    // back is a new document rather than a dead one nobody can refresh.
    expect(screen.getByTestId('preview-frame')).not.toBe(before);
  });

  it('an API that does not report the lane behaves exactly as it did before', () => {
    holder.status = status({ ready: true, registered: null, token: 't' });
    open();
    render(<PreviewPane workspaceId={WS} />);

    // Unknown is not "no". Refusing to show a preview because a field is missing
    // would break every deployment whose API is older than its web container —
    // which is the standing hazard `packages/contract` already has (M4 defect 10).
    expect(screen.getByTestId('preview-frame')).toBeTruthy();
    expect(screen.getByTestId('preview-state').getAttribute('data-serving')).toBe('true');
  });
});

describe('the container state it hands the status bar', () => {
  it('moves a fresh workspace from starting to running once the container runs', () => {
    useWorkspaceStore.getState().setContainerState('starting');
    holder.status = status({ containerStatus: 'running', projectStatus: 'ready' });
    open();
    render(<PreviewPane workspaceId={WS} />);
    expect(useWorkspaceStore.getState().containerState).toBe('running');
  });

  it('leaves a hub-reported hibernation alone', () => {
    useWorkspaceStore.getState().setContainerState('hibernating');
    holder.status = status({ containerStatus: 'running' });
    open();
    render(<PreviewPane workspaceId={WS} />);
    expect(useWorkspaceStore.getState().containerState).toBe('hibernating');
  });
});
