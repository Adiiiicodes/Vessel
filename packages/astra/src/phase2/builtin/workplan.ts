// O1 `submit_plan` (docs/astra-rebuild/24): with `orchestration.plan` the build agent gets the tool from step 1 (frozen prefix rule),
// through the `toolProviders` seam. A dead flag combination (no frozen prefix) is refused loudly instead of half-armed.
import { orchestrationBlockers } from '../features.js';
import { createSubmitPlanTool } from '../../tools/workplan.js';
import type { Installer } from './index.js';

export const install: Installer = (_registry, features, log, phase2) => {
  if (!features.orchestration.plan) return;
  const blockers = orchestrationBlockers(features, 'plan');
  if (blockers.length > 0) {
    log('warn', 'orchestration.plan not armed', { reasons: blockers });
    return;
  }
  phase2.toolProviders.push(({ ops }) => (ops ? [createSubmitPlanTool({ ops, maxWorkers: features.orchestration.maxWorkers })] : []));
};
