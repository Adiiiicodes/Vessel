// One LLM step as persisted parts and events (old `session/processor.ts`). `runStep` delivers normalised stream
// events; this turns them into the part state machine the host reads: step-start, reasoning, text, tool parts
// (pending -> running -> completed | error), step-finish with tokens/cost/provider. It also owns the failure side:
// retry with status events, halt (assistant error + `session.error`), and cleanup of whatever the step left open.
import type { ResolvedConfig } from '../config/index.js';
import type { Compaction } from '../context/index.js';
import type { Instance } from '../server/index.js';
import { newPartId } from '../ids/index.js';
import {
  abortError,
  errorMessage,
  fromError,
  runStep,
  withRetry,
  type ModelInfo,
  type PreparedRequest,
  type StepEvent,
  type StepInput,
} from '../llm/index.js';
import { PermissionRejectedError, QuestionRejectedError } from '../permission/index.js';
import type { HookContext, Phase2, StepReport, StepToolCall } from '../phase2/index.js';
import { activeToolList } from '../phase2/telemetry.js';
import type { AssistantMessage, FilePart, JsonRecord, Part, ReasoningPart, TextPart, ToolPart } from '../store/index.js';
import { FileWritingTracker, liveTool } from './file-writing.js';
import type { SessionOps } from './ops.js';

export const DOOM_LOOP_THRESHOLD = 3;
/** how long cleanup waits for in-flight tool calls to settle before marking them aborted */
export const TOOL_SETTLE_MS = 250;

export type StepResult = 'stop' | 'continue' | 'compact';

export interface ProcessorInput {
  ops: SessionOps;
  instance: Instance;
  config: ResolvedConfig;
  compactor: Compaction;
  message: AssistantMessage;
  model: ModelInfo;
  signal: AbortSignal;
  fetch?: typeof fetch | undefined;
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /** permission ask for `doom_loop` (agent rules only) */
  askDoomLoop(input: { tool: string; input: JsonRecord }): Promise<void>;
  /** a step finished (the loop schedules the change summary for `parentID`) */
  onStepFinish(parentID: string): void;
  /** Phase 2: the hook bundle and this step's hook context (`kind` names the step in telemetry) */
  phase2?: { phase2: Phase2; ctx: HookContext; kind: StepReport['kind'] };
  /** Phase 2 request stash: called with the request as it was prepared, before it is sent */
  onPrepared?: (prepared: PreparedRequest) => void;
  /** compaction fork: the summary request carries the main tools, so a tool call the model emits is dropped instead of failing the step */
  discardToolCalls?: boolean;
  /** `invalid.echoCapChars` flag value, passed on to the stream's tool-call repair */
  invalidEchoCapChars?: number;
  /** `sse.toolInputDeltas` flag: publish `astra.file.writing` while a write/edit call streams its arguments */
  liveFileWriting?: boolean;
}

interface ToolCall {
  partID: string;
  messageID: string;
  sessionID: string;
  done: Promise<void>;
  settle(): void;
}

export interface ToolCompletion {
  title: string;
  metadata: JsonRecord;
  output: string;
  attachments?: FilePart[] | undefined;
}

const isRecord = (value: unknown): value is JsonRecord => typeof value === 'object' && value !== null && !Array.isArray(value);

function isFilePart(value: unknown): value is FilePart {
  return isRecord(value) && value['type'] === 'file' && typeof value['mime'] === 'string' && typeof value['url'] === 'string';
}

/** `metadata` only when the provider reported some (parts of providers without metadata carry no key). */
function withMeta<T extends object>(base: T, metadata: unknown): T {
  return isRecord(metadata) && Object.keys(metadata).length > 0 ? { ...base, metadata } : base;
}

export class StepProcessor {
  /** a content-filter finish: the loop publishes the error after the step's own messages */
  contentFilter = false;
  private readonly toolcalls = new Map<string, ToolCall>();
  /** live-code trackers by call id; stays empty with the flag off */
  private readonly liveCalls = new Map<string, FileWritingTracker>();
  private currentText: TextPart | undefined;
  private readonly reasoning = new Map<string, ReasoningPart>();
  private blocked = false;
  private needsCompaction = false;
  private aborted = false;
  /** Phase 2: the request of the current attempt and when it was sent (only tracked while a `postStep` hook exists) */
  private currentStep: Omit<StepInput, 'signal' | 'fetch'> | undefined;
  private requestedAt = 0;
  /** inside a provider attempt; false while waiting between retries */
  private attempting = false;
  private backingOff = false;

