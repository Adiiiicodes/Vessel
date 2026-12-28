// Contracts between the tools and the session layer. Tools never import session internals: everything they need
// from the host (permission asks, part metadata updates, events, todos, child sessions) arrives on ToolContext.

export type Metadata = Record<string, unknown>;

/** The minimal slice of a stored tool part that the read tool inspects (dedupe, 3D checkpoint, nested instructions). */
export interface ToolPartLike {
  type: string;
  tool?: string;
  callID?: string;
  state?: {
    status: string;
    input?: unknown;
    output?: string;
    metadata?: Metadata;
    time?: { start?: number; end?: number; compacted?: number };
  };
}

export interface ToolMessage {
  info: { id: string; role?: string };
  parts: ToolPartLike[];
}

/** One permission check. `always` is what an `always` reply approves (in memory only). */
export interface ToolPermissionRequest {
  permission: string;
  patterns: string[];
  always: string[];
  metadata: Metadata;
}

export interface QuestionPrompt {
  question: string;
  header: string;
  options: { label: string; description: string }[];
  multiple?: boolean | undefined;
}

export interface ToolAttachment {
  type: 'file';
  mime: string;
  url: string;
  filename?: string;
}

export interface ToolResult {
  title: string;
  output: string;
  metadata: Metadata;
  attachments?: ToolAttachment[];
}

export type WatcherEvent = 'add' | 'change' | 'unlink';

export interface TodoItem {
  content: string;
  status: string;
  priority: string;
}

export interface SubagentRequest {
  description: string;
  prompt: string;
  subagentType: string;
  taskId?: string | undefined;
  command?: string | undefined;
  /** Called as soon as the child session exists so the tool can publish `{sessionId, parentSessionId, model}`. */
  onSession(info: { sessionId: string; model?: { providerID: string; modelID: string } }): void | Promise<void>;
}

export interface SubagentResult {
  sessionId: string;
  /** the last `text` part of the child's final assistant message ("" when there is none) */
  text: string;
}

/** What the session layer lends a tool for one call. */
export interface ToolContext {
  sessionID: string;
  messageID: string;
  /** name of the agent running the call */
  agent: string;
  callID?: string | undefined;
  abort: AbortSignal;
  /** the instance directory (cwd of the harness for this session) and its worktree root ("/" when not a git repo) */
  directory: string;
  worktree: string;
  extra?: {
    bypassCwdCheck?: boolean;
    bypassAgentCheck?: boolean;
    /** the model of the calling message; websearch reports it */
    model?: { id?: string; apiId?: string };
  };
  /** every message of the session so far, with parts (read dedupe/retention, 3D checkpoint) */
  messages: ToolMessage[];
  /** updates the running tool part's title/metadata (streams bash output) */
  metadata(input: { title?: string; metadata?: Metadata }): void | Promise<void>;
  /** permission check; rejects (PermissionDeniedError and friends) when the call must not proceed */
  ask(request: ToolPermissionRequest): Promise<void>;
  /** publishes `question.asked` and parks until the host answers; rejects with `Error("The user dismissed this question")` */
  askQuestion(questions: QuestionPrompt[]): Promise<string[][]>;
  /** publishes `file.edited` */
  fileEdited(file: string): void;
  /** publishes `file.watcher.updated` */
  fileWatcherUpdated(file: string, event: WatcherEvent): void;
  /** replaces the session's todo list and publishes `todo.updated` */
  updateTodos(todos: TodoItem[]): Promise<void>;
  /** runs a child session for the task tool */
  runSubagent(request: SubagentRequest): Promise<SubagentResult>;
  /** throws when the session is already as deep as `subagent_depth` allows; the task tool checks it before asking */
  checkSubagentDepth?(): void | Promise<void>;
}

export type JsonSchema = Record<string, unknown>;

/** A registered tool as the model sees it, plus its runner. */
export interface ToolDefinition {
  id: string;
  description: string;
  /** the exact JSON schema sent to the provider (key order included) */
  jsonSchema: JsonSchema;
  /**
   * Validates `rawArgs`, then runs the tool. Throws for model-visible errors: the message is the tool error text
   * (InvalidArgumentsError for bad input). The generic truncation wrapper is applied by `executeTool`, not here.
   */
  run(rawArgs: unknown, ctx: ToolContext): Promise<ToolResult>;
  /** Provided tools only (phase 3 `toolProviders`): called once by the registry with the builtin tools by id, for a tool that wraps another (read_many wraps read). */
  attach?(builtin: ReadonlyMap<string, ToolDefinition>): void;
}
