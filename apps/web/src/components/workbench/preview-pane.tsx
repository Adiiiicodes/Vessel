/**
 * The preview pane: the workspace's own dev server, in the IDE.
 *
 * WHERE IT LIVES, and why it is not a side-bar view. The activity bar's views
 * are 260 pixels wide and the panel is a third of the window tall; neither is a
 * place to look at a web page. So the preview is a COLUMN of the editor area,
 * beside the editor rather than inside it, toggled from the activity bar and
 * resizable — which is what every environment that has one does, and what makes
 * "edit on the left, watch on the right" possible at all.
 *
 * WHAT THE IFRAME IS ALLOWED TO DO. `allow-same-origin` is granted, and that
 * deserves a sentence rather than a shrug: it does NOT give the frame this
 * origin, it gives it its OWN origin — `https://<port>-<id>.live.vessel.localhost`
 * — instead of the opaque one a sandbox otherwise forces. Without it the app
 * inside cannot use `localStorage`, cannot open its HMR WebSocket, and cannot
 * set a cookie, so no dev server works. The frame is still a different
 * origin from the IDE, so it cannot read this document, and `allow-top-navigation`
 * is deliberately NOT granted: a preview must not be able to navigate the
 * workbench away.
 *
 * THE BOOT STATE COMES FROM THE API, not from the frame. See `useWorkspace`'s
 * sibling `hooks/use-preview.ts` — a cross-origin frame's status code is not
 * readable, and `onload` fires for the proxy's 503 interstitial exactly as it
 * fires for the app.
 *
 * WHICH IS WHY THE FRAME NEEDS TWO YESES (T112). The container being ready and
 * the preview LANE being registered with the proxy are different events, and the
 * second can be seconds behind the first. Mounting on readiness alone framed the
 * proxy's `{"error":"Preview not available","reason":"not_registered"}` — an
 * unreadable body, so the pane had nothing to react to and sat on it: T111
 * measured eight minutes of that over a healthy dev server. `serving` is the
 * conjunction of the two.
 *
 * A frame that loaded the error page can never reload itself, and it does not
 * have to: while the lane is down the iframe is UNMOUNTED — the interstitial is
 * in its place — so the lane coming back mounts a new document rather than
 * leaving a dead one on the screen. What recovers the case is therefore the
 * gate plus the hook's own tick, which stays at the fast 2.5-second interval
 * until the lane answers instead of dropping to 15 the moment the container is
 * ready.
 */

'use client';

import { useWorkspaceStore } from '@/stores/workspace';
import { useAgentStore } from '@/stores/agent';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ExternalLink, RotateCw, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { usePreview, type PreviewStatus } from '@/hooks/use-preview';
import { useRenderCount } from '@/hooks/use-render-count';
import { parsePort, previewPath, previewUrl } from '@/lib/preview-url';
import { cn } from '@/lib/utils';
import {
  PREVIEW_MAX_WIDTH,
  PREVIEW_MIN_WIDTH,
  useWorkbenchUi,
} from '@/stores/workbench-ui';

/**
 * The API's machine reasons, in English.
 *
 * The map is deliberately partial: an unknown reason is SHOWN, verbatim, rather
 * than flattened into "Starting…". A reason nobody has written a sentence for
 * is exactly the one worth reading.
 */
const REASONS: Record<string, string> = {
  no_container: 'No sandbox container exists for this workspace yet.',
  stopped: 'The workspace container is stopped.',
  failed: 'The workspace container failed to start.',
  destroyed: 'The workspace container has been destroyed.',
  bridge_ip_unresolved:
    'The container has no network address yet. It is still coming up.',
  agent_not_serving: 'The container is running, but its agent is not answering yet.',
  probe_failed: 'The readiness probe could not reach the API.',
  unknown: 'The API reported the workspace as not ready, without a reason.',
};


/** How long after the workspace is ready the brief's run may take to appear. */
const BRIEF_GRACE_MS = 45_000;