  constructor(private readonly input: ProcessorInput) {
    // the hook context is shared with the tool wrapper, so one seam serves preTool, postTool and postStep
    if (input.phase2) input.phase2.ctx.abortTurn = (error) => this.abortTurn(error);
  }

  /** Phase 2 `ctx.abortTurn`: ends the turn the way a provider error does (first error wins, published once). */
  private abortTurn(error: Extract<NonNullable<AssistantMessage['error']>, { name: 'StuckLoopError' }>): void {
    if (this.message.error) return;
    this.message.error = error;
    this.message.finish = 'error';
    this.input.ops.publishError(this.sessionID, error);
    this.input.instance.setStatus(this.sessionID, { type: 'idle' });
  }

  get message(): AssistantMessage {
    return this.input.message;
  }

  private get sessionID(): string {
    return this.input.message.sessionID;
  }

  // ---- tool part bookkeeping ----

  private readToolCall(callID: string): { call: ToolCall; part: ToolPart } | undefined {
    const call = this.toolcalls.get(callID);
    if (!call) return undefined;
    const part = this.input.ops.getPart(call.sessionID, call.messageID, call.partID);
    if (!part || part.type !== 'tool') {
      this.toolcalls.delete(callID);
      return undefined;
    }
    return { call, part };
  }

  private settleToolCall(callID: string): void {
    const call = this.toolcalls.get(callID);
    this.toolcalls.delete(callID);
    call?.settle();
  }

  /** Used by the tool wrapper for `ctx.metadata`: streams title/metadata into the running part. */
  updateToolCall(callID: string, update: (part: ToolPart) => ToolPart): ToolPart | undefined {
    const match = this.readToolCall(callID);
    if (!match) return undefined;
    return this.input.ops.updatePart(update(match.part));
  }

  /** Stores a tool result (from the stream, or directly by the tool wrapper when the run was aborted). */
  completeToolCall(callID: string, output: ToolCompletion): void {
    const match = this.readToolCall(callID);
    if (!match || match.part.state.status !== 'running') return;
    this.input.ops.updatePart({
      ...match.part,
      state: {
        status: 'completed',
        input: match.part.state.input,
        output: output.output,
        metadata: output.metadata,
        title: output.title,
        time: { start: match.part.state.time.start, end: Date.now() },
        ...(output.attachments?.length ? { attachments: output.attachments } : {}),
      },
    });
    this.settleToolCall(callID);
  }

  private failToolCall(callID: string, error: unknown): void {
    const match = this.readToolCall(callID);
    if (!match || match.part.state.status !== 'running') return;
    this.input.ops.updatePart({
      ...match.part,
      state: {
        status: 'error',
        input: match.part.state.input,
        error: errorMessage(error),
        // metadata streamed while running is kept so a failure retains its progress detail
        ...(match.part.state.metadata ? { metadata: match.part.state.metadata } : {}),
        time: { start: match.part.state.time.start, end: Date.now() },
      },
    });
    // only a plain reject stops the loop; a reject with feedback or a deny rule goes back to the model
    if (error instanceof PermissionRejectedError || error instanceof QuestionRejectedError) this.blocked = true;
    this.settleToolCall(callID);
  }

  private ensureToolCall(id: string, name: string): void {
    if (this.readToolCall(id)) return;
    const part = this.input.ops.updatePart<ToolPart>({
      id: newPartId(),
      messageID: this.message.id,
      sessionID: this.sessionID,
      type: 'tool',
      tool: name,
      callID: id,
      state: { status: 'pending', input: {}, raw: '' },
    });
    let settle!: () => void;
    const done = new Promise<void>((resolve) => (settle = resolve));
    this.toolcalls.set(id, { partID: part.id, messageID: part.messageID, sessionID: part.sessionID, done, settle });
  }

  /** live code: one tracker per streaming write-like call (flag `sse.toolInputDeltas`); synchronous, publishes through the bus only */
  private startLive(callID: string, name: string): void {
    const tool = this.input.liveFileWriting ? liveTool(name) : undefined;
    if (!tool || this.liveCalls.has(callID)) return;
    const { ops } = this.input;
    const sessionID = this.sessionID;
    this.liveCalls.set(callID, new FileWritingTracker(tool, (frame) => ops.publishFileWriting({ ...frame, sessionID, callID, tool })));
  }

