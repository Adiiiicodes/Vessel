/**
 * Is the preview serving, and if not, why — asked of the API rather than guessed.
 *
 * WHY THIS POLLS INSTEAD OF WATCHING THE IFRAME. The preview lane is a
 * different origin (`https://<port>-<id>.live.vessel.localhost`), so nothing
 * about the frame's load is readable from here: no status code, no body, and
 * `onload` fires for the proxy's 503 interstitial exactly as it fires for the
 * app. A pane that decided "it is up" from `onload` would show a booting
 * message as if it were the user's application. So readiness is asked of the
 * API, which knows.
 *
 * TWO ENDPOINTS, BECAUSE THEY ANSWER DIFFERENT QUESTIONS:
 *
 *   `GET /workspaces/:id/status`    — the workspace row and the container row:
 *                                     `container.status`, `container.port` (the
 *                                     port the workspace actually declared) and
 *                                     `terminationReason`.
 *   `GET /sandbox/:id/readiness`    — a live probe of the in-container agent,
 *                                     cached 5 s in Redis. This is the one that
 *                                     carries a REASON: `no_container`,
 *                                     `stopped`, `failed`, `destroyed`,
 *                                     `bridge_ip_unresolved`, `agent_not_serving`,
 *                                     or the probe's own error message.
 *
 * A THIRD QUESTION, ADDED IN T112: WOULD THE PROXY SERVE THIS AT ALL?
 *
 *   `GET /workspaces/:id/status` → `preview.registered` — whether the preview
 *                                   PROXY can resolve a lane for this workspace
 *                                   right now, asked of the two sources it
 *                                   consults (`preview:target:{id}`, then the
 *                                   container-state cache).
 *
 * The lane registers SEPARATELY from the container coming up and can be several
 * seconds behind it. Both answers above say yes in that window, so a pane that
 * mounted on them framed `{"error":"Preview not available","reason":
 * "not_registered"}` — and because a cross-origin body is not readable from
 * here, it had no way to tell that from the user's application and simply sat
 * there. T111 watched that JSON for eight minutes with a healthy dev server
 * behind it. `registered` is the missing half, and it is why the gate is the
 * API's answer rather than anything about the frame.
 *
 * `registered` is `null` when the API did not say — an older build, or a status
 * read that failed. Unknown is NOT "no": a client that cannot ask keeps doing
 * what it did before, which is mount on readiness alone.
 *
 * WHAT STILL NOBODY ANSWERS, honestly: whether the dev server inside the
 * container has finished compiling. `checkReady` probes the AGENT (`GET /config`
 * on the container), and its own header says so — "the agent is up" is not the
 * same question as "my preview is serving". The proxy knows, and says so in the
 * 503 body it returns to the IFRAME (`preview_dev_server_booting`), which this
 * origin cannot read. So the proxy's own self-refreshing interstitial covers the
 * last few seconds of compiling, which is a page that says what it is doing
 * rather than a JSON error that says nothing.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { api, isApiError } from '@/lib/api-client';

/** While the preview is down, ask often; while it is up, tick over slowly. */
const POLL_BOOTING_MS = 2_500;
const POLL_READY_MS = 15_000;
/** Re-mint the preview token this long before it expires. */
const TOKEN_REFRESH_MARGIN_MS = 60_000;

interface ProjectStatusResponse {
  id: string;
  status: string;
  terminationReason: string | null;
  container: {
    status: string | null;
    previewUrl: string | null;
    port: number | null;
  };
  /** T112. Optional on the wire: an API that predates it says nothing. */
  preview?: {
    registered: boolean;
    source: 'registry' | 'container' | null;
    lanes: string[];
  };
}

interface ReadinessResponse {
  ready: boolean;
  reason?: string;
  bridgeIp?: string;
}

interface PreviewTokenResponse {
  token: string;
  ttlSeconds: number;
  expiresAt: number;
}

export interface PreviewStatus {
  /** True when the container is running and its agent answers. */
  ready: boolean;
  /**
   * True when the preview PROXY can resolve a lane for this workspace.
   *
   * `null` means the API did not say, and callers must read that as "carry on"
   * rather than as "no" — see the header. `false` is a real answer: the frame
   * would load the proxy's error JSON.
   */
  registered: boolean | null;
  /** The API's own machine reason for not being ready. Never invented here. */
  reason: string | null;
  /** `running`, `stopped`, `failed`, … straight from `project_containers`. */
  containerStatus: string | null;
  /** The project row's status — `ready`, `generating`, `terminated`, … */
  projectStatus: string | null;
  terminationReason: string | null;
  /** The port the workspace declared, when the API exposes one. */
  declaredPort: number | null;
  /** The signed, project-bound preview token. Null until it has been minted. */
  token: string | null;
  /** A transport failure asking any of the three questions. */
  error: string | null;
  /** True until the first answer of any kind has arrived. */
  loading: boolean;
  /** Ask again now. */
  refresh(): void;
}

