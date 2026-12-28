// Per-step telemetry (09-phase2-design.md section 3.2): the record, the prefix fingerprints that expose cache-breaking
// drift, and the JSONL trace sink. Pure helpers only; builtin/telemetry.ts wires them to the `postStep` hook.
//
// A record is a SUPERSET of `TraceStep` of packages/astra-eval/types.ts (index, tokens{input,output,reasoning,cache{read,
// write}}, cost, reason, toolCalls, durationMs, error?), so every line of the JSONL sink is a valid eval trace step and the
// same object is the payload of the bus event `astra.step.telemetry`. `tokens.input` is the NON-cached prompt (the miss),
// `tokens.cache.read` the hit, as in the stored step-finish part.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ModelMessage } from 'ai';
import type { LlmTool } from '../llm/types.js';
import type { Features } from './features.js';
import type { HookContext, StepReport, StepToolCall } from './hooks.js';

export const TELEMETRY_EVENT = 'astra.step.telemetry';

export type FirstDivergedSegment = 'first' | 'none' | 'system' | 'tools' | `history@${number}`;

export interface TelemetryRecord {
  // ---- TraceStep ----
  /** 0-based, monotonic per session, all kinds */
  index: number;
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  /** harness-computed cost of the step (the host's rate card stays authoritative) */
  cost: number;
  reason: string;
  toolCalls: StepToolCall[];
  durationMs: number;
  error?: string;
  // ---- Astra ----
  sessionID: string;
  messageID: string;
  /** `title` = the session title side call (no step message, no prefix fingerprint) */
  kind: StepReport['kind'] | 'title';
  agent: string;
  model: string;
  servedModel?: string;
  /** `fork-worker` records: the plan units this worker was assigned and its fork */
  unitIds?: string[];
  forkId?: string;
  requestedAt: string;
  respondedAt: string;
  /** provider-reported cache hit / miss prompt tokens; hitRatio = hit / (hit + miss + cacheWrite), 0 without prompt tokens */
  cacheHit: number;
  cacheMiss: number;
  hitRatio: number;
  prefix?: {
    /** sha256 prefix (16 hex) of the system text */
    systemHash: string;
    /** of the tools that were sent: active, minus `invalid`, minus `user.tools: {x:false}`, as JSON in wire order */
    toolsHash: string;
    historyHash: string;
    messages: number;
    /** against the previous request of the same session and kind; `system` also re-bills the tools after it (E1) */
    firstDivergedSegment: FirstDivergedSegment;
  };
}

export const hashJson = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** The tools block as sent: what the model can call (not `invalid`), minus the turn's `tools: {name: false}`, sorted like the request. */
export function activeToolList(tools: readonly LlmTool[], userTools?: Record<string, boolean>): LlmTool[] {
  return tools.filter((t) => t.id !== 'invalid' && userTools?.[t.id] !== false).sort((a, b) => a.id.localeCompare(b.id));
}

export const toolsHash = (tools: readonly LlmTool[]): string => hashJson(tools.map((t) => [t.id, t.description, t.jsonSchema]));

/** Remembers the previous request fingerprint per key and says where the next one first differs from it. */
export class PrefixTracker {
  private readonly previous = new Map<string, { system: string; tools: string; messages: string[] }>();

  observe(key: string, system: string, tools: string, messages: readonly ModelMessage[]): { historyHash: string; messageHashes: string[]; segment: FirstDivergedSegment } {
    const messageHashes = messages.map((m) => hashJson(m));
    const prev = this.previous.get(key);
    this.previous.set(key, { system, tools, messages: messageHashes });
    let segment: FirstDivergedSegment = 'first';
    if (prev) {
      segment = 'none';
      if (prev.system !== system) segment = 'system';
      else if (prev.tools !== tools) segment = 'tools';
      else {
        const common = Math.min(prev.messages.length, messageHashes.length);
        let i = 0;
        while (i < common && prev.messages[i] === messageHashes[i]) i++;
        if (i < common || messageHashes.length < prev.messages.length) segment = `history@${i}`;
      }
    }
    return { historyHash: hashJson(messageHashes), messageHashes, segment };
  }
}

