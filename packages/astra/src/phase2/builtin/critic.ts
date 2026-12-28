// P3-C `vision_critique` (21-phase3-design.md batch C): a vision model on the host critiques a screenshot of the preview. Installed only with
// `critic.vision` and a broker; the host answers "not configured" until `ASTRA_VISION_PROVIDER` names a model. Two rounds per turn, enforced in the tool.
import { brokerConfigured } from '../../broker/index.js';
import { createCritiqueTool } from '../../tools/preview/critique.js';
import type { Installer } from './index.js';

export const install: Installer = (_registry, features, _log, phase2) => {
  if (!features.critic.vision) return;
  phase2.toolProviders.push(({ env }) => (brokerConfigured(env) ? [createCritiqueTool({ env })] : []));
};
