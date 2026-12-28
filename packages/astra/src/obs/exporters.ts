// Span exporters: in-memory (tests), JSONL file, OTLP/HTTP JSON over `fetch` (no OpenTelemetry package, ADR: no new deps).
// None of them throws into the turn; the OTLP one batches in the background and counts what it had to drop.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AttrValue, ObsSpan, SpanExporter } from './types.js';

export class MemoryExporter implements SpanExporter {
  readonly spans: ObsSpan[] = [];
  export(spans: readonly ObsSpan[]): void {
    this.spans.push(...spans.map((span) => structuredClone(span)));
  }
}

/** One span per line. `target` is a `.jsonl` file, else a directory that gets `spans.jsonl`. Write failures are counted, not thrown. */
export class JsonlSpanExporter implements SpanExporter {
  failed = 0;
  readonly file: string;
  constructor(target: string) {
    this.file = target.endsWith('.jsonl') ? target : join(target, 'spans.jsonl');
  }
  export(spans: readonly ObsSpan[]): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, spans.map((span) => `${JSON.stringify(span)}\n`).join(''));
    } catch {
      this.failed += spans.length;
    }
  }
}

const anyValue = (value: AttrValue): Record<string, unknown> => {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { arrayValue: { values: value.map((v) => ({ stringValue: v })) } };
};
const nano = (ms: number): string => (BigInt(Math.round(ms)) * 1_000_000n).toString();

/** The OTLP/HTTP JSON body (`ExportTraceServiceRequest`): hex ids, nano timestamps and int64 as strings, enums as integers. */
export function otlpPayload(spans: readonly ObsSpan[], service = 'astra'): unknown {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
        scopeSpans: [
          {
            scope: { name: 'astra.obs' },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: s.kind === 'client' ? 3 : 1,
              startTimeUnixNano: nano(s.startMs),
              endTimeUnixNano: nano(s.endMs),
              attributes: Object.entries(s.attributes).map(([key, value]) => ({ key, value: anyValue(value) })),
              status: s.status === 'error' ? { code: 2, ...(s.statusMessage ? { message: s.statusMessage } : {}) } : { code: 0 },
            })),
          },
        ],
      },
    ],
  };
}

export interface OtlpOptions {
  /** full traces URL, used as is */
  url: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  service?: string;
  batchSize?: number;
  flushMs?: number;
  maxQueue?: number;
  timeoutMs?: number;
}

export class OtlpHttpExporter implements SpanExporter {
  sent = 0;
  /** spans lost: queue overflow, network error, non-2xx */
  dropped = 0;
  private queue: ObsSpan[] = [];
  private timer: NodeJS.Timeout | undefined;
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly options: OtlpOptions) {}

  export(spans: readonly ObsSpan[]): void {
    const max = this.options.maxQueue ?? 2048;
    this.queue.push(...spans);
    if (this.queue.length > max) {
      this.dropped += this.queue.length - max;
      this.queue = this.queue.slice(-max);
    }
    if (this.queue.length >= (this.options.batchSize ?? 64)) void this.flush();
    else this.timer ??= setTimeout(() => void this.flush(), this.options.flushMs ?? 2000).unref();
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const batch = this.queue;
    this.queue = [];
    if (batch.length > 0) this.tail = this.tail.then(() => this.send(batch));
    return this.tail;
  }

  private async send(batch: ObsSpan[]): Promise<void> {
    try {
      const res = await (this.options.fetch ?? fetch)(this.options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.options.headers },
        body: JSON.stringify(otlpPayload(batch, this.options.service)),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.sent += batch.length;
    } catch {
      this.dropped += batch.length; // ponytail: no retry; a collector outage loses spans, never stalls a generation
    }
  }
}

/** `OTEL_EXPORTER_OTLP_HEADERS` format: `k1=v1,k2=v2`. */
export function parseOtlpHeaders(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of text?.split(',') ?? []) {
    const at = pair.indexOf('=');
    if (at > 0) out[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return out;
}

/** `base` is the collector base URL (`/v1/traces` is appended); `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` would be passed whole. */
export const tracesUrl = (base: string): string => (/\/v1\/traces\/?$/.test(base) ? base : `${base.replace(/\/+$/, '')}/v1/traces`);
