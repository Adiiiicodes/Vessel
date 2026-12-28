// Wire/persistence model of the V1 contract: session info, messages, parts, errors.
// Plain data (JSON-serialisable); shapes follow the former vendored harness's packages/schema/src/v1/session.ts.

export type JsonRecord = Record<string, unknown>;

export interface TokenUsage {
  total?: number;
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface ModelRef {
  providerID: string;
  modelID: string;
}

export interface SessionModel {
  id: string;
  providerID: string;
  variant?: string;
}

export interface PermissionRule {
  permission: string;
  pattern: string;
  action: 'allow' | 'deny' | 'ask';
}

export interface SessionInfo {
  id: string;
  slug: string;
  projectID: string;
  directory: string;
  /** Directory relative to the worktree root ("/" for a non-git workspace), e.g. "app" for /app. */
  path?: string;
  parentID?: string;
  title: string;
  agent?: string;
  model?: SessionModel;
  version: string;
  cost: number;
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  metadata?: JsonRecord;
  permission?: PermissionRule[];
  /** Carried on `session.updated` once the first step ran. Astra drops snapshots, so it is always zero; not stored. */
  summary?: { additions: number; deletions: number; files: number };
  time: { created: number; updated: number; compacting?: number; archived?: number };
}

// ---- assistant errors (stored on the assistant message and published in `session.error`) ----
export type AssistantError =
  | { name: 'MessageAbortedError'; data: { message: string } }
  | { name: 'MessageOutputLengthError'; data: Record<string, never> }
  | { name: 'ProviderAuthError'; data: { providerID: string; message: string } }
  | { name: 'ContextOverflowError'; data: { message: string; responseBody?: string } }
  | { name: 'ContentFilterError'; data: { message: string } }
  | { name: 'StuckLoopError'; data: { message: string } }
  | { name: 'UnknownError'; data: { message: string; ref?: string } }
  | {
      name: 'APIError';
      data: {
        message: string;
        statusCode?: number;
        isRetryable: boolean;
        responseHeaders?: Record<string, string>;
        responseBody?: string;
        metadata?: Record<string, string>;
      };
    };

// ---- messages ----
export interface UserMessage {
  id: string;
  sessionID: string;
  role: 'user';
  time: { created: number };
  agent: string;
  model: { providerID: string; modelID: string; variant?: string };
  format?: JsonRecord;
  summary?: { title?: string; body?: string; diffs: unknown[] };
  system?: string;
  tools?: Record<string, boolean>;
}

export interface AssistantMessage {
  id: string;
  sessionID: string;
  role: 'assistant';
  time: { created: number; completed?: number };
  error?: AssistantError;
  parentID: string;
  modelID: string;
  providerID: string;
  mode: string;
  agent: string;
  path: { cwd: string; root: string };
  summary?: boolean;
  cost: number;
  tokens: TokenUsage;
  structured?: unknown;
  variant?: string;
  finish?: string;
}

export type MessageInfo = UserMessage | AssistantMessage;

// ---- parts ----
interface PartBase {
  id: string;
  sessionID: string;
  messageID: string;
}

export interface TextPart extends PartBase {
  type: 'text';
  text: string;
  synthetic?: boolean;
  ignored?: boolean;
  time?: { start: number; end?: number };
  metadata?: JsonRecord;
}

export interface ReasoningPart extends PartBase {
  type: 'reasoning';
  text: string;
  metadata?: JsonRecord;
  time: { start: number; end?: number };
}

export interface FilePart extends PartBase {
  type: 'file';
  mime: string;
  filename?: string;
  url: string;
  source?: JsonRecord;
}

export interface AgentPart extends PartBase {
  type: 'agent';
  name: string;
  source?: { value: string; start: number; end: number };
}

export interface SubtaskPart extends PartBase {
  type: 'subtask';
  prompt: string;
  description: string;
  agent: string;
  model?: ModelRef;
  command?: string;
}

export interface CompactionPart extends PartBase {
  type: 'compaction';
  auto: boolean;
  overflow?: boolean;
  tail_start_id?: string;
}

export interface RetryPart extends PartBase {
  type: 'retry';
  attempt: number;
  error: Extract<AssistantError, { name: 'APIError' }>;
  time: { created: number };
}

export interface StepStartPart extends PartBase {
  type: 'step-start';
  snapshot?: string;
}

export interface StepFinishPart extends PartBase {
  type: 'step-finish';
  reason: string;
  snapshot?: string;
  /** Observed identity of the call (what the provider reported), consumed by host billing attribution. */
  provider?: { id?: string; name?: string; model?: string };
  cost: number;
  tokens: TokenUsage;
}

export type ToolState =
  | { status: 'pending'; input: JsonRecord; raw: string }
  | { status: 'running'; input: JsonRecord; title?: string; metadata?: JsonRecord; time: { start: number } }
  | {
      status: 'completed';
      input: JsonRecord;
      output: string;
      title: string;
      metadata: JsonRecord;
      time: { start: number; end: number; compacted?: number };
      attachments?: FilePart[];
    }
  | { status: 'error'; input: JsonRecord; error: string; metadata?: JsonRecord; time: { start: number; end: number } };

export interface ToolPart extends PartBase {
  type: 'tool';
  callID: string;
  tool: string;
  state: ToolState;
  metadata?: JsonRecord;
}

// `snapshot` and `patch` parts are intentionally not modelled: Astra drops snapshot tracking (00-PLAN).
export type Part =
  | TextPart
  | ReasoningPart
  | FilePart
  | AgentPart
  | SubtaskPart
  | CompactionPart
  | RetryPart
  | StepStartPart
  | StepFinishPart
  | ToolPart;

export interface MessageWithParts {
  info: MessageInfo;
  parts: Part[];
}

export type SessionStatus =
  | { type: 'idle' }
  | { type: 'busy' }
  | { type: 'retry'; attempt: number; message: string; next: number; action?: JsonRecord };

export interface Todo {
  content: string;
  status: string;
  priority: string;
}
