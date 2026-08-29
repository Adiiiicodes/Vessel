// Keep a route surface reachable under its old prefix, and say so on the wire.
//
// T096 moves nineteen routes from `/projects/*` to `/workspaces/*`. A rename
// that simply moves them breaks every client that has not shipped yet — the web
// app, a bookmarked link, an open tab mid-session — so the old prefix stays for
// one milestone with the SAME handlers behind it, not a copy of them. Same
// plugin, registered twice; there is no second implementation to drift.
//
// The alias is not silent. RFC 8594 gives HTTP two headers for exactly this:
// `Deprecation`, and a `Link` naming the URL that replaces this one. A client
// that logs unexpected headers therefore finds out before the removal rather
// than after it, and the successor is a URL it can act on rather than a note in
// a changelog it does not read.

import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

/**
 * Wrap a route plugin so every response it produces carries the deprecation
 * headers, with `from` rewritten to `to` in the successor link.
 *
 * `opts` is forwarded to the wrapped plugin, so an alias can differ from the
 * canonical registration where it has to — `/projects` keeps the project LIST
 * that `/workspaces` cannot take (see project/routes/index.ts).
 *
 * `skip` exempts a route from the headers, and the project list is why it
 * exists. That route is deprecated in the sense that the vocabulary around it
 * has moved, but it has NO successor: `GET /workspaces` returns a bare array
 * where this returns `{items, nextCursor}`, so naming it in a
 * `rel="successor-version"` link would send a client to a response it cannot
 * parse. A deprecation notice that lies about its replacement is worse than no
 * notice at all. It is matched on `routeOptions.url`, which is the FULL
 * registered pattern INCLUDING the prefix — `/projects`, not `/` — the same fact
 * route-guard.ts depends on when it matches `/projects/:id`.
 *
 * The `headersSent` guard is not defensive padding. Two of the aliased routes
 * are SSE: they write their own status line straight to `reply.raw` and stream
 * for minutes afterwards. Setting a header on a response that has already begun
 * throws, and an alias that 500s the refinement stream would be a worse bug than
 * the one this exists to prevent.
 */
export function deprecatedAlias<T extends Record<string, unknown>>(
  plugin: FastifyPluginAsync<T>,
  from: string,
  to: string,
  opts?: T,
  skip?: (routeUrl: string) => boolean,
): FastifyPluginAsync {
  return async (fastify: FastifyInstance): Promise<void> => {
    fastify.addHook('onSend', async (request, reply, payload) => {
      if (!reply.raw.headersSent && !skip?.(request.routeOptions.url ?? '')) {
        void reply.header('Deprecation', 'true');
        void reply.header('Link', `<${request.url.replace(from, to)}>; rel="successor-version"`);
      }
      return payload;
    });
    await fastify.register(plugin, (opts ?? {}) as T);
  };
}
