// The activity log: ONE bus subscriber plus two Fastify hooks that turn what the harness already publishes into log lines.
// It is a pure observer on purpose: no Phase 2 hook is registered (that would add awaits to the loop and change event timing),
// no bus event is emitted (SSE consumers would see it) and no request or response is touched, so wire bodies are byte-identical
// with or without it. Hot path: `message.part.delta` returns after one Map lookup; `message.updated` only updates bookkeeping.
import type { FastifyInstance } from 'fastify';
import type { BusEvent } from '../events/index.js';
import type { AssistantError, StepFinishPart, ToolPart } from '../store/model.js';
import { dur, oneLine, pct, tok, toolArgs, usd } from './format.js';
import type { Fields, Logger } from './logger.js';

// ---- correlation headers (docs/astra-rebuild/26-backend-logging-plan.md 4.10) ----

export interface Correlation {
  generationId?: string;
  projectId?: string;
  turnId?: string;
  requestId?: string;
}

/** short and boring: letters, digits and `._:-`, at most 80 chars. Anything else is ignored, never trusted into a log line. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

function header(headers: Record<string, unknown>, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' && SAFE_ID.test(value) ? value : undefined;
}

/**
 * `x-md-generation-id`, `x-md-turn-id`, `x-md-project-id` and `x-request-id` (`<generationId>.<turnId>`, the fallback for the
 * first two when their own headers are absent). Malformed values are dropped one by one.
 */
export function parseCorrelation(headers: Record<string, unknown>): Correlation {
  const out: Correlation = {};
  const requestId = header(headers, 'x-request-id');
  let generationId = header(headers, 'x-md-generation-id');
  let turnId = header(headers, 'x-md-turn-id');
  if (requestId) {
    out.requestId = requestId;
    const dot = requestId.indexOf('.');
    if (dot > 0 && generationId === undefined && turnId === undefined) {
      const [g, t] = [requestId.slice(0, dot), requestId.slice(dot + 1)];
      if (SAFE_ID.test(g) && SAFE_ID.test(t)) [generationId, turnId] = [g, t];
    }
  }
  if (generationId) out.generationId = generationId;
  if (turnId) out.turnId = turnId;
  const projectId = header(headers, 'x-md-project-id');
  if (projectId) out.projectId = projectId;
  return out;
}

// ---- per-session bookkeeping ----

interface Track {
  id: string;
  parent?: string;
  agent?: string;
  model?: string;
  variant?: string;
  generationId?: string;
  projectId?: string;
  turnId?: string;
  busy: boolean;
  turn: number;
  turnStart: number;
  step: number;
  cur: number;
  stepStart: number;
  firstAt: number;
  steps: number;
  input: number;
  hit: number;
  out: number;
  reason: number;
  cost: number;
  tools: number;
  failed: number;
  children: number;
  lastIn: number;
  lastErr?: string;
  seen: Set<string>;
  userMsgs: Set<string>;
  userParts: Map<string, number>;
  compMsgs: Set<string>;
}

// ponytail: tracks are dropped oldest-first at this size; a session older than 500 newer ones loses its parent link
const MAX_TRACKS = 500;
const SESSION_PATH = /^\/session\/(ses[A-Za-z0-9_]+)/;

const errLabel = (error: AssistantError): string => `${error.name}${error.name === 'APIError' && error.data.statusCode ? `(${error.data.statusCode})` : ''}`;
const errText = (error: AssistantError): string => oneLine(String((error.data as { message?: unknown }).message ?? ''), 300);

export interface LogObserver {
  /** the correlation and parent fields a log line about `sessionID` carries (for the engine's own `log` callback) */
  fields(sessionID: string | undefined): Fields;
  bind(sessionID: string, correlation: Correlation): void;
  stop(): void;
}

