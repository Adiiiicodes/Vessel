// Wires the tracker to the hook registry and the flags. Flags off: nothing is registered, so no hook point is "has".
import type { Features } from '../phase2/features.js';
import type { HookRegistry } from '../phase2/hooks.js';
import { JsonlSpanExporter, OtlpHttpExporter, parseOtlpHeaders, tracesUrl } from './exporters.js';
import { ObsTracker, type TrackerOptions } from './tracker.js';
import type { SpanExporter } from './types.js';

type Log = (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;

export const obsEnabled = (features: Features): boolean => features.obs.otel || features.obs.otlpEndpoint !== '' || features.obs.jsonl !== '';

/** Exporters named by the flags. The OTLP endpoint is `obs.otlpEndpoint`, else (with `obs.otel`) the standard OTEL env vars. */
export function resolveExporters(features: Features, env: NodeJS.ProcessEnv): SpanExporter[] {
  const out: SpanExporter[] = [];
  const { otel, otlpEndpoint, jsonl } = features.obs;
  const url = otlpEndpoint
    ? tracesUrl(otlpEndpoint)
    : otel && env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']
      ? env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']
      : otel && env['OTEL_EXPORTER_OTLP_ENDPOINT']
        ? tracesUrl(env['OTEL_EXPORTER_OTLP_ENDPOINT'])
        : '';
  if (url) out.push(new OtlpHttpExporter({ url, headers: parseOtlpHeaders(env['OTEL_EXPORTER_OTLP_HEADERS']), service: env['OTEL_SERVICE_NAME'] || 'astra' }));
  if (jsonl) out.push(new JsonlSpanExporter(jsonl));
  return out;
}

const fanOut = (exporters: SpanExporter[]): SpanExporter => ({
  export: (spans) => {
    for (const e of exporters) {
      try {
        e.export(spans);
      } catch {
        // an exporter must never break a turn
      }
    }
  },
  flush: async () => void (await Promise.all(exporters.map((e) => e.flush?.().catch(() => undefined)))),
});

/** Registers the obs hooks (name `obs`) over the given exporters; returns the tracker (`sweep`, `shutdown`). */
export function installObs(registry: HookRegistry, exporters: SpanExporter[], options: Omit<TrackerOptions, 'exporter'> = {}): ObsTracker {
  const tracker = new ObsTracker({ ...options, exporter: fanOut(exporters) });
  registry.register('obs', tracker.hooks());
  return tracker;
}

export function installFromFlags(registry: HookRegistry, features: Features, log: Log, env: NodeJS.ProcessEnv = process.env): void {
  if (!obsEnabled(features)) return;
  const exporters = resolveExporters(features, env);
  if (exporters.length === 0) {
    log('warn', 'obs enabled but no sink configured (set obs.otlpEndpoint, OTEL_EXPORTER_OTLP_ENDPOINT or obs.jsonl)');
    return;
  }
  installObs(registry, exporters);
}
