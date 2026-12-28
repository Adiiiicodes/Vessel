// Span model of the B2-O observability layer (09-phase2-design.md section 7.2). Plain data, no OpenTelemetry package:
// attribute names follow the OpenTelemetry GenAI semantic conventions (registry of semconv v1.41.0, GenAI attributes are
// Development stage) plus `astra.*` product facts. Times are epoch milliseconds, the OTLP exporter converts to nanoseconds.
export type AttrValue = string | number | boolean | string[];

export interface ObsSpan {
  /** 32 hex */
  traceId: string;
  /** 16 hex */
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** `client` for `chat`, `internal` for `invoke_agent` and `execute_tool` */
  kind: 'internal' | 'client';
  startMs: number;
  endMs: number;
  attributes: Record<string, AttrValue>;
  /** `unset` on success (as instrumentation libraries do); `error` carries `error.type` */
  status: 'unset' | 'error';
  statusMessage?: string;
}

/** `export` must be cheap and must never throw or block the turn; `flush` resolves when everything handed over was sent (or dropped). */
export interface SpanExporter {
  export(spans: readonly ObsSpan[]): void;
  flush?(): Promise<void>;
}
