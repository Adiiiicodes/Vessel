// Admin-panel routes barrel — mounts /projects/:id/admin/* under the same
// /projects prefix as project.routes.ts (and dbviewer). Wire in app.ts with:
//   await app.register(registerAdminPanelRoutes);
//
// THE FEATURE FLAG LIVES HERE. With `ADMIN_PANEL_ENABLED` off the routes are
// never registered, so every path 404s exactly as if the feature had never been
// written — no half-built surface, nothing to probe, and a flag-off deployment is
// byte-for-byte the product that shipped before.
//
// WHY THE BOOT LINE BELOW CARRIES SO MUCH DETAIL
// ---------------------------------------------
// A 404 from a flag-gated route is indistinguishable from a 404 for a route that
// was never deployed, so "the endpoint 404s" is not a diagnosis. That cost a full
// debugging session on 2026-08-03. ADMIN_PANEL_ENABLED=true was set in
// .env.production, three separate `pm2 reload --update-env` cycles were run, and
// the endpoint kept 404ing — because the deployed workers were not reading
// .env.production at all. PM2 cluster mode applies its env block from inside the
// worker, after Node runs --require preloads, so the dotenv preload never saw
// DOTENV_CONFIG_PATH and silently fell back to `<cwd>/.env`. The full account,
// and the fix, are in src/config/load-env.ts.
//
// The flag gate here was correct the entire time. What was missing was any way
// to tell that from the outside, so this logs on BOTH paths and reports the raw
// value THIS WORKER actually saw in process.env rather than only the derived
// boolean. `rawFlag: undefined` says the variable never reached the process —
// look at env loading, not at this file — which is a completely different fix
// from `rawFlag: 'false'` ("the file really does say off") or `rawFlag: 'True'`
// ("the check is a strict === 'true' and your casing lost").

import type { FastifyInstance } from 'fastify';
import { adminPanelRoutes } from './admin-panel.routes.js';

export async function registerAdminPanelRoutes(fastify: FastifyInstance): Promise<void> {
  const { enabled, runtimeUrl, runtimeKey } = fastify.config.adminPanel;

  // Read through to process.env deliberately: config carries the DERIVED
  // boolean, and the derivation is exactly what needs to be auditable.
  const rawFlag = process.env.ADMIN_PANEL_ENABLED;

  if (!enabled) {
    fastify.log.info(
      {
        enabled: false,
        rawFlag,
        reason:
          rawFlag === undefined
            ? 'ADMIN_PANEL_ENABLED never reached this process — check the env_files_loaded boot line for which file was actually read, then that the var is in it and the process restarted after'
            : `ADMIN_PANEL_ENABLED is ${JSON.stringify(rawFlag)}; the flag requires the exact string 'true'`,
      },
      'admin_panel_disabled_routes_not_registered',
    );
    return;
  }

  await fastify.register(adminPanelRoutes, { prefix: '/projects' });

  // The enabled path is logged too — "no line at all" is not evidence of
  // anything. The two optional settings are worth stating because a blank
  // runtimeUrl silently degrades the handoff link to a path-only URL. Neither is
  // a precondition for registration: the scoped admin token is the real
  // authentication, so an unset ADMIN_RUNTIME_KEY does NOT block these routes.
  fastify.log.info(
    {
      enabled: true,
      prefix: '/projects',
      runtimeUrlSet: runtimeUrl !== '',
      runtimeKeySet: runtimeKey !== '',
    },
    'admin_panel_enabled_routes_registered',
  );
}

export { adminPanelRoutes };
