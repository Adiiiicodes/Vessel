// Built-in Phase 2 modules, one line each. Every module owns its file and installs its hooks only when its flag is on, so a
// batch adds behaviour by editing its own file and never this index. Flags off: every installer is a no-op.
import type { Features } from '../features.js';
import type { HookRegistry } from '../hooks.js';
import type { Phase2 } from '../index.js';
import { install as acceptance } from './acceptance.js';
import { install as batching } from './batching.js';
import { install as compaction } from './compaction.js';
import { install as critic } from './critic.js';
import { install as docs } from './docs.js';
import { install as images } from './images.js';
import { install as obs } from './obs.js';
import { install as prefix } from './prefix.js';
import { install as preview } from './preview.js';
import { install as roster } from './roster.js';
import { install as routing } from './routing.js';
import { install as stuck } from './stuck.js';
import { install as telemetry } from './telemetry.js';
import { install as verify } from './verify.js';
import { install as web } from './web.js';
import { install as workplan } from './workplan.js';

export type Log = (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;
/** `phase2` gives a module the request stash and step counters of its instance */
export type Installer = (registry: HookRegistry, features: Features, log: Log, phase2: Phase2) => void;

export function installBuiltins(phase2: Phase2): void {
  for (const install of [prefix, compaction, stuck, verify, acceptance, routing, telemetry, obs, batching, web, docs, preview, images, critic, roster, workplan]) install(phase2.hooks, phase2.features, phase2.log, phase2);
}
