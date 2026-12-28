// P3-C `find_image` (21-phase3-design.md batch C): stock photo candidates through the host broker. Installed only with `tools.findImage`,
// and the provider returns nothing without a broker, so a flag on a broker-less sandbox leaves the tool list unchanged.
import { brokerConfigured } from '../../broker/index.js';
import { createFindImageTool } from '../../tools/images/index.js';
import type { Installer } from './index.js';

export const install: Installer = (_registry, features, _log, phase2) => {
  if (!features.tools.findImage) return;
  phase2.toolProviders.push(({ env }) => (brokerConfigured(env) ? [createFindImageTool({ env })] : []));
};
