// P3-C `inspect_preview` (21-phase3-design.md batch C): text findings from the image's headless-browser probe. Installed only with
// `tools.inspectPreview`. It needs no broker; the tool reports "not inspected" itself when the probe or the preview is not there.
import { createInspectPreviewTool } from '../../tools/preview/index.js';
import type { Installer } from './index.js';

export const install: Installer = (_registry, features, _log, phase2) => {
  if (!features.tools.inspectPreview) return;
  phase2.toolProviders.push(({ env }) => [createInspectPreviewTool({ env, failFast: features.tools.failFast })]);
};
