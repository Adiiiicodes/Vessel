// Preview domain types — a "preview target" is a running Expo dev server that
// the preview proxy fronts for one project.
//
// Two upstreams can live behind a single project:
//   - metroPort: the Metro / Expo dev server (Lane B — real-device Expo Go)
//   - webPort:   Expo Web / react-native-web (Lane A — in-browser iframe)
//
// Targets are stored in Redis (key `preview:target:{projectId}`) with a TTL so a
// stopped dev server's target simply expires — no DB migration, trivial locally.

export type PreviewStatus = 'starting' | 'ready' | 'failed';

/**
 * Who may reach a port through the preview proxy.
 *
 * `private` (the default) requires a preview token — the browser has one because
 * the dashboard minted it, so an iframe works and a stranger with the URL does
 * not.
 *
 * `public` is open. It exists for the case a token cannot travel: a built APK on
 * a real phone calling its companion backend carries none of our cookies. A port
 * is public only when the workspace declares it so; guessing wrong here puts a
 * generated app's API on the internet.
 */
export type PortVisibility = 'public' | 'private';

export interface PreviewPort {
  /**
   * Lane label. `web`, `api`, `mobile`, or a bare port number for anything a
   * project opens that we have no name for. This is the `<name>` in the
   * `<name>-<projectId>` host grammar.
   */
  name: string;
  /**
   * The port INSIDE the container. Never a host port — sandboxes publish
   * nothing (ADR-0001), so :3000 here is unrelated to :3000 in any other
   * container and needs no allocation.
   */
  port: number;
  visibility: PortVisibility;
}

/** Well-known lane names. A project may register others. */
export const PORT_WEB = 'web';
export const PORT_API = 'api';
export const PORT_MOBILE = 'mobile';

export interface PreviewTarget {
  projectId: string;
  /**
   * The container's address on the sandbox network, e.g. `172.31.0.7`.
   *
   * Replaces `upstreamHost`, which was `127.0.0.1` in every deployment: the API
   * was a host process dialing published ports. It is a container now, where
   * that address is the API itself (ADR-0001). Still SSRF-validated on
   * registration — private ranges only.
   */
  containerIp: string;
  /**
   * Every port this workspace serves. Replaces the fixed `metroPort`/`webPort`
   * pair, which could describe exactly two — a project with a site, an API and a
   * database UI had nowhere to put the third.
   */
  ports: PreviewPort[];
  /** Human label: 'web' | 'expo-proxy' | 'expo-local' | 'expo-tunnel'. */
  strategy: string;
  status: PreviewStatus;
  /** ms epoch of last (re)registration. */
  updatedAt: number;

  // ── advertised URLs ────────────────────────────────────────────────────────
  // Not derivable from the ports above: a tunnel or an exp:// deep link is
  // whatever the transport decided, not `scheme://host:port`. Read by the QR
  // route, which is why they survive the reshape.
  /** Public base advertised to clients. */
  publicBaseUrl?: string;
  /** exp:// deep link the QR encodes (what a phone opens in Expo Go). */
  expUrl?: string;
  /** Browser URL for the web (iframe) preview. */
  webUrl?: string;
}

/** Look a port up by lane name. */
export function portNamed(target: PreviewTarget, name: string): PreviewPort | undefined {
  return target.ports.find((p) => p.name === name);
}

/**
 * The port a bare `<projectId>` host resolves to: the named web lane, else the
 * first public port, else the first port at all. A workspace serving something
 * unnamed should still be reachable rather than 503.
 */
export function primaryPort(target: PreviewTarget): PreviewPort | undefined {
  return portNamed(target, PORT_WEB) ?? target.ports[0];
}

/** Convenience for the common single-port case. */
export function singlePort(
  name: string,
  port: number,
  visibility: PortVisibility = 'private',
): PreviewPort[] {
  return [{ name, port, visibility }];
}

/** Body of POST /internal/dax/preview (DAX → core-services). */
export interface PreviewNotifyBody {
  project_id: string;
  /** exp:// URL for Expo Go (already points at the proxy/LAN host). */
  exp_url?: string;
  /** Browser web-preview URL. */
  web_url?: string;
  /** 'expo-proxy' | 'expo-local' | 'expo-tunnel'. */
  strategy?: string;
  /** Host the proxy should forward to. Defaults to 127.0.0.1. */
  upstream_host?: string;
  /** Metro port the proxy forwards native traffic to. */
  metro_port?: number;
  /** Web port the proxy forwards browser traffic to. */
  web_port?: number;
  /** The public base DAX advertised (EXPO_PACKAGER_PROXY_URL). */
  public_base_url?: string;
  /** Last lines of `expo start` stdout (debugging). */
  dev_log_tail?: string;
}
