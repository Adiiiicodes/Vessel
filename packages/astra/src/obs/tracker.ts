// Hook-driven span builder (09 section 7.2). Spans come from the Phase 2 hooks only, so no hot file is touched:
//   turn  `invoke_agent <agent>`  opened at the first `preStep` of a turn, closed at the `postStep` that has no tool calls
//   step  `chat <model>`          `preStep` .. `postStep` (a compaction summary is a chat span with astra.kind=summary)
//   tool  `execute_tool <name>`   child of the step, built at `postTool` (start = end - ms)
// A subagent session's turn is linked to the parent's `task` tool span when that tool finishes (its `metadata.sessionId`),
// so the child spans wait in a buffer until then. Known gaps, by construction of the hook points (see 14-hooks-and-observability):
// a step that ends in a provider error never reaches `postStep` (it is closed as an error at the session's next `preStep`, or
// by `sweep`), and a tool denied by `preTool` has no `postTool` (no span).
import { randomBytes } from 'node:crypto';
import type { HookContext, Hooks, StepReport } from '../phase2/hooks.js';
import { buildRecord, hashJson, PrefixTracker, toolsHash } from '../phase2/telemetry.js';
import type { AttrValue, ObsSpan, SpanExporter } from './types.js';

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');

interface Turn {
  root: ObsSpan;
  started: number;
  ended: number;
  lastEnd: number;
  cost: number;
  input: number;
  output: number;
}
interface OpenStep {
  span: ObsSpan;
  tools: ObsSpan[];
  inflight: number;
  lastActivity: number;
}
interface Sess {
  turn: Turn | undefined;
  step: OpenStep | undefined;
  /** the session ran as a subagent (a `child` step was seen, or a parent's `task` tool named it) */
  child: boolean;
  /** where this subagent session hangs, once the parent's `task` tool finished */
  link?: { traceId: string; parentSpanId: string };
  pending: ObsSpan[];
  index: number;
}

export interface TrackerOptions {
  exporter: SpanExporter;
  now?: () => number;
  /** an open step with no tool in flight and no activity for this long is closed as `incomplete` by `sweep` (default 10 min) */
  staleMs?: number;
}