  private closeLive(callID?: string): void {
    if (callID === undefined) {
      for (const tracker of this.liveCalls.values()) tracker.close();
      this.liveCalls.clear();
      return;
    }
    this.liveCalls.get(callID)?.close();
  }

  private finishReasoning(id: string): void {
    const part = this.reasoning.get(id);
    if (!part) return;
    part.time = { ...part.time, end: Date.now() };
    this.input.ops.updatePart(part);
    this.reasoning.delete(id);
  }

  private toolResult(name: string, output: unknown): ToolCompletion {
    if (isRecord(output) && typeof output['output'] === 'string') {
      const attachments = Array.isArray(output['attachments']) ? (output['attachments'] as unknown[]).filter(isFilePart) : [];
      return {
        title: typeof output['title'] === 'string' ? output['title'] : name,
        metadata: isRecord(output['metadata']) ? output['metadata'] : {},
        output: output['output'],
        attachments: attachments.length ? attachments : undefined,
      };
    }
    return {
      title: name,
      metadata: isRecord(output) ? output : {},
      output: typeof output === 'string' ? output : (JSON.stringify(output) ?? ''),
    };
  }

  // ---- stream events ----

  private async handleEvent(event: StepEvent): Promise<void> {
    const { ops } = this.input;
    const msg = this.message;
    switch (event.type) {
      case 'start-step':
        ops.updatePart({ id: newPartId(), messageID: msg.id, sessionID: this.sessionID, type: 'step-start' });
        return;

      case 'reasoning-start': {
        if (this.reasoning.has(event.id)) return;
        const part: ReasoningPart = withMeta(
          { id: newPartId(), messageID: msg.id, sessionID: this.sessionID, type: 'reasoning', text: '', time: { start: Date.now() } } as ReasoningPart,
          event.metadata,
        );
        this.reasoning.set(event.id, part);
        ops.updatePart(part);
        return;
      }
      case 'reasoning-delta': {
        const part = this.reasoning.get(event.id);
        if (!part) return; // orphan delta: dropped like the old harness
        part.text += event.text;
        if (event.metadata) part.metadata = event.metadata;
        ops.updatePartDelta({ sessionID: part.sessionID, messageID: part.messageID, partID: part.id, field: 'text', delta: event.text });
        return;
      }
      case 'reasoning-end': {
        const part = this.reasoning.get(event.id);
        if (part && event.metadata) part.metadata = event.metadata;
        this.finishReasoning(event.id);
        return;
      }

      case 'text-start':
        this.currentText = withMeta(
          { id: newPartId(), messageID: msg.id, sessionID: this.sessionID, type: 'text', text: '', time: { start: Date.now() } } as TextPart,
          event.metadata,
        );
        ops.updatePart(this.currentText);
        return;
      case 'text-delta': {
        const part = this.currentText;
        if (!part) return;
        part.text += event.text;
        if (event.metadata) part.metadata = event.metadata;
        ops.updatePartDelta({ sessionID: part.sessionID, messageID: part.messageID, partID: part.id, field: 'text', delta: event.text });
        return;
      }
      case 'text-end': {
        const part = this.currentText;
        if (!part) return;
        const end = Date.now();
        part.time = { start: part.time?.start ?? end, end };
        if (event.metadata) part.metadata = event.metadata;
        ops.updatePart(part);
        this.currentText = undefined;
        return;
      }

      case 'tool-input-start':
        if (msg.summary && this.input.discardToolCalls) return;
        if (msg.summary) throw new Error(`Tool call not allowed while generating summary: ${event.name}`);
        this.ensureToolCall(event.id, event.name);
        this.startLive(event.id, event.name);
        return;
      case 'tool-input-delta':
      case 'tool-input-end':
        if (this.input.discardToolCalls) return;
        this.ensureToolCall(event.id, event.name);
        if (event.type === 'tool-input-delta') this.liveCalls.get(event.id)?.feed(event.text);
        else this.closeLive(event.id);
        return;

      case 'tool-call': {
        if (msg.summary && this.input.discardToolCalls) return;
        if (msg.summary) throw new Error(`Tool call not allowed while generating summary: ${event.name}`);
        this.closeLive(event.id);
        this.ensureToolCall(event.id, event.name);
        const input = isRecord(event.input) ? event.input : { value: event.input };
        this.updateToolCall(event.id, (match) => {
          const next: ToolPart = {
            ...match,
            tool: event.name,
            state:
              match.state.status === 'running'
                ? { ...match.state, input }
                : { status: 'running', input, time: { start: Date.now() } },
          };
          if (event.metadata) next.metadata = event.metadata;
          return next;
        });
        await this.checkDoomLoop(event.name, input);
        return;
      }

      case 'tool-result':
        if (this.readToolCall(event.id)) this.completeToolCall(event.id, this.toolResult(event.name, event.output));
        return;
      case 'tool-error':
        this.failToolCall(event.id, event.error);
        return;

      case 'finish-step': {
        for (const id of [...this.reasoning.keys()]) this.finishReasoning(id);
        msg.finish = event.reason;
        msg.cost += event.cost;
        msg.tokens = event.tokens;
        // a content-filter finish is an error of the turn: the message already carries it in the frames below
        if (event.reason === 'content-filter' && !msg.error) {
          msg.error = { name: 'ContentFilterError', data: { message: "The response was blocked by the provider's content filter" } };
          this.contentFilter = true;
        }
        const part: Part = {
          id: newPartId(),
          reason: event.reason,
          messageID: msg.id,
          sessionID: this.sessionID,
          type: 'step-finish',
          ...(event.provider ? { provider: event.provider } : {}),
          tokens: event.tokens,
          cost: event.cost,
        };
        ops.updatePart(part);
        msg.time.completed = Date.now();
        ops.updateMessage(msg);
        this.input.onStepFinish(msg.parentID);
        if (!msg.summary && this.input.compactor.isOverflow({ tokens: event.tokens, model: this.input.model })) {
          this.needsCompaction = true;
        }
        if (this.input.phase2?.phase2.hooks.has('postStep')) await this.reportStep(event);
        return;
      }

      case 'finish':
        return;
    }
  }