export function PreviewPane({ workspaceId }: { workspaceId: string }) {
  useRenderCount('preview-pane');

  const open = useWorkbenchUi((s) => s.previewOpen);
  const port = useWorkbenchUi((s) => s.previewPort);
  const width = useWorkbenchUi((s) => s.previewWidth);
  const setPort = useWorkbenchUi((s) => s.setPreviewPort);
  const setWidth = useWorkbenchUi((s) => s.setPreviewWidth);
  const togglePreview = useWorkbenchUi((s) => s.togglePreview);

  const status = usePreview(workspaceId, open);

  // Tell the rest of the workbench (the agent panel's pending brief) that this
  // boot is over. ponytail: only the preview polls the status; a closed preview
  // leaves the brief spinner up, add a status poll to the workspace store if that matters.
  const setContainerState = useWorkspaceStore((s) => s.setContainerState);
  useEffect(() => {
    if (status.projectStatus === 'failed') setContainerState('error');
  }, [status.projectStatus, setContainerState]);

  // A fresh workspace joins while its row is still provisioning, so the hub says
  // `starting`, and it only polls for the change during a resume. Close that
  // gap from the status this pane already polls. Later transitions (hibernate,
  // resume) still come from the hub.
  useEffect(() => {
    const current = useWorkspaceStore.getState().containerState;
    if (status.containerStatus === 'running' && (current === 'starting' || current === 'unassigned')) {
      setContainerState('running');
    }
  }, [status.containerStatus, setContainerState]);

  // The server starts the brief's run the moment the workspace is ready. If none
  // has shown up well after that, it is not coming (the server logged why):
  // give the brief back as a draft so one click sends it.
  const releasePendingBrief = useAgentStore((s) => s.releasePendingBrief);
  const workspaceUp = status.projectStatus === 'ready' || status.projectStatus === 'ready_with_warnings';
  useEffect(() => {
    if (!workspaceUp) return;
    const id = setTimeout(releasePendingBrief, BRIEF_GRACE_MS);
    return () => clearTimeout(id);
  }, [workspaceUp, releasePendingBrief]);

  const [path, setPath] = useState('/');
  const [draftPath, setDraftPath] = useState('/');
  const [portDraft, setPortDraft] = useState(String(port));
  /** Bumped to remount the iframe. A cross-origin frame cannot be told to reload. */
  const [reloadKey, setReloadKey] = useState(0);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  // The port field is a DRAFT the user types into, and the store's port can
  // also move underneath it — the workspace's declared port arriving, or the
  // one-click switch below. Reconciling that in an effect is a cascading render
  // (and `react-hooks/set-state-in-effect` says so); adjusting it during render
  // is React's own documented answer for "state derived from a prop that must
  // still be editable".
  const [lastPort, setLastPort] = useState(port);
  if (port !== lastPort) {
    setLastPort(port);
    setPortDraft(String(port));
  }

  // The workspace's declared port is a better default than 3000, and it only
  // overrides while the user has not chosen one themselves.
  const declared = status.declaredPort;
  useEffect(() => {
    if (declared && !useWorkbenchUi.getState().previewPortChosen) {
      setPort(declared, false);
    }
  }, [declared, setPort]);

  /**
   * BOTH ANSWERS, and `null` is not a no.
   *
   * `registered` is null when the API did not report it, which is what an older
   * build answers; in that case this degrades to exactly the pre-T112
   * behaviour rather than refusing to ever show a preview.
   */
  const serving = status.ready && status.registered !== false;

  const src = useMemo(
    () => previewUrl(workspaceId, port, path, status.token),
    [workspaceId, port, path, status.token],
  );

  /** What the user sees in the address bar: no token, no origin noise. */
  const displayUrl = useMemo(
    () => previewUrl(workspaceId, port, path, null),
    [workspaceId, port, path],
  );

  const reload = useCallback(() => {
    // `frame.contentWindow.location.reload()` throws across origins and
    // re-assigning `src` is unreliable when the URL has not changed, so the
    // frame is remounted. It loses the app's own history, which is the honest
    // cost of not being able to talk to it.
    setReloadKey((k) => k + 1);
    status.refresh();
  }, [status]);

  const commitPath = useCallback(() => {
    const next = previewPath(draftPath);
    setDraftPath(next);
    setPath(next);
  }, [draftPath]);

  const commitPort = useCallback(() => {
    const next = parsePort(portDraft, port);
    setPortDraft(String(next));
    setPort(next, true);
  }, [portDraft, port, setPort]);

  if (!open) return null;

  return (
    <div
      ref={paneRef}
      data-testid="preview-pane"
      // ABOVE THE EDITOR, and opaque from edge to edge (the handle included).
      // Monaco sizes itself in pixels, and until it has been told its column
      // is narrower, its minimap and scrollbar (z-index 5 and 11) sit where
      // this pane now is and would be drawn over it.
      className="relative z-20 flex h-full shrink-0"
      style={{ width }}
    >
      {/*
        The handle drags the pane's LEFT edge, so the width is the distance from
        the pointer to the pane's right edge. Pointer capture rather than a
        window listener: the iframe swallows pointer events the moment the
        cursor crosses into it, and a drag that stops when it reaches the thing
        being resized is not a resize.
      */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize preview"
        aria-valuenow={width}
        aria-valuemin={PREVIEW_MIN_WIDTH}
        aria-valuemax={PREVIEW_MAX_WIDTH}
        tabIndex={0}
        data-testid="preview-resize"
        onPointerDown={(event) => {
          dragging.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!dragging.current) return;
          const right = paneRef.current?.getBoundingClientRect().right ?? 0;
          setWidth(right - event.clientX);
        }}
        onPointerUp={(event) => {
          dragging.current = false;
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 40 : 10;
          if (event.key === 'ArrowLeft') {
            event.preventDefault();
            setWidth(width + step);
          } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            setWidth(width - step);
          }
        }}
        className={cn(
          'w-1 shrink-0 cursor-col-resize bg-vessel-bg transition-colors',
          'hover:bg-vessel-accent/60 focus-visible:bg-vessel-accent/60 focus-visible:outline-none active:bg-vessel-accent/60',
        )}
      />

    <section
      aria-label="Preview"
      className="flex h-full min-w-0 flex-1 flex-col border-l border-vessel-line"
    >
      <header className="flex h-10 shrink-0 items-center gap-x-1.5 border-b border-vessel-line bg-vessel-surface px-2">
        <label className="sr-only" htmlFor="preview-port">
          Port
        </label>
        <input
          id="preview-port"
          data-testid="preview-port"
          value={portDraft}
          inputMode="numeric"
          onChange={(event) => setPortDraft(event.target.value)}
          onBlur={commitPort}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
          title={
            declared
              ? `The workspace declared port ${declared}`
              : 'The API has not reported a declared port'
          }
          className="chrome-input w-16 shrink-0 px-1.5 text-center font-mono text-xs tabular-nums"
        />
        {declared !== null && declared !== port && (
          <button
            type="button"
            data-testid="preview-declared-port"
            onClick={() => setPort(declared, true)}
            title={`Switch to the workspace's declared port (${declared})`}
            className="chip shrink-0 font-mono tabular-nums transition-colors hover:bg-vessel-text/[0.15] hover:text-vessel-text"
          >
            {declared}
          </button>
        )}

        <label className="sr-only" htmlFor="preview-path">
          Path
        </label>
        <input
          id="preview-path"
          data-testid="preview-path"
          value={draftPath}
          onChange={(event) => setDraftPath(event.target.value)}
          onBlur={commitPath}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') setDraftPath(path);
          }}
          spellCheck={false}
          className="chrome-input min-w-0 flex-1 font-mono text-xs"
        />

        <button
          type="button"
          aria-label="Reload preview"
          title="Reload"
          data-testid="preview-reload"
          onClick={reload}
          className="icon-btn"
        >
          <RotateCw className="size-4" aria-hidden="true" />
        </button>
        <a
          href={src}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open preview in a new tab"
          title="Open in a new tab"
          data-testid="preview-open"
          className="icon-btn"
        >
          <ExternalLink className="size-4" aria-hidden="true" />
        </a>
        <button
          type="button"
          aria-label="Close preview"
          title="Close preview"
          data-testid="preview-close"
          onClick={togglePreview}
          className="icon-btn"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </header>

      <div className="relative min-h-0 flex-1 bg-vessel-bg">
        {serving ? (
          <iframe
            key={`${reloadKey}:${src}`}
            ref={frameRef}
            data-testid="preview-frame"
            title="Workspace preview"
            src={src}
            // See the header. `allow-same-origin` gives the frame ITS OWN
            // origin, not this one, and is what makes a dev server work.
            // `allow-top-navigation` is withheld on purpose.
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"
            allow="clipboard-write; fullscreen; geolocation 'none'; camera 'none'; microphone 'none'"
            referrerPolicy="no-referrer"
            // WHITE, AND NOT A TOKEN. A frame is see-through until its page
            // paints a background, and a page that sets none is counting on
            // the browser's white canvas. On the workbench's own background a
            // plain page would be black text on dark green.
            className="size-full border-0 bg-white"
          />
        ) : (
          <Interstitial status={status} displayUrl={displayUrl} onRetry={reload} />
        )}
      </div>

      <footer className="flex h-6 shrink-0 items-center gap-x-2 border-t border-vessel-line bg-vessel-surface px-2.5 font-mono text-[0.6875rem] text-vessel-muted">
        <span
          data-testid="preview-state"
          data-serving={String(serving)}
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            serving ? 'bg-vessel-ok' : 'bg-vessel-warn',
          )}
        />
        <span className="truncate" title={displayUrl}>
          {displayUrl}
        </span>
      </footer>
    </section>
    </div>
  );
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function Interstitial({
  status,
  displayUrl,
  onRetry,
}: {
  status: PreviewStatus;
  displayUrl: string;
  onRetry: () => void;
}) {
  // The project row can fail (a dev server that missed its boot budget) while
  // the container itself still answers, so readiness alone would wait forever.
  const bootFailed = status.projectStatus === 'failed';
  const fatal =
    bootFailed ||
    status.reason === 'no_container' ||
    status.reason === 'failed' ||
    status.reason === 'destroyed';

  // The container answered and the proxy will not serve it yet. This is its own
  // sentence rather than a readiness reason, because the readiness route never
  // said anything was wrong — it is the OTHER question that is still answering no.
  const laneWaiting = status.ready && status.registered === false;

  // Seconds since this screen appeared. A boot can take minutes, and a number
  // that moves says the page has not frozen.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <div
      data-testid="preview-interstitial"
      className="flex h-full flex-col items-center justify-center px-6 text-center"
    >
      <p className="display text-2xl text-vessel-text">
        {status.loading ? 'Asking the workspace…' : fatal ? 'No preview to show' : 'Starting the preview…'}
      </p>

      {/* The API's own reason. An unmapped reason is shown verbatim rather
          than replaced by a friendlier lie. */}
      <p data-testid="preview-reason" className="mt-3 max-w-sm text-sm text-vessel-muted">
        {status.error ??
          (bootFailed
            ? 'The workspace did not finish booting. Create it again from the dashboard.'
            : laneWaiting
            ? 'The app is running. Its preview address is still being set up.'
            : status.reason
              ? (REASONS[status.reason] ?? status.reason)
              : 'Waiting for a reply…')}
      </p>

      {!fatal && !status.loading && (
        <p data-testid="preview-elapsed" className="mt-2 text-xs tabular-nums text-vessel-dim">
          Waiting for {formatElapsed(elapsed)}
        </p>
      )}

      {/* Collapsed: the raw fields help someone debugging, not someone
          watching a workspace boot. */}
      <details className="mt-6 max-w-full text-xs text-vessel-dim">
        <summary className="cursor-pointer select-none text-vessel-muted">Details</summary>
        <dl
          data-testid="preview-detail"
          className="mt-2 grid max-w-full grid-cols-[auto_minmax(0,auto)] gap-x-4 gap-y-1 text-left text-xs text-vessel-dim [&_dd]:font-mono [&_dt]:text-vessel-muted"
        >
          <dt>container</dt>
          <dd data-testid="preview-container-status">{status.containerStatus ?? '—'}</dd>
          <dt>project</dt>
          <dd>{status.projectStatus ?? '—'}</dd>
          {status.terminationReason && (
            <>
              <dt>terminated</dt>
              <dd>{status.terminationReason}</dd>
            </>
          )}
          <dt>reason</dt>
          <dd>{status.reason ?? '—'}</dd>
          <dt>lane</dt>
          <dd data-testid="preview-lane">
            {status.registered === null ? '—' : status.registered ? 'registered' : 'not registered'}
          </dd>
          <dt>url</dt>
          <dd className="max-w-[16rem] truncate">{displayUrl}</dd>
        </dl>
      </details>

      <Button
        type="button"
        variant="secondary"
        size="sm"
        data-testid="preview-retry"
        onClick={onRetry}
        className="mt-6"
      >
        Check again
      </Button>
    </div>
  );
}
