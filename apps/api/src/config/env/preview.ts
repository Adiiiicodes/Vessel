// preview/ — Serving a running project to a browser or a phone: the port range, the reverse proxy, and the Expo tunnel transport for the mobile lane.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const previewEnvSchema = {
  // Mobile preview transport. When 'true', the API injects EXPO_TUNNEL=1
  // into the sandbox container so the agent runs `expo start --tunnel` and publishes a
  // PUBLIC exp://…exp.direct URL a phone can scan off-WiFi (the LAN bridge IP a
  // co-located container advertises is unreachable from a real device). Injected
  // as process env so it overrides the engine's baked .env. Needs the ngrok/
  // exp.direct egress allowed in Squid (infra/squid/squid.conf). EXPO_TOKEN is
  // the Expo/ngrok auth token forwarded so the tunnel authenticates instead of
  // timing out; only injected when set.
  EXPO_TUNNEL_ENABLED: Type.String({ default: 'false' }),
  EXPO_TOKEN: Type.String({ default: '' }),
  // ngrok authtoken for `expo start --tunnel`. DIFFERENT from EXPO_TOKEN:
  // EXPO_TOKEN authenticates EAS (.apk) builds; NGROK_AUTHTOKEN authenticates the
  // tunnel itself (read as settings.ngrok_authtoken → NGROK_AUTHTOKEN in
  // the expo subprocess). Without it the tunnel runs unauthenticated and fails
  // "took too long to connect". Get a free token at https://dashboard.ngrok.com
  // → Your Authtoken. Injected into the sandbox container only when set.
  NGROK_AUTHTOKEN: Type.String({ default: '' }),
  PREVIEW_PORT_MIN: Type.String({ default: '8100' }),
  PREVIEW_PORT_MAX: Type.String({ default: '8200' }),
  PREVIEW_HOST: Type.String({ default: 'localhost' }),
  PREVIEW_BASE_URL: Type.String({ default: '' }), // e.g. https://yourapi.com/sandbox/proxy
  // Preview token — HMAC-SHA256 secret for signing preview access tokens
  PREVIEW_TOKEN_SECRET: Type.String({ default: '' }),
  // ── DAX Expo preview proxy ────────────────────────────────────────────────
  // A per-project reverse proxy that fronts a DAX container's Expo dev server:
  //   - Lane A: Expo Web (react-native-web) → in-browser iframe preview
  //   - Lane B: Metro dev server → real-device Expo Go (the phone hits the proxy)
  // The proxy runs as a DEDICATED http server on PREVIEW_PROXY_PORT (separate
  // from the main API so it never collides with @fastify/websocket). In prod you
  // route `*.preview.<domain>` to this port; locally a phone reaches it via
  // `<projectId>.<dev-LAN-IP>.nip.io:<port>` (nip.io needs no DNS setup).
  PREVIEW_PROXY_ENABLED: Type.String({ default: 'true' }),
  PREVIEW_PROXY_PORT: Type.String({ default: '3100' }),
  // Host suffix that marks a per-project preview subdomain; the DNS label before
  // it is the projectId. Prod e.g. '.preview.microdolphin.com'. Local nip.io
  // e.g. '.192.168.0.10.nip.io' (use your dev machine's LAN IP). Empty disables
  // subdomain routing (direct-LAN mode still works — the phone hits Metro itself).
  PREVIEW_HOST_SUFFIX: Type.String({ default: '' }),
  // Scheme advertised in preview URLs / QR. 'https' in prod (Cloudflare TLS),
  // 'http' for local nip.io testing.
  PREVIEW_PUBLIC_SCHEME: Type.String({ default: 'http' }),
  // TTL (seconds) for a registered preview target in Redis. DAX re-registers on
  // every generation; a stopped dev server's target simply expires.
  PREVIEW_TARGET_TTL_S: Type.String({ default: '3600' }),
};