export function usePreview(workspaceId: string, enabled: boolean): PreviewStatus {
  const [ready, setReady] = useState(false);
  const [registered, setRegistered] = useState<boolean | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [containerStatus, setContainerStatus] = useState<string | null>(null);
  const [projectStatus, setProjectStatus] = useState<string | null>(null);
  const [terminationReason, setTerminationReason] = useState<string | null>(null);
  const [declaredPort, setDeclaredPort] = useState<number | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);

  /** When the current token stops being accepted. 0 ⇒ we have none. */
  const tokenExpiry = useRef(0);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!enabled || !workspaceId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    /**
     * The token is minted by `GET /sandbox/preview-token/:id`, which also SETS a
     * cookie — for the SOURCE PLATFORM's own domain, hard-coded in the
     * route. It does not cover this deployment's preview host, so it never
     * arrives and the body's token is the one that works. See `lib/preview-url.ts`.
     */
    const ensureToken = async () => {
      if (tokenExpiry.current - Date.now() > TOKEN_REFRESH_MARGIN_MS) return;
      try {
        const res = await api.get<PreviewTokenResponse>(
          `/sandbox/preview-token/${workspaceId}`,
        );
        if (cancelled) return;
        tokenExpiry.current = res.expiresAt;
        setToken(res.token);
      } catch (err) {
        if (cancelled) return;
        // A 404 here means there is no container yet, which the readiness probe
        // reports properly. Only a real failure is worth showing.
        if (isApiError(err) && err.status === 404) return;
        setToken(null);
        tokenExpiry.current = 0;
        setError(isApiError(err) ? err.error : 'Could not mint a preview token');
      }
    };

    const poll = async () => {
      let nextReady = false;
      // The LANE, for this tick only. `null` — an API that does not report it,
      // or a status read that failed — leaves the last known answer on the
      // state and is treated here as "carry on", so a blip cannot unmount a
      // frame that is working.
      let lane: boolean | null = null;

      try {
        const status = await api.get<ProjectStatusResponse>(
          `/workspaces/${workspaceId}/status`,
        );
        if (cancelled) return;
        setProjectStatus(status.status);
        setTerminationReason(status.terminationReason);
        setContainerStatus(status.container.status);
        setDeclaredPort(status.container.port);
        if (status.preview) {
          lane = status.preview.registered;
          setRegistered(lane);
        }
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setError(isApiError(err) ? err.error : 'Could not read the workspace status');
      }

      try {
        const readiness = await api.get<ReadinessResponse>(
          `/sandbox/${workspaceId}/readiness`,
        );
        if (cancelled) return;
        nextReady = readiness.ready;
        setReady(readiness.ready);
        setReason(readiness.ready ? null : (readiness.reason ?? 'unknown'));
      } catch (err) {
        if (cancelled) return;
        nextReady = false;
        setReady(false);
        // The route 404s when no `project_containers` row exists — which IS the
        // reason, and a more precise one than "request failed".
        setReason(isApiError(err) && err.status === 404 ? 'no_container' : 'probe_failed');
      }

      // The token is minted on READINESS, not on the lane: the frame needs it
      // the instant the lane comes up, and minting it is the slow half.
      if (nextReady) await ensureToken();

      if (cancelled) return;
      setLoading(false);
      // ASK OFTEN WHILE THE LANE IS STILL DOWN. Dropping to the 15-second tick
      // the moment readiness says yes is the eight-minute stall in slow motion:
      // the container is up, the lane is not, and nothing is going to look
      // again for a quarter of a minute at a time.
      const serving = nextReady && lane !== false;
      timer = setTimeout(() => void poll(), serving ? POLL_READY_MS : POLL_BOOTING_MS);
    };

    void poll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [workspaceId, enabled, nonce]);

  return {
    ready,
    registered,
    reason,
    containerStatus,
    projectStatus,
    terminationReason,
    declaredPort,
    token,
    error,
    loading,
    refresh,
  };
}
