// P3-B local docs: `docs_search` over the bundle baked into the sandbox image (`/opt/docs`, or `ASTRA_DOCS_DIR`). Installed only with `tools.docs`;
// the provider returns nothing when the image has no bundle, so a flag on an image without one leaves the tool list unchanged.
import { DEFAULT_DOCS_DIR, createDocsTool, openBundle } from '../../tools/docs/index.js';
import type { Installer } from './index.js';

export const install: Installer = (_registry, features, _log, phase2) => {
  if (!features.tools.docs) return;
  phase2.toolProviders.push(({ env }) => {
    const bundle = openBundle(env['ASTRA_DOCS_DIR']?.trim() || DEFAULT_DOCS_DIR);
    return bundle ? [createDocsTool(bundle)] : [];
  });
};
