// Single source of truth for the iframe preview URL handed to the frontend
// (project detail, resume response, and the pipeline's sandbox_ready event).
//
// Resolution order, highest precedence first:
//   1. PER-PROJECT SUBDOMAIN (preview.hostSuffix set) — the proper preview:
//      `<scheme>://<projectId><hostSuffix>/`, e.g.
//      `https://<id>.testing.preview.microdolphin.com/`. Served by the
//      PreviewProxyServer (host-based routing), which strips X-Frame-Options /
//      CSP so the app can frame it. Each project gets its own origin, so the
//      app's dev server lives at the subdomain ROOT — root-relative asset URLs
//      and HMR "just work" (the win over the legacy path-based proxy).
//   2. LEGACY PATH PROXY (previewBaseUrl set) — `<base>/<projectId>`, served by
//      the Fastify `/sandbox/proxy/:id/*` route. Kept as a fallback.
//   3. DIRECT HOST:PORT (neither set) — local dev: `http://<host>:<port>/`.
export interface PreviewUrlConfig {
  /** Wildcard preview suffix incl. leading dot, e.g. '.testing.preview.microdolphin.com'. */
  hostSuffix: string;
  /** Scheme for the subdomain URL ('https' prod, 'http' local nip.io). */
  publicScheme: string;
  /** Legacy path-based proxy prefix, e.g. 'https://preview.microdolphin.com/sandbox/proxy'. */
  previewBaseUrl: string;
  /** Direct-host fallback (local dev), e.g. 'localhost'. */
  previewHost: string;
}

export function buildPreviewUrl(
  projectId: string,
  previewPort: number,
  cfg: PreviewUrlConfig,
): string {
  const suffix = (cfg.hostSuffix || '').trim();
  if (suffix) {
    const scheme = (cfg.publicScheme || 'https').trim();
    return `${scheme}://${projectId}${suffix}/`;
  }
  const base = (cfg.previewBaseUrl || '').trim();
  if (base) {
    return `${base.replace(/\/$/, '')}/${projectId}`;
  }
  const host = cfg.previewHost || 'localhost';
  return `http://${host}:${previewPort}/`;
}

/**
 * Browser URL of the MOBILE (Expo web) preview of a DUAL web+mobile project.
 *
 * A dual project lays its two apps out as `/app/website` + `/app/mobile-app` in
 * ONE container, so both dev servers are live at once and each needs its own
 * origin. The web app keeps the bare `<projectId><suffix>` host; the mobile app
 * gets `mobile-<projectId><suffix>` — exactly mirroring the `api-<projectId>`
 * companion-backend lane, and for the same reason: `mobile-` + the projectId
 * UUID is still a SINGLE DNS label (no dot), so it matches the SAME wildcard TLS
 * cert + nginx `server_name ~^[^.]+\.…$` as the preview subdomain. No new cert,
 * no new DNS record.
 *
 * Unlike the OPEN `api-` lane this one IS preview-token gated, identically to the
 * bare web host: it is an in-app iframe, not something a phone has to reach, and
 * the token is project-bound — so the SAME token authorizes both tabs.
 *
 * LOCAL DEV (no suffix): the host-published mobile dev-server port.
 * Returned WITH a trailing slash — it is a page, like buildPreviewUrl.
 */
export function buildMobilePreviewUrl(
  projectId: string,
  mobilePort: number,
  cfg: PreviewUrlConfig,
): string {
  const suffix = (cfg.hostSuffix || '').trim();
  if (suffix) {
    const scheme = (cfg.publicScheme || 'https').trim();
    return `${scheme}://mobile-${projectId}${suffix}/`;
  }
  const host = cfg.previewHost || 'localhost';
  return `http://${host}:${mobilePort}/`;
}

/**
 * Public base URL of a mobile app's companion API backend (container :5000).
 *
 * PROD (hostSuffix set): an OPEN, per-project API subdomain
 *   `<scheme>://api-<projectId><hostSuffix>`, e.g.
 *   `https://api-<id>.testing.preview.microdolphin.com`.
 *   `api-` + the projectId UUID is still a SINGLE DNS label (no dot), so it
 *   matches the SAME wildcard TLS cert + nginx server_name as the preview
 *   subdomain — no new cert/DNS. The preview proxy routes the `api-` host to the
 *   container's backend port and skips the preview-token gate (open to all), so a
 *   built APK on a real phone can reach it without any token.
 * LOCAL DEV (no suffix): the host-published backend port, `http://<host>:<port>`.
 *
 * Returned WITHOUT a trailing slash — it is an API base the app appends paths to.
 */
export function buildBackendUrl(
  projectId: string,
  backendPort: number,
  cfg: PreviewUrlConfig,
): string {
  const suffix = (cfg.hostSuffix || '').trim();
  if (suffix) {
    const scheme = (cfg.publicScheme || 'https').trim();
    return `${scheme}://api-${projectId}${suffix}`;
  }
  const host = cfg.previewHost || 'localhost';
  return `http://${host}:${backendPort}`;
}

/**
 * STABLE, BOOKMARKABLE admin-panel URL for a project: `admin-<projectId><suffix>`.
 *
 * `admin-` + the UUID is still a single DNS label, so it matches the SAME wildcard
 * cert and the same nginx `~^[^.]+\.<suffix>$` server_name as the preview, `api-`
 * and `mobile-` lanes — no new DNS record and no new certificate. The preview
 * proxy's admin lane (preview-proxy.server.ts) forwards it to the admin runtime
 * and rewrites `/` → `/p/<projectId>`, so the panel lives at the ROOT of its own
 * per-project origin.
 *
 * This URL is ADDRESSING ONLY — it carries no authority. Arriving on it without a
 * session bounces through the same 60s handoff mint the shared host uses; see the
 * re-entry comment on the admin lane.
 *
 * Falls back to the shared-host handoff form (`<runtimeUrl>/p/<id>`) when no
 * preview suffix is configured (local dev), and returns null when neither is
 * configured — the caller then omits the field rather than advertising a URL that
 * resolves nowhere.
 *
 * Returned WITHOUT a trailing slash.
 */
export function buildAdminPanelUrl(
  projectId: string,
  cfg: Pick<PreviewUrlConfig, 'hostSuffix' | 'publicScheme'>,
  runtimeUrl: string,
): string | null {
  const suffix = (cfg.hostSuffix || '').trim();
  if (suffix) {
    const scheme = (cfg.publicScheme || 'https').trim();
    return `${scheme}://admin-${projectId}${suffix}`;
  }
  const base = (runtimeUrl || '').trim().replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/p/${encodeURIComponent(projectId)}`;
}
