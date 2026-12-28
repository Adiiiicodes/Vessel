// B2-R (model routing): with `routing.enabled` the instance gets a `Routing` (routing/index.ts), which the subagent runner
// consults (session/runtime.ts passes `phase2.routing`). Policy comes from `features.raw.routing`. No hooks: routing acts at
// the subagent boundary, never inside the main session.
import { Routing, parseRoutingPolicy } from '../../routing/index.js';
import type { Installer } from './index.js';

export const install: Installer = (_registry, features, log, phase2) => {
  if (!features.routing.enabled) return;
  phase2.routing = new Routing(parseRoutingPolicy(features.raw['routing']), log);
};
