// Trace record and replay (09 section 3.13, minimal version). A trace is the PROVIDER side of a run: one JSONL line per
// provider exchange (status, headers, response body), keyed by session ordinal and request class. Feeding it back through
// `replayFetch` re-runs the harness against new Astra code with no network and no cost; the bus events of the re-run, once
// normalised, must equal the recorded run's. (B0-S telemetry JSONL has no response bodies, so it cannot drive a replay: it
// is a metrics record, this is the replay record.)
//
// Keys: sessions are numbered by first appearance (their ids are random per run); a request is `chat` when it carries tools,
// else `aux` (the forked title call), because the title call interleaves with the main steps nondeterministically.
// ponytail: request bodies are not stored or compared, so replay proves events, not that the new code sends the same request
// (the parity rig's goldens cover that); recording is a fetch wrapper the host passes in, there is no flag that records live.

export interface Exchange {
  session: number;
  cls: 'chat' | 'aux';
  status: number;
  headers: Record<string, string>;
  body: string;
}

const classOf = (init: RequestInit | undefined): 'chat' | 'aux' => {
  try {
    return (JSON.parse(String(init?.body)) as { tools?: unknown }).tools === undefined ? 'aux' : 'chat';
  } catch {
    return 'aux';
  }
};
const sessionOf = (init: RequestInit | undefined): string => new Headers(init?.headers as HeadersInit).get('x-session-id') ?? '';

/** Wraps `inner`; each exchange is handed to `sink` as one JSONL line once its body has been read (the caller is not delayed). */
export function recordingFetch(inner: typeof fetch, sink: (line: string) => void): typeof fetch {
  const sessions = new Map<string, number>();
  const recording = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const id = sessionOf(init);
    const session = sessions.get(id) ?? sessions.size;
    sessions.set(id, session);
    const cls = classOf(init);
    const res = await inner(input, init);
    const copy = res.clone();
    void copy.text().then((body) => {
      const headers: Record<string, string> = {};
      res.headers.forEach((value, key) => (headers[key] = value));
      sink(`${JSON.stringify({ session, cls, status: res.status, headers, body } satisfies Exchange)}\n`);
    });
    return res;
  }) as typeof fetch;
  return recording;
}

export const parseTrace = (jsonl: string): Exchange[] =>
  jsonl
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Exchange);

/** Answers each request with the next recorded exchange of its (session ordinal, class) queue; running out throws. */
export function replayFetch(exchanges: readonly Exchange[]): typeof fetch {
  const queues = new Map<string, Exchange[]>();
  for (const e of exchanges) queues.set(`${e.session}|${e.cls}`, [...(queues.get(`${e.session}|${e.cls}`) ?? []), e]);
  const sessions = new Map<string, number>();
  return ((_input: unknown, init?: RequestInit): Promise<Response> => {
    const id = sessionOf(init);
    const session = sessions.get(id) ?? sessions.size;
    sessions.set(id, session);
    const key = `${session}|${classOf(init)}`;
    const next = queues.get(key)?.shift();
    if (!next) return Promise.reject(new Error(`trace exhausted for ${key}`));
    return Promise.resolve(new Response(next.body, { status: next.status, headers: next.headers }));
  }) as typeof fetch;
}

const TIME_KEYS = new Set(['time', 'created', 'updated', 'start', 'end', 'completed', 'compacting', 'archived']);
const ID_RE = /\b(evt|ses|msg|prt|per|que|tool)_[A-Za-z0-9]+/g;

/**
 * Bus events to a comparable form: ids become `<prefix:ordinal>` by first appearance, timestamps `<ms>`, ISO times
 * `<iso>`, durations `<n>`, random slugs `<slug>`, and each of `roots` (temp directories) `$DIR`.
 */
export function normalizeEvents(events: readonly unknown[], roots: readonly string[] = []): string[] {
  const seen = new Map<string, string>();
  const counts = new Map<string, number>();
  const id = (match: string, prefix: string): string => {
    let out = seen.get(match);
    if (!out) {
      const n = (counts.get(prefix) ?? 0) + 1;
      counts.set(prefix, n);
      seen.set(match, (out = `<${prefix}:${n}>`));
    }
    return out;
  };
  const walk = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value)) return value.map((v) => walk(v));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    if (typeof value === 'number' && key && (TIME_KEYS.has(key) || /ms$/i.test(key))) return '<ms>';
    if (typeof value === 'string') {
      if (key === 'slug') return '<slug>';
      return value.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<iso>').replace(ID_RE, (m, p: string) => id(m, p));
    }
    return value;
  };
  return events.map((event) => {
    let text = JSON.stringify(walk(event));
    for (const root of roots) {
      // the same path shows up plain, JSON-escaped (inside tool arguments), with forward slashes, and root-relative (`session.path`)
      const slashed = root.replaceAll('\\', '/');
      for (const form of [root, JSON.stringify(root).slice(1, -1), slashed, slashed.replace(/^([A-Za-z]:)?\//, '')]) text = text.split(form).join('$DIR');
    }
    return text;
  });
}
