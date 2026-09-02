// Controller — the Astra (opencode) drive layer + guardrails.
//
// Public API barrel. The pipeline drives Astra through `runAstraOverHttp`; the
// generation route calls `evaluatePromptSafety` pre-claim and `scanForSecrets`
// pre-push. Everything the harness does NOT do (safety, spend, secrets, event-map,
// session persistence) lives here. See INTEGRATION.md for the exact wiring recipe.

export { runAstraOverHttp, turnFailedWithNothingToShow } from './session.js';
export type { RunAstraDeps } from './session.js';
export { OpencodeClient } from './opencode-client.js';
export { mapAstraEvent, flattenForLog, WRITE_TOOLS, extractPath } from './event-map.js';
export type { MappedEvent } from './event-map.js';
export {
  mapAgentEventToStream,
  summariseToolInput,
  toolCallId,
  STREAM_ENGINE,
  STREAM_THINKING,
  STREAM_LOG,
  STREAM_TOOL_CALL,
  STREAM_TOOL_RESULT,
  STREAM_FILE_WRITE,
  STREAM_COST_UPDATE,
  STREAM_PLAN_READY,
  STREAM_RUN_START,
  STREAM_STATUS,
  STREAM_RUN_COMPLETE,
  STREAM_RUN_ERROR,
  STREAM_RUN_CANCELLED,
  STREAM_DONE,
} from './stream-map.js';
export type { StreamFrame } from './stream-map.js';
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
export { parseQuestionAsk, parseQuestionResolved } from './question-responder.js';
export type { QuestionAsk } from './question-responder.js';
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