  /** Phase 2 `postStep`: the finished step with its tool calls (read from the stored parts: tools have completed by now). */
  private async reportStep(event: Extract<StepEvent, { type: 'finish-step' }>): Promise<void> {
    const { phase2: p2, ctx, kind } = this.input.phase2 as NonNullable<ProcessorInput['phase2']>;
    const step = this.currentStep;
    if (!step) return;
    const respondedAt = Date.now();
    const toolCalls: StepToolCall[] = [];
    for (const part of this.input.ops.store.getMessage(this.sessionID, this.message.id)?.parts ?? []) {
      if (part.type !== 'tool' || (part.state.status !== 'completed' && part.state.status !== 'error')) continue;
      toolCalls.push({
        tool: part.tool,
        ok: part.state.status === 'completed',
        ...(part.state.status === 'error' ? { error: part.state.error } : {}),
        durationMs: part.state.time.end - part.state.time.start,
      });
    }
    await p2.hooks.postStep(ctx, {
      kind,
      messageID: this.message.id,
      finish: event.reason,
      tokens: event.tokens,
      costUsd: event.cost,
      hit: event.cache.hit,
      miss: event.cache.miss,
      ...(event.provider?.model ? { servedModel: event.provider.model } : {}),
      requestedAt: this.requestedAt,
      respondedAt,
      durationMs: respondedAt - this.requestedAt,
      toolCalls,
      request: { system: step.system, tools: activeToolList(step.tools, step.user.tools), messages: step.messages },
    });
  }

  /** Three identical consecutive tool parts in this one message ask `doom_loop` (old behaviour, one message only). */
  private async checkDoomLoop(tool: string, input: JsonRecord): Promise<void> {
    const parts = this.input.ops.store.getMessage(this.sessionID, this.message.id)?.parts ?? [];
    const recent = parts.slice(-DOOM_LOOP_THRESHOLD);
    if (
      recent.length !== DOOM_LOOP_THRESHOLD ||
      !recent.every(
        (part) =>
          part.type === 'tool' &&
          part.tool === tool &&
          part.state.status !== 'pending' &&
          JSON.stringify(part.state.input) === JSON.stringify(input),
      )
    ) {
      return;
    }
    await this.input.askDoomLoop({ tool, input });
  }

  // ---- failure side ----

