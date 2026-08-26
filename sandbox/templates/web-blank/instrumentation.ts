/**
 * Next.js instrumentation hook — runs ONCE per server process, before any route
 * handler, Server Action or Server Component executes.
 *
 * WHY THIS FILE EXISTS (do not delete it):
 * The sandbox blocks direct outbound TCP; everything must leave through the
 * egress proxy advertised in HTTPS_PROXY / HTTP_PROXY. Node 20's built-in
 * `fetch` (undici) does NOT read those environment variables — only curl and
 * friends do. `@neondatabase/serverless` talks to Neon over HTTPS via global
 * `fetch`, so without this hook every database call dies with
 * UND_ERR_CONNECT_TIMEOUT and the UI falls back to sample data.
 *
 * Installing undici's EnvHttpProxyAgent as the global dispatcher routes global
 * `fetch` (and therefore Drizzle/Neon and any outbound API call you write)
 * through the proxy, while still honouring NO_PROXY for localhost.
 *
 * Local dev sets no proxy variables, so this is a no-op there.
 */
export async function register(): Promise<void> {
  // undici is a Node-only package; the edge runtime has its own fetch stack.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const proxy =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;
  if (!proxy) return;

  // Loaded through a webpack-opaque specifier on purpose: bundling undici makes
  // `next build` fail on its `node:dns` / `node:diagnostics_channel` imports
  // ("UnhandledSchemeError"). The webpackIgnore hint emits a real runtime import
  // resolved from node_modules — which is also what lets setGlobalDispatcher
  // patch Node's actual global fetch rather than a bundled copy.
  const specifier = 'undici';
  const { setGlobalDispatcher, EnvHttpProxyAgent } = (await import(
    /* webpackIgnore: true */ specifier
  )) as typeof import('undici');
  // EnvHttpProxyAgent reads HTTP(S)_PROXY and NO_PROXY itself, in both cases.
  setGlobalDispatcher(new EnvHttpProxyAgent());
}
