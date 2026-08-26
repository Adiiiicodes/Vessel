import { setGlobalDispatcher, EnvHttpProxyAgent } from 'undici';

/**
 * Route global `fetch` through the sandbox egress proxy.
 *
 * WHY THIS EXISTS (do not delete it):
 * The sandbox blocks direct outbound TCP; everything must leave through the
 * proxy advertised in HTTPS_PROXY / HTTP_PROXY. Node 20's built-in `fetch`
 * (undici) does NOT read those environment variables. `@neondatabase/serverless`
 * talks to Neon over HTTPS via global `fetch`, so without this every database
 * call dies with UND_ERR_CONNECT_TIMEOUT.
 *
 * Installing undici's EnvHttpProxyAgent as the global dispatcher fixes global
 * `fetch` for Drizzle/Neon and for any outbound API call you write, while still
 * honouring NO_PROXY for localhost.
 *
 * Call it once, before the server starts. No proxy env set (local dev) ⇒ no-op.
 */
export function installProxyDispatcher(): void {
  const proxy =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;
  if (!proxy) return;
  // EnvHttpProxyAgent reads HTTP(S)_PROXY and NO_PROXY itself, in both cases.
  setGlobalDispatcher(new EnvHttpProxyAgent());
}