export class ObsTracker {
  private readonly sessions = new Map<string, Sess>();
  private readonly prefixes = new PrefixTracker();
  private readonly now: () => number;
  private readonly staleMs: number;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: TrackerOptions) {
    this.now = options.now ?? Date.now;
    this.staleMs = options.staleMs ?? 600_000;
  }

  private sess(id: string): Sess {
    let s = this.sessions.get(id);
    if (!s) this.sessions.set(id, (s = { turn: undefined, step: undefined, child: false, pending: [], index: 0 }));
    return s;
  }

  private span(name: string, kind: ObsSpan['kind'], parent: ObsSpan | undefined, start: number, attributes: Record<string, AttrValue>): ObsSpan {
    return { traceId: parent?.traceId ?? hex(16), spanId: hex(8), ...(parent ? { parentSpanId: parent.spanId } : {}), name, kind, startMs: start, endMs: start, attributes, status: 'unset' };
  }

  /** Hand a finished span to the exporter, or park it while it waits for its parent (subagent sessions). */
  private emit(s: Sess, span: ObsSpan, root = false): void {
    if (s.link) {
      span.traceId = s.link.traceId;
      if (root) span.parentSpanId = s.link.parentSpanId;
    } else if (s.child) {
      s.pending.push(span);
      return;
    }
    this.options.exporter.export([span]);
  }

  private startTurn(s: Sess, ctx: HookContext, at: number): Turn {
    const root = this.span(`invoke_agent ${ctx.agent}`, 'internal', undefined, at, {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': ctx.agent,
      'gen_ai.conversation.id': ctx.sessionID,
      'gen_ai.provider.name': ctx.model.providerID,
      'gen_ai.request.model': ctx.model.modelID,
    });
    return (s.turn = { root, started: 0, ended: 0, lastEnd: at, cost: 0, input: 0, output: 0 });
  }

  private endTurn(s: Sess, error?: { type: string; message?: string }): void {
    const turn = s.turn;
    if (!turn) return;
    s.turn = undefined;
    const { root } = turn;
    root.endMs = Math.max(turn.lastEnd, root.startMs);
    root.attributes['astra.session.kind'] = s.child ? 'child' : 'main';
    root.attributes['astra.turn.steps'] = turn.ended;
    root.attributes['astra.cost.usd'] = turn.cost;
    root.attributes['gen_ai.usage.input_tokens'] = turn.input;
    root.attributes['gen_ai.usage.output_tokens'] = turn.output;
    if (error) {
      root.status = 'error';
      root.attributes['error.type'] = error.type;
      if (error.message) root.statusMessage = error.message;
    }
    this.emit(s, root, true);
  }

  /** A step that never reported (provider error, abort): close it as an error, and its turn with it. */
  private closeDangling(s: Sess, ctx: HookContext | undefined): void {
    const open = s.step;
    if (!open) return;
    s.step = undefined;
    let error = { type: 'incomplete', message: 'the step ended without a postStep (provider error, abort or restart)' };
    for (const m of [...(ctx?.messages() ?? [])].reverse()) {
      if (m.info.role === 'assistant' && m.info.error) {
        error = { type: m.info.error.name, message: String((m.info.error.data as { message?: unknown } | undefined)?.message ?? '') };
        break;
      }
    }
    const { span } = open;
    span.endMs = Math.max(open.lastActivity, span.startMs);
    span.status = 'error';
    span.attributes['error.type'] = error.type;
    if (error.message) span.statusMessage = error.message;
    for (const tool of open.tools) this.emit(s, tool);
    this.emit(s, span);
    if (s.turn) {
      s.turn.lastEnd = span.endMs;
      this.endTurn(s, error);
    }
  }

  private preStep(ctx: HookContext): void {
    const s = this.sess(ctx.sessionID);
    const at = this.now();
    this.closeDangling(s, ctx);
    // the step counter restarts at 1 per runLoop: a turn that already started step 1 and is still open never finished
    if (s.turn && ctx.step === 1 && s.turn.started > 0) this.endTurn(s, { type: 'incomplete', message: 'the turn ended without a final step' });
    const turn = s.turn ?? this.startTurn(s, ctx, at);
    turn.started++;
    s.step = { span: this.span(`chat ${ctx.model.modelID}`, 'client', turn.root, at, {}), tools: [], inflight: 0, lastActivity: at };
    this.timer ??= setInterval(() => this.sweep(), 30_000).unref();
  }

  private preTool(ctx: HookContext): void {
    const open = this.sessions.get(ctx.sessionID)?.step;
    if (open) {
      open.inflight++;
      open.lastActivity = this.now();
    }
  }

  private postTool(ctx: HookContext, call: Parameters<NonNullable<Hooks['postTool']>>[1]): void {
    const s = this.sess(ctx.sessionID);
    const open = s.step;
    const end = this.now();
    if (open) {
      open.inflight = Math.max(0, open.inflight - 1);
      open.lastActivity = end;
    }
    const failure = 'error' in call.result ? call.result.error : undefined;
    const tool = this.span(`execute_tool ${call.tool}`, 'internal', open?.span ?? s.turn?.root, end - call.ms, {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': call.tool,
      'gen_ai.tool.call.id': call.callID,
      'gen_ai.tool.type': 'function',
      'gen_ai.conversation.id': ctx.sessionID,
    });
    tool.endMs = end;
    if (failure !== undefined) {
      tool.status = 'error';
      tool.statusMessage = failure.slice(0, 500);
      tool.attributes['error.type'] = 'tool_error';
    }
    if (open) open.tools.push(tool);
    else this.emit(s, tool);
    const childID = 'metadata' in call.result ? call.result.metadata['sessionId'] : undefined;
    if (call.tool === 'task' && typeof childID === 'string') this.link(childID, tool);
  }

  /** The subagent session `childID` ran inside `tool`: its buffered spans join the parent's trace. */
  private link(childID: string, tool: ObsSpan): void {
    // ponytail: one level; a grandchild that was parked under a still-unlinked child keeps that child's old trace id (subagent_depth defaults to 1)
    const child = this.sess(childID);
    child.child = true;
    child.link = { traceId: tool.traceId, parentSpanId: tool.spanId };
    const parked = child.pending;
    child.pending = [];
    for (const span of parked) this.emit(child, span, span.attributes['gen_ai.operation.name'] === 'invoke_agent');
  }

  private postStep(ctx: HookContext, report: StepReport): void {
    const s = this.sess(ctx.sessionID);
    if (report.kind === 'child' || report.kind === 'fork-worker') s.child = true;
    if (!s.step) this.preStep(ctx); // a postStep without its preStep should not happen; keep the data anyway
    const open = s.step as OpenStep;
    s.step = undefined;
    const turn = s.turn as Turn;
    const system = hashJson(report.request.system);
    const tools = toolsHash(report.request.tools);
    const seen = this.prefixes.observe(`${ctx.sessionID}:${report.kind}`, system, tools, report.request.messages);
    const record = buildRecord({
      index: s.index++,
      sessionID: ctx.sessionID,
      agent: ctx.agent,
      model: `${ctx.model.providerID}/${ctx.model.modelID}`,
      report,
      prefix: { systemHash: system, toolsHash: tools, historyHash: seen.historyHash, messages: seen.messageHashes.length, firstDivergedSegment: seen.segment },
    });
    const { tokens } = record;
    const { span } = open;
    span.endMs = Math.max(report.respondedAt, span.startMs);
    // GenAI: input_tokens includes cached tokens and output_tokens includes reasoning; Astra's `tokens.input` is the miss only
    const input = tokens.input + tokens.cache.read + tokens.cache.write;
    const output = tokens.output + tokens.reasoning;
    Object.assign(span.attributes, {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': ctx.model.providerID,
      'gen_ai.request.model': ctx.model.modelID,
      ...(report.servedModel === undefined ? {} : { 'gen_ai.response.model': report.servedModel }),
      'gen_ai.response.finish_reasons': [report.finish],
      'gen_ai.conversation.id': ctx.sessionID,
      'gen_ai.agent.name': ctx.agent,
      'gen_ai.usage.input_tokens': input,
      'gen_ai.usage.output_tokens': output,
      'gen_ai.usage.cache_read.input_tokens': tokens.cache.read,
      'gen_ai.usage.cache_creation.input_tokens': tokens.cache.write,
      'gen_ai.usage.reasoning.output_tokens': tokens.reasoning,
      'astra.kind': report.kind,
      'astra.step.index': record.index,
      'astra.cost.usd': record.cost,
      'astra.cache.hit_tokens': record.cacheHit,
      'astra.cache.miss_tokens': record.cacheMiss,
      'astra.cache.hit_ratio': record.hitRatio,
      'astra.prefix.system_hash': system,
      'astra.prefix.tools_hash': tools,
      'astra.prefix.history_hash': seen.historyHash,
      'astra.prefix.diverged': seen.segment,
    } satisfies Record<string, AttrValue>);
    if (report.finish === 'error') {
      span.status = 'error';
      span.attributes['error.type'] = 'provider_error';
    }
    for (const tool of open.tools) this.emit(s, tool);
    this.emit(s, span);
    turn.ended++;
    turn.lastEnd = span.endMs;
    turn.cost += record.cost;
    turn.input += input;
    turn.output += output;
    // the turn is over at a step with no tool calls; a summary inside a turn never ends it, a lone summary (compaction outside the loop) does
    const over = report.kind === 'summary' ? turn.started === 1 : report.toolCalls.length === 0;
    if (report.finish === 'error') this.endTurn(s, { type: 'provider_error' });
    else if (over) this.endTurn(s);
  }

  /** Close steps silent for `staleMs` (a provider error ends a turn without any hook), then release unlinked subagent buffers. */
  sweep(): void {
    const at = this.now();
    for (const s of this.sessions.values()) {
      if (s.step && s.step.inflight === 0 && at - s.step.lastActivity > this.staleMs) this.closeDangling(s, undefined);
      const last = s.pending[s.pending.length - 1];
      if (last && at - last.endMs > this.staleMs) this.release(s);
    }
  }

  private release(s: Sess): void {
    const parked = s.pending;
    s.pending = [];
    s.child = false; // never linked: ship them as their own trace
    for (const span of parked) this.emit(s, span);
  }

  /** Process shutdown: close everything still open as incomplete and flush the exporter. */
  async shutdown(): Promise<void> {
    clearInterval(this.timer);
    for (const s of this.sessions.values()) {
      this.closeDangling(s, undefined);
      this.endTurn(s, { type: 'incomplete', message: 'shutdown' });
      this.release(s);
    }
    await this.options.exporter.flush?.();
  }

  hooks(): Hooks {
    return {
      preStep: (ctx) => this.preStep(ctx),
      postStep: (ctx, report) => this.postStep(ctx, report),
      preTool: (ctx) => this.preTool(ctx),
      postTool: (ctx, call) => this.postTool(ctx, call),
    };
  }
}