  /** Synchronous on purpose: an abort must publish `session.error` and idle before any tool can finish. */
  private halt(error: unknown): void {
    const { ops, instance, config } = this.input;
    const msg = this.message;
    const parsed = fromError(error, { providerID: msg.providerID, aborted: this.aborted });
    if (parsed.name === 'ContextOverflowError') {
      if (config.compaction?.auto === false && !msg.summary) {
        msg.error = parsed;
        msg.finish = 'error';
        ops.publishError(this.sessionID, parsed);
        instance.setStatus(this.sessionID, { type: 'idle' });
        return;
      }
      this.needsCompaction = true;
      ops.publishError(this.sessionID, parsed);
      return;
    }
    msg.error = parsed;
    ops.publishError(this.sessionID, parsed);
    instance.setStatus(this.sessionID, { type: 'idle' });
  }

  /** Close what the step left open, mark unfinished tool calls aborted, stamp completion. */
  private async cleanup(): Promise<void> {
    const { ops } = this.input;
    this.closeLive();
    if (this.currentText) {
      const end = Date.now();
      this.currentText.time = { start: this.currentText.time?.start ?? end, end };
      ops.updatePart(this.currentText);
      this.currentText = undefined;
    }
    for (const part of this.reasoning.values()) {
      const end = Date.now();
      ops.updatePart({ ...part, time: { start: part.time.start, end } });
    }
    this.reasoning.clear();

    // a tool that was told to stop gets a moment to store its own result
    await Promise.all(
      [...this.toolcalls.values()].map(
        (call) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, TOOL_SETTLE_MS);
            void call.done.then(() => {
              clearTimeout(timer);
              resolve();
            });
          }),
      ),
    );

    for (const callID of [...this.toolcalls.keys()]) {
      const match = this.readToolCall(callID);
      if (!match) continue;
      const part = match.part;
      const end = Date.now();
      const metadata = 'metadata' in part.state && isRecord(part.state.metadata) ? part.state.metadata : {};
      ops.updatePart({
        ...part,
        state: {
          status: 'error',
          input: part.state.input,
          error: 'Tool execution aborted',
          metadata: { ...metadata, interrupted: true },
          time: { start: 'time' in part.state ? part.state.time.start : end, end },
        },
      });
    }
    this.toolcalls.clear();
    this.message.time.completed = Date.now();
    ops.updateMessage(this.message);
  }

  async process(step: Omit<StepInput, 'signal' | 'fetch'>): Promise<StepResult> {
    const { instance, signal } = this.input;
    this.needsCompaction = false;
    if (this.input.phase2?.phase2.hooks.has('preStep')) await this.input.phase2.phase2.hooks.preStep(this.input.phase2.ctx);
    // Registered before the request starts, so on abort this runs first: session.error and idle are published
    // before the stream or any tool reacts to the same signal.
    // An abort between retry attempts (during the back-off) is not halted: the old harness only handled the interrupt
    // inside the attempt, so that message ends with no error (golden retry-5xx-abort).
    const onAbort = (): void => {
      this.aborted = true;
      if (this.attempting && !this.message.error) this.halt(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      try {
        await withRetry(
          async () => {
            this.backingOff = false;
            this.currentText = undefined;
            this.reasoning.clear();
            instance.setStatus(this.sessionID, { type: 'busy' });
            this.attempting = true;
            if (this.input.phase2?.phase2.hooks.has('postStep')) {
              this.currentStep = step;
              this.requestedAt = Date.now();
            }
            try {
              await runStep(
                { ...step, signal, ...(this.input.fetch ? { fetch: this.input.fetch } : {}), ...(this.input.invalidEchoCapChars ? { invalidEchoCapChars: this.input.invalidEchoCapChars } : {}), ...(this.input.onPrepared ? { onPrepared: this.input.onPrepared } : {}) },
                (event) => this.handleEvent(event),
              );
            } finally {
              this.attempting = false;
              this.closeLive(); // a cut stream or an abort ends the open entries; a retry starts clean
            }
          },
          {
            classify: (error) => fromError(error, { providerID: this.message.providerID, aborted: this.aborted }),
            onRetry: (status) => {
              this.backingOff = true;
              instance.setStatus(this.sessionID, status);
            },
            signal,
            ...(this.input.sleep ? { sleep: this.input.sleep } : {}),
          },
        );
      } catch (error) {
        if (signal.aborted) {
          this.aborted = true;
          // already halted by the listener when the abort hit an attempt; a back-off abort stays silent
          if (!this.message.error && !this.backingOff) this.halt(abortError());
        } else {
          this.halt(error);
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      await this.cleanup();
    }
    if (this.needsCompaction) return 'compact';
    if (this.blocked || this.message.error) return 'stop';
    return 'continue';
  }
}
