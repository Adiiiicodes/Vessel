// P3-B web tools (21-phase3-design.md batch B): `websearch` + `webfetch` through the host broker. Installed only with `tools.web`; the
// provider additionally returns nothing when the container has no broker (`ASTRA_BROKER_URL` / `ASTRA_BROKER_TOKEN`), so a flag on a
// broker-less sandbox leaves the tool list unchanged instead of offering tools that cannot work.
import { brokerConfigured } from '../../broker/index.js';
import { createWebTools } from '../../tools/web/index.js';
import type { Installer } from './index.js';

export const install: Installer = (_registry, features, _log, phase2) => {
  if (!features.tools.web) return;
  phase2.toolProviders.push(({ env }) => (brokerConfigured(env) ? createWebTools({ env }) : []));
};
