// Project routes barrel — `/workspaces/*`, with `/projects/*` kept as a
// deprecated alias for one milestone (T096).
//
// SAME PLUGIN, REGISTERED TWICE. Not a copy: an alias implemented as a second
// set of handlers is a second set of handlers to fix, and the first bug that
// lands in one and not the other is the argument against ever doing it that way.
//
// `GET /workspaces` DOES NOT MOVE, and that is the one exception. It already
// exists with different semantics — a bare array of everything the caller can
// reach, capped at 200, with no pagination, no filters and no container state —
// and its own header says it is not a replacement for `GET /projects`. Two
// incompatible list shapes cannot share a URL. Reconciling them is a pagination
// task, not a rename, so the list stays where it is and the other nine routes
// move.

import type { FastifyInstance } from 'fastify';
import { projectRoutes } from './project.routes.js';
import { deprecatedAlias } from '../../../plugins/deprecated-alias.js';

export async function registerProjectRoutes(fastify: FastifyInstance): Promise<void> {
    await fastify.register(projectRoutes, { prefix: '/workspaces', includeList: false });
    await fastify.register(
        // `GET /projects` is exempted from the deprecation headers because it has
        // no successor to name — see the `skip` note in deprecated-alias.ts.
        deprecatedAlias(
            projectRoutes,
            '/projects',
            '/workspaces',
            { includeList: true },
            (routeUrl) => routeUrl.replace(/\/$/, '') === '/projects',
        ),
        { prefix: '/projects' },
    );
}

export { projectRoutes };
