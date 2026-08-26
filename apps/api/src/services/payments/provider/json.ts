// Typed accessors for untyped provider JSON.
//
// Provider payloads are `unknown` and the repo runs with `noUncheckedIndexedAccess`
// and `no-explicit-any`. These helpers make traversal explicit and total, so a
// webhook whose shape drifted produces `undefined` and a sensible fallback rather
// than a TypeError inside a webhook handler — which the provider would then retry
// for a day.

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

/**
 * Follow a dotted path through nested objects.
 *
 * `dig(payload, 'data.object.id')` — returns `undefined` at the first step that
 * is missing or not an object, never throws.
 */
export function dig(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split('.')) {
    const record = asRecord(current);
    if (record === undefined) return undefined;
    current = record[segment];
  }
  return current;
}

/** `dig` narrowed to a string. */
export function digString(root: unknown, path: string): string | undefined {
  return asString(dig(root, path));
}

/** `dig` narrowed to a number. */
export function digNumber(root: unknown, path: string): number | undefined {
  return asNumber(dig(root, path));
}

/**
 * First defined string among several paths.
 *
 * Exists because provider payload shapes move between API versions — Stripe
 * relocated the subscription reference on an invoice, for example — and reading
 * both shapes is cheaper than pinning a webhook version forever.
 */
export function digFirstString(root: unknown, ...paths: readonly string[]): string | undefined {
  for (const path of paths) {
    const value = digString(root, path);
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/** Seconds since epoch -> Date. Providers send epoch seconds; JS wants millis. */
export function epochSecondsToDate(value: unknown): Date | undefined {
  const seconds = asNumber(value);
  if (seconds === undefined) return undefined;
  return new Date(seconds * 1000);
}

/**
 * Coerce a provider metadata bag to `Record<string, string>`.
 * Both providers only store string values, but the payload type doesn't say so.
 */
export function asStringMap(value: unknown): Record<string, string> {
  const record = asRecord(value);
  if (record === undefined) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    const str = asString(raw);
    if (str !== undefined) out[key] = str;
  }
  return out;
}
