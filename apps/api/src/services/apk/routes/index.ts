// APK build routes barrel — `/workspaces/:id/apk*`, with `/projects/:id/apk*`
// kept as a deprecated alias for one milestone (T096).
//
// Same plugin, registered twice. `reconcile: false` on the alias because the
// startup reconcile is a SIDE EFFECT of registering, not a route: it fails
// builds that a restart stranded in 'building' so the client stops polling them
// forever. Running it twice is harmless — the second pass finds nothing — but
// "harmless" is a property of today's implementation, and a registration flag is
// cheaper than remembering that.

import type { FastifyInstance } from 'fastify';
import { apkBuildRoutes } from './apk-build.routes.js';
import { deprecatedAlias } from '../../../plugins/deprecated-alias.js';

export async function registerApkBuildRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(apkBuildRoutes, { prefix: '/workspaces' });
  await fastify.register(
    deprecatedAlias(apkBuildRoutes, '/projects', '/workspaces', { reconcile: false }),
    { prefix: '/projects' },
  );
}

export { apkBuildRoutes };
