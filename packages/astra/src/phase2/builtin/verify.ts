// B2-V verify-before-stop (09 section 6.2) and deterministic-first repair (6.3). Installed only with `guard.verify`
// (`guard.autofix` adds the fixers); checks come from `experimental.astra.verify` (default: the host's web gate commands).
import { parseVerifyConfig, shellRunner, verifyHooks } from '../../guard/verify.js';
import type { Installer } from './index.js';

export const install: Installer = (registry, features, log) => {
  if (!features.guard.verify) return;
  const config = parseVerifyConfig(features.raw['verify']);
  // the stop hook must outlive every check plus one autofix re-run of the slowest, with slack
  const timeoutMs = config.checks.reduce((sum, c) => sum + c.timeoutMs, 0) + Math.max(0, ...config.checks.map((c) => c.timeoutMs)) + 30_000;
  registry.register('verify', verifyHooks({ config, autofix: features.guard.autofix, runner: shellRunner, log }), { timeoutMs });
};
