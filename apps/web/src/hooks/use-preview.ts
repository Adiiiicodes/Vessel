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
 *   `GET /projects/:id/status`      — the project row and the container row:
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
 * WHAT NEITHER OF THEM ANSWERS, honestly: whether the dev server inside the
 * container has finished compiling. `checkReady` probes the AGENT (`GET /config`
 * on the container), and its own header says so — "the agent is up" is not the
 * same question as "my preview is serving". The proxy knows, and says so in the
 * 503 body it returns to the IFRAME (`preview_dev_server_booting`), which this
 * origin cannot read. So the pane shows the frame once the container is ready
 * and the proxy's own interstitial covers the last few seconds of compiling.
 * Closing that gap needs the readiness key (`sandbox:ready:{id}`) exposed on an
 * endpoint the app can call; it is written down in the log rather than faked.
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
     * cookie — for `.microdolphin.com`, hard-coded in the route. That domain
     * does not cover this deployment's preview host, so the cookie never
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

      try {
        const status = await api.get<ProjectStatusResponse>(
          `/projects/${workspaceId}/status`,
        );
        if (cancelled) return;
        setProjectStatus(status.status);
        setTerminationReason(status.terminationReason);
        setContainerStatus(status.container.status);
        setDeclaredPort(status.container.port);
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

      if (nextReady) await ensureToken();

      if (cancelled) return;
      setLoading(false);
      timer = setTimeout(
        () => void poll(),
        nextReady ? POLL_READY_MS : POLL_BOOTING_MS,
      );
    };

    void poll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [workspaceId, enabled, nonce]);

  return {
    ready,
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
