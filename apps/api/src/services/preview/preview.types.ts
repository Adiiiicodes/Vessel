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

export interface PreviewTarget {
  projectId: string;
  /**
   * Host the proxy reaches the dev server on (from core-services' vantage).
   * Loopback/private only — validated on registration to prevent SSRF.
   * Local plain-process: '127.0.0.1'. Docker (published ports): '127.0.0.1'.
   * Docker (bridge): the container's sandbox-network IP.
   */
  upstreamHost: string;
  /** Metro / Expo dev-server port (Lane B). Required — it's the native preview. */
  metroPort: number;
  /** Expo Web port (Lane A). Optional — absent when web preview is disabled. */
  webPort?: number;
  /** Public base advertised to clients (== EXPO_PACKAGER_PROXY_URL on DAX). */
  publicBaseUrl?: string;
  /** exp:// deep link the QR encodes (what a phone opens in Expo Go). */
  expUrl?: string;
  /** Browser URL for the web (iframe) preview. */
  webUrl?: string;
  /** Human label: 'expo-proxy' | 'expo-local' | 'expo-tunnel'. */
  strategy: string;
  status: PreviewStatus;
  /** ms epoch of last (re)registration. */
  updatedAt: number;
}

/** Body of POST /internal/dax/preview (DAX → core-services). */
export interface DaxPreviewNotifyBody {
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
