// B2-O: OTel-GenAI-shaped spans (src/obs/). Installs nothing unless `obs.otel`, `obs.otlpEndpoint` or `obs.jsonl` is set.
import { installFromFlags } from '../../obs/install.js';
import type { Installer } from './index.js';

export const install: Installer = (registry, features, log) => installFromFlags(registry, features, log);
