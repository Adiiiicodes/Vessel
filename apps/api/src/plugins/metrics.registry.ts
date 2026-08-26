// Shared metrics registry + factory helpers.
//
// Anything created with the factory functions below auto-registers into the
// global registry, which the `/metrics` endpoint iterates over. This lets
// domain code declare metrics at module scope (e.g.
// `export const fooTotal = makeCounter(...)`) without having to plumb a
// registry object through every caller — the same pattern `prom-client`'s
// default registry offers, just hand-rolled (we avoid adding the dep on
// principle, see `metrics.ts` header).

export interface MetricEntry {
  serialize(): string;
}

export interface Counter extends MetricEntry {
  inc(labels?: Record<string, string>, value?: number): void;
  /**
   * Shortcut for label-only increment matching `prom-client`'s API:
   *   counter.labels('a', 'b').inc()
   * Returns an object exposing only `inc()` for convenience.
   */
  labels(...values: string[]): { inc(value?: number): void };
}

export interface Histogram extends MetricEntry {
  observe(labels: Record<string, string>, value: number): void;
  /**
   * Starts a timer (in seconds) and returns a function that, when called,
   * observes the elapsed duration. Mirrors `prom-client`'s
   * `Histogram#startTimer()` for ergonomic try/finally usage.
   */
  startTimer(labels?: Record<string, string>): () => void;
}

export interface Gauge extends MetricEntry {
  set(value: number, labels?: Record<string, string>): void;
  inc(value?: number, labels?: Record<string, string>): void;
  dec(value?: number, labels?: Record<string, string>): void;
}

class Registry {
  private readonly metrics: MetricEntry[] = [];

  register(entry: MetricEntry): void {
    this.metrics.push(entry);
  }

  entries(): readonly MetricEntry[] {
    return this.metrics;
  }

  /**
   * Test-only: drop everything from the registry.
   * Useful so the metrics plugin tests can run in isolation; not exposed
   * via the public exposition format.
   */
  resetForTests(): void {
    this.metrics.length = 0;
  }
}

export const registry = new Registry();

function labelKey(labelNames: string[], labels: Record<string, string>): string {
  return labelNames.map((l) => `${l}="${labels[l] ?? ''}"`).join(',');
}

export function makeCounter(
  name: string,
  help: string,
  labelNames: string[] = [],
): Counter {
  const counts = new Map<string, number>();

  const counter: Counter = {
    inc(labels = {}, value = 1) {
      const key = labelKey(labelNames, labels);
      counts.set(key, (counts.get(key) ?? 0) + value);
    },
    labels(...values: string[]) {
      const labelObj: Record<string, string> = {};
      labelNames.forEach((n, i) => {
        labelObj[n] = values[i] ?? '';
      });
      return {
        inc(value = 1) {
          counter.inc(labelObj, value);
        },
      };
    },
    serialize() {
      const lines: string[] = [`# HELP ${name} ${help}`, `# TYPE ${name} counter`];
      for (const [labelStr, val] of counts) {
        const suffix = labelStr ? `{${labelStr}}` : '';
        lines.push(`${name}${suffix} ${val}`);
      }
      return lines.join('\n');
    },
  };
  registry.register(counter);
  return counter;
}

export function makeHistogram(
  name: string,
  help: string,
  labelNames: string[] = [],
  buckets: number[] = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000],
): Histogram {
  type BucketMap = Map<number, number>;
  const data = new Map<string, { buckets: BucketMap; sum: number; count: number }>();

  const histogram: Histogram = {
    observe(labels, value) {
      const key = labelKey(labelNames, labels);
      let entry = data.get(key);
      if (!entry) {
        const map: BucketMap = new Map<number, number>();
        for (const b of buckets) map.set(b, 0);
        entry = { buckets: map, sum: 0, count: 0 };
        data.set(key, entry);
      }
      entry.sum += value;
      entry.count += 1;
      for (const b of buckets) {
        if (value <= b) entry.buckets.set(b, (entry.buckets.get(b) ?? 0) + 1);
      }
    },
    startTimer(labels = {}) {
      const start = process.hrtime.bigint();
      return () => {
        const elapsedNs = process.hrtime.bigint() - start;
        const elapsedSeconds = Number(elapsedNs) / 1e9;
        this.observe(labels, elapsedSeconds);
      };
    },
    serialize() {
      const lines: string[] = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
      for (const [labelStr, entry] of data) {
        const prefix = labelStr ? `{${labelStr},` : '{';
        for (const b of buckets) {
          lines.push(`${name}_bucket${prefix}le="${b}"} ${entry.buckets.get(b) ?? 0}`);
        }
        lines.push(`${name}_bucket${prefix}le="+Inf"} ${entry.count}`);
        const tagSuffix = labelStr ? `{${labelStr}}` : '';
        lines.push(`${name}_sum${tagSuffix} ${entry.sum}`);
        lines.push(`${name}_count${tagSuffix} ${entry.count}`);
      }
      return lines.join('\n');
    },
  };
  registry.register(histogram);
  return histogram;
}

export function makeGauge(
  name: string,
  help: string,
  labelNames: string[] = [],
): Gauge {
  const values = new Map<string, number>();

  const gauge: Gauge = {
    set(value, labels = {}) {
      const key = labelKey(labelNames, labels);
      values.set(key, value);
    },
    inc(value = 1, labels = {}) {
      const key = labelKey(labelNames, labels);
      values.set(key, (values.get(key) ?? 0) + value);
    },
    dec(value = 1, labels = {}) {
      const key = labelKey(labelNames, labels);
      values.set(key, (values.get(key) ?? 0) - value);
    },
    serialize() {
      const lines: string[] = [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`];
      for (const [labelStr, val] of values) {
        const suffix = labelStr ? `{${labelStr}}` : '';
        lines.push(`${name}${suffix} ${val}`);
      }
      return lines.join('\n');
    },
  };
  registry.register(gauge);
  return gauge;
}
