// Controller — the Astra (opencode) drive layer + guardrails.
//
// Public API barrel. The pipeline drives Astra through `runAstraOverHttp`; the
// generation route calls `evaluatePromptSafety` pre-claim and `scanForSecrets`
// pre-push. Everything the harness does NOT do (safety, spend, secrets, event-map,
// session persistence) lives here. See INTEGRATION.md for the exact wiring recipe.

export { runAstraOverHttp } from './session.js';
export type { RunAstraDeps } from './session.js';
export { OpencodeClient } from './opencode-client.js';
export { mapAstraEvent, flattenForLog } from './event-map.js';
export type { MappedEvent } from './event-map.js';
export {
  SpendWatchdog,
  priceTokens,
  rateFor,
  RATES,
  DEFAULT_TOOL_EXECUTION_MS,
  DEFAULT_PERMISSION_ASK_MS,
} from './spend-watchdog.js';
export type { BreachReason, SpendWatchdogOptions, RateTable } from './spend-watchdog.js';
export {
  parsePermissionAsk,
  parsePermissionReply,
  decidePermissionAsk,
  rejectionFeedback,
  AUTO_ALLOWED_ACTIONS,
} from './permission-responder.js';
export type { PermissionAsk, PermissionReply } from './permission-responder.js';
export { evaluatePromptSafety, evaluateRules, normalizeForScan, MAX_PROMPT_CHARS } from './safety-gate.js';
export type { SafetyDecision, SafetyClassifier, SafetyGateOptions, RiskLevel } from './safety-gate.js';
export { scanForSecrets, isPushSafe } from './secret-scan.js';
export type { SecretScanResult, SecretFinding, ScanFile } from './secret-scan.js';
export { buildOpencodeConfig, buildOpencodeConfigContent } from './opencode-config.js';
export type { AstraConfigInput } from './opencode-config.js';
export type {
  AstraPlatform,
  AstraOutcome,
  AstraEvent,
  AstraTokens,
  AstraRunSpec,
  AstraRunResult,
} from './types.js';
