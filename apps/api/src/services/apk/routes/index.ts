// APK build routes barrel — registers the APK endpoints under /projects.
//
// Wire this into src/app.ts alongside the other domain route registrations
// (see the INTEGRATION SPEC in the A6 report):
//   await app.register(registerApkBuildRoutes);

import type { FastifyInstance } from 'fastify';
import { apkBuildRoutes } from './apk-build.routes.js';

export async function registerApkBuildRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(apkBuildRoutes, { prefix: '/projects' });
}

export { apkBuildRoutes };