export function buildRecord(input: { index: number; sessionID: string; agent: string; model: string; report: StepReport; prefix?: TelemetryRecord['prefix']; worker?: { unitIds: string[]; forkId: string } }): TelemetryRecord {
  const { report } = input;
  const promptTokens = report.hit + report.miss + report.tokens.cache.write;
  return {
    index: input.index,
    tokens: { input: report.tokens.input, output: report.tokens.output, reasoning: report.tokens.reasoning, cache: { ...report.tokens.cache } },
    cost: report.costUsd,
    reason: report.finish,
    toolCalls: report.toolCalls,
    durationMs: report.durationMs,
    sessionID: input.sessionID,
    messageID: report.messageID,
    kind: report.kind,
    agent: input.agent,
    model: input.model,
    ...(report.servedModel === undefined ? {} : { servedModel: report.servedModel }),
    ...(input.worker ? { unitIds: input.worker.unitIds, forkId: input.worker.forkId } : {}),
    requestedAt: new Date(report.requestedAt).toISOString(),
    respondedAt: new Date(report.respondedAt).toISOString(),
    cacheHit: report.hit,
    cacheMiss: report.miss,
    hitRatio: promptTokens > 0 ? report.hit / promptTokens : 0,
    ...(input.prefix ? { prefix: input.prefix } : {}),
  };
}

/** The record of a session title call: the small-model side call that never passes through the step processor. */
export function buildTitleRecord(input: {
  index: number;
  sessionID: string;
  /** the first user message the title was generated from (the call has no message of its own) */
  messageID: string;
  model: string;
  result: { reason: string; tokens: TelemetryRecord['tokens']; cost: number; provider?: { model?: string } | undefined };
  requestedAt: number;
  respondedAt: number;
}): TelemetryRecord {
  const { tokens } = input.result;
  const prompt = tokens.input + tokens.cache.read + tokens.cache.write;
  return {
    index: input.index,
    tokens: { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cache: { ...tokens.cache } },
    cost: input.result.cost,
    reason: input.result.reason,
    toolCalls: [],
    durationMs: input.respondedAt - input.requestedAt,
    sessionID: input.sessionID,
    messageID: input.messageID,
    kind: 'title',
    agent: 'title',
    model: input.model,
    ...(input.result.provider?.model ? { servedModel: input.result.provider.model } : {}),
    requestedAt: new Date(input.requestedAt).toISOString(),
    respondedAt: new Date(input.respondedAt).toISOString(),
    cacheHit: tokens.cache.read,
    cacheMiss: tokens.input,
    hitRatio: prompt > 0 ? tokens.cache.read / prompt : 0,
  };
}

/** Next 0-based record index for a counter key (a session id for step/summary/child records; `<id>:title` for its title call, so step indexes stay 0-based for eval traces). */
export function nextRecordIndex(counters: Map<string, number>, key: string): number {
  const index = counters.get(key) ?? 0;
  counters.set(key, index + 1);
  return index;
}

/** Emits the bus event and, with `telemetry.trace`, appends the JSONL line. */
export function publishRecord(ctx: Pick<HookContext, 'emit'>, features: Features, log: (level: 'warn', message: string, data?: Record<string, unknown>) => void, record: TelemetryRecord): void {
  ctx.emit(TELEMETRY_EVENT, { ...record });
  if (features.telemetry.trace) {
    const failed = appendTrace(features.telemetry.trace, record);
    if (failed) log('warn', 'telemetry trace write failed', { error: failed });
  }
}

/** `trace` is a `.jsonl` file, else a directory that gets one file per session. */
export const traceFile = (trace: string, sessionID: string): string => (trace.endsWith('.jsonl') ? trace : join(trace, `${sessionID}.jsonl`));

/** Appends one line. Never throws: a full disk must not break a generation. Returns the error text on failure. */
export function appendTrace(trace: string, record: TelemetryRecord): string | undefined {
  try {
    const file = traceFile(trace, record.sessionID);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
