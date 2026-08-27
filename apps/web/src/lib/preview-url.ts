/**
 * The preview lane's URL grammar, and the token that gets through its gate.
 *
 * THE GRAMMAR IS ONE DNS LABEL: `<port>-<workspaceId>.live.vessel.localhost`.
 * The edge routes `*.live.vessel.localhost` to the preview proxy, which reads
 * the workspace id back out of the Host header
 * (`extractProjectIdFromHost` in the API's `preview-proxy.util.ts`), so the
 * port and the id have to share a label — `3000.<id>.live…` would be a
 * different host and a wildcard certificate away.
 *
 * THE LANE IS PRIVATE. Without a token the proxy answers 401. There are two
 * ways to present one and only one of them works here:
 *
 *   1. The cookie. `GET /sandbox/preview-token/:projectId` sets
 *      `preview_<projectId>` with **`domain: '.microdolphin.com'`** — read the
 *      route, it is hard-coded. That domain does not cover
 *      `*.live.vessel.localhost`, so in this deployment the browser never sends
 *      it and the cookie path is dead. It is not a bug to fix here: the same
 *      route returns the token in its body precisely because the cookie is
 *      third-party (and blocked or partitioned) whenever the app and the
 *      preview are on different registrable domains, which is the normal case.
 *   2. `?preview_token=`. The proxy accepts it OUTSIDE PRODUCTION only —
 *      `resolvePreviewToken` in sandbox.routes.ts refuses the query form when
 *      `NODE_ENV === 'production'`, because a query parameter is logged by
 *      proxies and leaks through `Referer`.
 *
 * So this builds the query form, and that choice is scoped to a development
 * deployment. Production needs the cookie to be issued for the deployment's own
 * preview domain; that is an API change, and it is written down in the log
 * rather than worked around here.
 */

import { PREVIEW_HOST_SUFFIX } from './constants';

/** `https://3000-<id>.live.vessel.localhost` — no path, no query. */
export function previewOrigin(workspaceId: string, port: number): string {
  return `https://${port}-${workspaceId}${PREVIEW_HOST_SUFFIX}`;
}

/**
 * The full iframe src: origin + the path inside the app + the token.
 *
 * `path` is normalised rather than trusted — the address bar is a text field,
 * and `URL` would treat `example.com/x` as a host if it were handed one.
 */
export function previewUrl(
  workspaceId: string,
  port: number,
  path: string,
  token: string | null,
): string {
  const origin = previewOrigin(workspaceId, port);
  const clean = path.trim();
  const url = new URL(clean.startsWith('/') ? clean : `/${clean}`, `${origin}/`);
  if (token) url.searchParams.set('preview_token', token);
  return url.toString();
}

/** What the address bar shows: everything after the origin. */
export function previewPath(input: string): string {
  const clean = input.trim();
  if (clean === '') return '/';
  return clean.startsWith('/') ? clean : `/${clean}`;
}

/** A port is a port. The free-text field accepts anything a user can type. */
export function parsePort(input: string, fallback: number): number {
  const port = Number.parseInt(input, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return fallback;
  return port;
}