export function attachLogging(app: FastifyInstance, log: Logger, now: () => number = Date.now): LogObserver {
  const { bus, features } = app.astra;
  const tracks = new Map<string, Track>();

  const ensure = (id: string): Track => {
    let t = tracks.get(id);
    if (t) return t;
    t = {
      id, busy: false, turn: 0, turnStart: 0, step: 0, cur: 0, stepStart: 0, firstAt: 0, steps: 0, input: 0, hit: 0, out: 0, reason: 0,
      cost: 0, tools: 0, failed: 0, children: 0, lastIn: 0, seen: new Set(), userMsgs: new Set(), userParts: new Map(), compMsgs: new Set(),
    };
    tracks.set(id, t);
    if (tracks.size > MAX_TRACKS) tracks.delete(tracks.keys().next().value as string);
    return t;
  };

  /** correlation ids, own first, else the parent session's (a subagent inherits the generation it runs in) */
  const ids = (t: Track): Fields => {
    const p = t.parent ? tracks.get(t.parent) : undefined;
    const out: Fields = {};
    const generationId = t.generationId ?? p?.generationId;
    const projectId = t.projectId ?? p?.projectId;
    const turnId = t.turnId ?? p?.turnId;
    if (generationId) out['generationId'] = generationId;
    if (projectId) out['projectId'] = projectId;
    if (turnId) out['turnId'] = turnId;
    return out;
  };

  const fieldsOf = (t: Track, extra: Fields = {}): Fields => ({
    sessionID: t.id,
    ...(t.parent ? { parent: t.parent } : {}),
    ...(t.agent ? { agent: t.agent } : {}),
    ...ids(t),
    ...extra,
  });

  const bind = (sessionID: string, c: Correlation): void => {
    const t = ensure(sessionID);
    const changed = (c.generationId !== undefined && c.generationId !== t.generationId) || (c.projectId !== undefined && c.projectId !== t.projectId);
    if (c.generationId) t.generationId = c.generationId;
    if (c.projectId) t.projectId = c.projectId;
    if (c.turnId) t.turnId = c.turnId;
    if (changed) {
      log.info('astra.session.bound', `session bound gen=${t.generationId ?? '-'} project=${t.projectId ?? '-'}`, fieldsOf(t, c.requestId ? { requestId: c.requestId } : {}));
    }
  };

  const turnBody = (t: Track): string => {
    const inAll = t.input;
    const parts = [
      `${t.steps} steps`,
      `${t.tools} tools${t.failed ? ` (${t.failed} failed)` : ''}`,
      `in ${tok(inAll)} (hit ${pct(t.hit, inAll)})`,
      `out ${tok(t.out)} (reason ${tok(t.reason)})`,
      usd(t.cost),
      dur(now() - t.turnStart),
    ];
    if (t.children) parts.push(`${t.children} subagents`);
    return parts.join(' · ');
  };

  const sessionOf = (url: string): string | undefined => SESSION_PATH.exec(url.split('?')[0] ?? '')?.[1];

  // ---- bus events ----

  const onPart = (sessionID: string, part: BusEvent<'message.part.updated'>['properties']['part']): void => {
    const t = ensure(sessionID);
    if (t.stepStart && t.firstAt === 0 && part.type !== 'step-start' && part.type !== 'step-finish') t.firstAt = now();
    switch (part.type) {
      case 'step-start':
        t.cur = t.step + 1;
        t.stepStart = now();
        t.firstAt = 0;
        return;
      case 'step-finish':
        return onStepFinish(t, part);
      case 'tool':
        return onTool(t, part);
      case 'text':
        if (t.userMsgs.has(part.messageID)) {
          if (!part.synthetic) t.userParts.set(part.id, part.text.length);
        } else if (part.time?.end && log.enabled('DEBUG') && !t.seen.has(`x${part.id}`)) {
          t.seen.add(`x${part.id}`);
          log.debug('llm.text', `text ${tok(part.text.length)} chars`, fieldsOf(t, { step: t.cur, chars: part.text.length }));
        }
        return;
      case 'reasoning':
        if (part.time.end && log.enabled('DEBUG') && !t.seen.has(`x${part.id}`)) {
          t.seen.add(`x${part.id}`);
          log.debug('llm.reasoning', `reasoning ${tok(part.text.length)} chars`, fieldsOf(t, { step: t.cur, chars: part.text.length }));
        }
        return;
      case 'compaction':
        if (t.seen.has(`c${part.id}`)) return;
        t.seen.add(`c${part.id}`);
        log.info(
          'compaction.start',
          `compaction ▸ start ${part.overflow ? 'overflow' : part.auto ? 'auto' : 'manual'} · context ~${tok(t.lastIn)} tokens · ${features.compaction.fork ? 'fork' : 'cold'} summary`,
          fieldsOf(t, { trigger: part.overflow ? 'overflow' : part.auto ? 'auto' : 'manual', contextTokens: t.lastIn, mode: features.compaction.fork ? 'fork' : 'cold' }),
        );
        return;
      default:
    }
  };

  const onStepFinish = (t: Track, part: StepFinishPart): void => {
    const total = part.tokens.input + part.tokens.cache.read + part.tokens.cache.write;
    const out = part.tokens.output + part.tokens.reasoning;
    if (t.compMsgs.has(part.messageID)) {
      t.cost += part.cost;
      log.info(
        'compaction.summary',
        `compaction ▸ summary in ${tok(total)} (hit ${pct(part.tokens.cache.read, total)}) · out ${tok(out)} · ${usd(part.cost)}${t.stepStart ? ` · ${dur(now() - t.stepStart)}` : ''}`,
        fieldsOf(t, { message: part.messageID, tokensIn: total, tokensOut: out, cost: part.cost }),
      );
      t.stepStart = 0;
      return;
    }
    const n = t.cur > t.step ? t.cur : t.step + 1;
    t.step = n;
    t.steps++;
    t.input += total;
    t.hit += part.tokens.cache.read;
    t.out += out;
    t.reason += part.tokens.reasoning;
    t.cost += part.cost;
    t.lastIn = total;
    const ms = t.stepStart ? now() - t.stepStart : undefined;
    const ttft = t.stepStart && t.firstAt ? t.firstAt - t.stepStart : undefined;
    const model = part.provider?.model ?? t.model ?? '?';
    t.stepStart = 0;
    log.log(
      part.reason === 'length' || part.reason === 'error' ? 'WARN' : 'INFO',
      'llm.step',
      `step ${n} ▸ model ${model} · in ${tok(total)} (hit ${pct(part.tokens.cache.read, total)}) · out ${tok(out)} (reason ${tok(part.tokens.reasoning)}) · ${usd(part.cost)}${ms === undefined ? '' : ` · ${dur(ms)}`}${ttft === undefined ? '' : ` · ttft ${dur(ttft)}`} · ${part.reason}`,
      fieldsOf(t, {
        step: n,
        message: part.messageID,
        model,
        tokensIn: total,
        cacheHit: part.tokens.cache.read,
        cacheMiss: part.tokens.input,
        cacheWrite: part.tokens.cache.write,
        tokensOut: part.tokens.output,
        tokensReasoning: part.tokens.reasoning,
        cost: part.cost,
        ...(ms === undefined ? {} : { ms }),
        ...(ttft === undefined ? {} : { ttftMs: ttft }),
        finish: part.reason,
      }),
    );
  };

  const onTool = (t: Track, part: ToolPart): void => {
    const st = part.state;
    if (st.status === 'running') {
      if (log.enabled('DEBUG') && !t.seen.has(`s${part.id}`)) {
        t.seen.add(`s${part.id}`);
        log.debug('tool.start', `tool ${part.tool} ${toolArgs(part.tool, st.input)} …`, fieldsOf(t, { step: t.cur, tool: part.tool, callID: part.callID }));
      }
      return;
    }
    if ((st.status !== 'completed' && st.status !== 'error') || t.seen.has(part.id)) return;
    t.seen.add(part.id); // bash streams metadata updates and pruning republishes completed parts: one line per call
    const ms = st.time.end - st.time.start;
    const exit = part.tool === 'bash' && st.metadata && 'exit' in st.metadata ? (st.metadata['exit'] as number | null) : undefined;
    const ok = st.status === 'completed' && (exit === undefined || exit === 0);
    const output = st.status === 'completed' ? st.output : st.error;
    const size = st.status === 'completed' && part.tool !== 'write' && part.tool !== 'edit' ? ` → ${tok(output.length)} chars` : '';
    const tail = ok ? '' : ` (${oneLine(output.slice(-300), 160)})`;
    t.tools++;
    if (!ok) t.failed++;
    log.log(
      ok ? 'INFO' : 'WARN',
      'tool.call',
      `tool ${part.tool} ${toolArgs(part.tool, st.input, exit)} ${dur(ms)} ${ok ? '✓' : '✗'}${size}${tail}`,
      fieldsOf(t, {
        step: t.cur,
        tool: part.tool,
        callID: part.callID,
        message: part.messageID,
        args: toolArgs(part.tool, st.input),
        ms,
        ok,
        ...(exit === undefined ? {} : { exit }),
        outputChars: output.length,
        ...(ok ? {} : { error: oneLine(output.slice(-300), 300) }),
      }),
    );
  };

  const onStatus = (sessionID: string, status: BusEvent<'session.status'>['properties']['status']): void => {
    const t = ensure(sessionID);
    if (status.type === 'retry') {
      log.warn('llm.retry', `retry attempt ${status.attempt} in ${dur(Math.max(0, status.next - now()))}: ${oneLine(status.message, 160)}`, fieldsOf(t, { step: t.cur, attempt: status.attempt }));
      return;
    }
    if (status.type === 'busy' && !t.busy) {
      t.busy = true;
      t.turn++;
      t.turnStart = now();
      Object.assign(t, { step: 0, cur: 0, steps: 0, input: 0, hit: 0, out: 0, reason: 0, cost: 0, tools: 0, failed: 0, children: 0 });
      delete t.lastErr;
      let chars = 0;
      for (const n of t.userParts.values()) chars += n;
      t.userParts.clear();
      const head = `${t.agent ?? '?'} · model ${t.model ?? '?'}${t.variant ? ` · effort ${t.variant}` : ''}`;
      const p = t.parent ? tracks.get(t.parent) : undefined;
      if (p) p.children++;
      log.info(
        t.parent ? 'subagent.spawn' : 'turn.start',
        t.parent ? `subagent ▸ spawn ${head}` : `turn ${t.turn} ▸ start ${head} · prompt ${tok(chars)} chars`,
        fieldsOf(t, { turn: t.turn, model: t.model, ...(t.variant ? { effort: t.variant } : {}), promptChars: chars }),
      );
      return;
    }
    if (status.type === 'idle' && t.busy) {
      t.busy = false;
      const outcome = t.lastErr ? (t.lastErr.startsWith('MessageAbortedError') ? 'aborted' : `error:${t.lastErr}`) : 'ok';
      log.log(
        outcome === 'ok' ? 'INFO' : 'WARN',
        t.parent ? 'subagent.finish' : 'turn.end',
        `${t.parent ? 'subagent ▸ finish' : `turn ${t.turn} ▸ end`} ${outcome} · ${t.agent ?? '?'} · ${turnBody(t)}`,
        fieldsOf(t, {
          turn: t.turn,
          outcome,
          steps: t.steps,
          tools: t.tools,
          toolsFailed: t.failed,
          tokensIn: t.input,
          cacheHit: t.hit,
          cacheHitRatio: t.input ? t.hit / t.input : 0,
          tokensOut: t.out,
          tokensReasoning: t.reason,
          cost: t.cost,
          ms: now() - t.turnStart,
          subagents: t.children,
        }),
      );
      t.seen.clear();
      t.userParts.clear();
    }
  };

  const onAstra = (type: string, props: Record<string, unknown>): void => {
    const sessionID = typeof props['sessionID'] === 'string' ? props['sessionID'] : undefined;
    const base = sessionID ? fieldsOf(ensure(sessionID)) : {};
    const rest: Fields = { ...props };
    delete rest['sessionID'];
    const kv = Object.entries(rest)
      .filter(([, v]) => v !== undefined && typeof v !== 'object')
      .map(([k, v]) => `${k}=${oneLine(String(v), 60)}`)
      .join(' ');
    const fields = { ...base, ...rest };
    switch (type) {
      case 'astra.verify':
        return log.log(props['giveUp'] ? 'WARN' : 'INFO', 'guard.verify', `verify round ${String(props['round'])} ${props['passed'] ? 'PASS' : 'FAIL'}${props['check'] ? ` check=${String(props['check'])}` : ''}${props['giveUp'] ? ' · gave up' : ''}`, fields);
      case 'astra.acceptance':
        return log.log(props['giveUp'] ? 'WARN' : 'INFO', 'guard.acceptance', `acceptance round ${String(props['round'])} ${props['passed'] ? 'PASS' : 'FAIL'} · ${String(props['unmet'])} unmet${props['giveUp'] ? ' · gave up' : ''}`, fields);
      case 'astra.guard.stuck':
        return log.warn('guard.stuck', `stuck ${kv}`, fields);
      case 'astra.guard.rewrite':
        return log.warn('guard.rewrite', `rewrite refused ${kv}`, fields);
      case 'astra.routing.escalated':
        return log.warn('routing.escalated', `routing escalated ${kv}`, fields);
      case 'astra.subagent.finished':
        return log.info('subagent.report', `subagent report ${kv}`, fields);
      case 'astra_fork_skipped':
        return log.info('compaction.fork_skipped', `compaction ▸ fork skipped, cold summary (${String(props['reason'])})`, fields);
      case 'astra_fork_fallback':
        return log.warn('compaction.fork_fallback', `compaction ▸ fork failed, falling back to a cold summary ${kv}`, fields);
      case 'astra.step.telemetry':
        return;
      default:
        log.debug('event', `${type} ${kv}`, fields);
    }
  };

  const unsubscribe = bus.subscribe((event) => {
    const type: string = event.type;
    if (type === 'message.part.delta') {
      const t = tracks.get((event.properties as { sessionID: string }).sessionID);
      if (t && t.stepStart && t.firstAt === 0) t.firstAt = now();
      return;
    }
    if (type === 'server.heartbeat' || type === 'server.connected') return;
    try {
      switch (type) {
        case 'message.part.updated': {
          const p = event.properties as BusEvent<'message.part.updated'>['properties'];
          return onPart(p.sessionID, p.part);
        }
        case 'message.updated': {
          const { sessionID, info } = event.properties as BusEvent<'message.updated'>['properties'];
          const t = ensure(sessionID);
          if (info.role === 'user') {
            if (t.userMsgs.size > 20) t.userMsgs.clear();
            t.userMsgs.add(info.id);
            t.agent = info.agent;
            t.model = `${info.model.providerID}/${info.model.modelID}`;
            if (info.model.variant) t.variant = info.model.variant;
            else delete t.variant;
          } else {
            if (info.summary || info.mode === 'compaction') t.compMsgs.add(info.id);
            else {
              t.agent = info.agent;
              t.model = `${info.providerID}/${info.modelID}`;
            }
            if (info.error) t.lastErr = errLabel(info.error);
          }
          return;
        }
        case 'session.status': {
          const p = event.properties as BusEvent<'session.status'>['properties'];
          return onStatus(p.sessionID, p.status);
        }
        case 'session.created': {
          const { sessionID, info } = event.properties as BusEvent<'session.created'>['properties'];
          const t = ensure(sessionID);
          if (info.parentID) t.parent = info.parentID;
          if (info.agent) t.agent = info.agent;
          log.debug('session.created', `session created${info.parentID ? ' (subagent)' : ''}`, fieldsOf(t));
          return;
        }
        case 'session.deleted':
          tracks.delete((event.properties as { sessionID: string }).sessionID);
          return;
        case 'session.compacted': {
          const t = ensure((event.properties as { sessionID: string }).sessionID);
          return log.info('compaction.done', 'compaction ▸ done', fieldsOf(t));
        }
        case 'session.error': {
          const { sessionID, error } = event.properties as BusEvent<'session.error'>['properties'];
          const t = sessionID ? ensure(sessionID) : undefined;
          if (t && error) t.lastErr = errLabel(error);
          return log.error('session.error', `error ${error ? `${errLabel(error)}: ${errText(error)}` : 'unknown'}`, {
            ...(t ? fieldsOf(t) : {}),
            ...(error ? { errorName: error.name, message: errText(error) } : {}),
          });
        }
        case 'permission.asked': {
          const p = event.properties as BusEvent<'permission.asked'>['properties'];
          return log.info('permission.asked', `permission ask ${p.permission} [${oneLine(p.patterns.join(', '), 100)}]${p.tool ? ` tool-call ${p.tool.callID.slice(-6)}` : ''}`, {
            ...fieldsOf(ensure(p.sessionID)),
            permission: p.permission,
            patterns: p.patterns,
            requestID: p.id,
          });
        }
        case 'permission.replied': {
          const p = event.properties as BusEvent<'permission.replied'>['properties'];
          return log.info('permission.replied', `permission reply ${p.reply}`, { ...fieldsOf(ensure(p.sessionID)), reply: p.reply, requestID: p.requestID });
        }
        case 'question.asked':
        case 'question.replied':
        case 'question.rejected': {
          const p = event.properties as { sessionID: string; id?: string; requestID?: string };
          return log.info(type.replace('question.', 'question_'), `question ${type.slice(9)}`, { ...fieldsOf(ensure(p.sessionID)), requestID: p.id ?? p.requestID });
        }
        case 'server.instance.disposed':
          return log.info('instance.disposed', `instance disposed ${(event.properties as { directory: string }).directory}`, {});
        default:
          if (type.startsWith('astra')) onAstra(type, event.properties as Record<string, unknown>);
      }
    } catch (error) {
      log.debug('log.observer_error', 'activity log failed on an event', { type, ...log.errorFields(error) });
    }
  });

  // ---- HTTP ----
  // onRequest only READS headers (never replies, never mutates): the correlation headers can not change request handling.
  app.addHook('onRequest', (request, _reply, done) => {
    try {
      const c = parseCorrelation(request.headers);
      const sid = sessionOf(request.url);
      if (sid && (c.generationId || c.projectId || c.turnId)) bind(sid, c);
    } catch {
      // never let logging break a request
    }
    done();
  });
  app.addHook('onResponse', (request, reply, done) => {
    try {
      const path = request.url.split('?')[0] ?? request.url;
      const status = reply.statusCode;
      if (path === '/global/health') return done();
      const sid = sessionOf(request.url);
      const t = sid ? tracks.get(sid) : undefined;
      const c = parseCorrelation(request.headers);
      const ms = Math.round(reply.elapsedTime);
      const turn = request.method === 'POST' && /\/message$/.test(path);
      const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : path === '/event' ? 'DEBUG' : 'INFO';
      log.log(level, 'http', `http ${request.method} ${path} → ${status} ${dur(ms)}${turn ? ' (whole turn)' : ''}`, {
        ...(t ? fieldsOf(t) : sid ? { sessionID: sid } : {}),
        ...(t ? {} : c),
        method: request.method,
        path,
        status,
        ms,
        ...(c.requestId ? { requestId: c.requestId } : {}),
      });
    } catch {
      // never let logging break a request
    }
    done();
  });

  return {
    fields: (sessionID) => (sessionID && tracks.has(sessionID) ? fieldsOf(ensure(sessionID)) : sessionID ? { sessionID } : {}),
    bind,
    stop: unsubscribe,
  };
}
