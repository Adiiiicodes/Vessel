// context window management: overflow check, auto compaction, session summary side call.
export { isOverflow, usable, type OverflowInput } from './overflow.js';
export {
  createCompaction,
  estimateTokens,
  selectTail,
  type Compaction,
  type CompactionDeps,
  type CompactionRequest,
  type CompactionStepInput,
  type CompactionStepResult,
} from './compaction.js';
export { createSessionSummary, type SessionSummaryDeps } from './summary.js';
export { createStoreSink, type MessageSink } from './sink.js';
export {
  COMPACT_TOO_LARGE,
  COMPACT_TOO_LARGE_REPLAY,
  CONTINUE_TEXT,
  OVERFLOW_CONTINUE_PREFIX,
  SUMMARY_TEMPLATE,
  buildSummaryPrompt,
} from './text.js';
