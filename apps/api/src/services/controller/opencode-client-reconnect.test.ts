// A dropped /event stream resumes where it stopped; when it cannot, the turn is
// re-read from the record rather than assumed intact.

import { describe, it, expect, vi, afterEach } from 'vitest';

import { OpencodeClient } from './opencode-client.js';
import type { AstraEvent } from './types.js';

const enc = new TextEncoder();
const frame = (id: string | null, ev: unknown): string => `${id ? `id: ${id}\n` : ''}data: ${JSON.stringify(ev)}\n\n`;
const stream = (chunks: string[]): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(enc.encode(x));
        c.close();
      },
    }),
    { status: 200 },
  );
const json = (v: unknown): Response => new Response(JSON.stringify(v), { status: 200 });
const text = (sid: string, t: string): unknown => ({ type: 'message.part.updated', properties: { sessionID: sid, part: { type: 'text', text: t } } });
const connected = (properties: Record<string, unknown> = {}): string => frame(null, { type: 'server.connected', properties });

const client = (): OpencodeClient => new OpencodeClient({ baseUrl: 'http://agent:4096', directory: '/app' });
const FAST = { reconnect: true, backoffMs: [0, 0, 0] } as const;
const texts = (got: AstraEvent[]): unknown[] =>
  got.filter((e) => e.type === 'message.part.updated').map((e) => (e.properties['part'] as { text?: string }).text);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpencodeClient.subscribeEvents reconnect', () => {
  it('reconnects with the last id seen and delivers each frame once', async () => {
    const ctl = new AbortController();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(stream([connected(), frame('evt_1', text('s', 'a')), frame('evt_2', text('s', 'b'))]))
      .mockResolvedValueOnce(stream([connected({ resumed: true, from: 'evt_2' }), frame('evt_3', text('s', 'c'))]))
      .mockImplementation(() => {
        ctl.abort();
        return Promise.resolve(stream([]));
      });
    vi.stubGlobal('fetch', fetcher);
    const got: AstraEvent[] = [];
    const warned: string[] = [];
    await client().subscribeEvents((e) => got.push(e), ctl.signal, 's', { warn: (_o, m) => warned.push(m) }, FAST);

    expect(texts(got)).toEqual(['a', 'b', 'c']);
    const calls = fetcher.mock.calls as Array<[string, RequestInit]>;
    expect((calls[0]![1].headers as Record<string, string>)['last-event-id']).toBeUndefined();
    expect((calls[1]![1].headers as Record<string, string>)['last-event-id']).toBe('evt_2');
    // a resumed stream is whole: nothing is re-read
    expect(calls.every(([url]) => url.includes('/event'))).toBe(true);
    expect(warned).toContain('astra_sse_reconnecting');
  });

  it('a frame cut off mid-way is asked for again, not skipped or glued to the next connection', async () => {
    const ctl = new AbortController();
    const whole = frame('evt_2', text('s', 'b'));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(stream([frame('evt_1', text('s', 'a')), whole.slice(0, 30)]))
      .mockResolvedValueOnce(stream([connected({ resumed: true }), whole]))
      .mockImplementation(() => {
        ctl.abort();
        return Promise.resolve(stream([]));
      });
    vi.stubGlobal('fetch', fetcher);
    const got: AstraEvent[] = [];
    await client().subscribeEvents((e) => got.push(e), ctl.signal, 's', undefined, FAST);
    expect(texts(got)).toEqual(['a', 'b']);
    expect(((fetcher.mock.calls[1] as [string, RequestInit])[1].headers as Record<string, string>)['last-event-id']).toBe('evt_1');
  });

  it('gives up after the bounded consecutive attempts, and throws', async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.reject(new Error('refused')));
    vi.stubGlobal('fetch', fetcher);
    await expect(client().subscribeEvents(() => {}, new AbortController().signal, 's', undefined, FAST)).rejects.toThrow('refused');
    expect(fetcher).toHaveBeenCalledTimes(4); // first try + 3 retries
  });

  it('a server that accepts and hangs up without a frame spends the budget too', async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(stream([connected()])));
    vi.stubGlobal('fetch', fetcher);
    await expect(client().subscribeEvents(() => {}, new AbortController().signal, 's', undefined, FAST)).rejects.toThrow('stream ended');
    // connections only: each unresumed reconnect also re-reads the record
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/event'))).toHaveLength(4);
  });

  it('without a reconnect policy EOF still resolves after one pass', async () => {
    const fetcher = vi.fn().mockResolvedValue(stream([frame('evt_1', text('s', 'a'))]));
    vi.stubGlobal('fetch', fetcher);
    await client().subscribeEvents(() => {}, new AbortController().signal, 's');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('a reconnect that could not be replayed', () => {
  const tokens = { input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } };
  // The session's whole history: an EARLIER turn, then the one being driven (anchored on msg_u2).
  const history = [
    { info: { id: 'msg_u1', role: 'user', time: { created: 100 } }, parts: [{ id: 'prt_old_text', type: 'text', text: 'earlier prompt' }] },
    { info: { id: 'msg_a1', role: 'assistant', time: { created: 110, completed: 190 } }, parts: [{ id: 'prt_old_step', type: 'step-finish', tokens }] },
    { info: { id: 'msg_u2', role: 'user', time: { created: 200 } }, parts: [{ id: 'prt_prompt', type: 'text', text: 'this prompt' }] },
    {
      info: { id: 'msg_a2', role: 'assistant', time: { created: 210, completed: 250 } },
      parts: [{ id: 'prt_mid', type: 'text', text: 'working' }, { id: 'prt_tool', type: 'tool', tool: 'write', state: { status: 'completed' } }, { id: 'prt_step1', type: 'step-finish', tokens }],
    },
    {
      info: { id: 'msg_a3', role: 'assistant', time: { created: 260, completed: 300 } },
      parts: [{ id: 'prt_answer', type: 'text', text: 'All done.' }, { id: 'prt_step2', type: 'step-finish', tokens }],
    },
  ];

  function serve(opts: { greeting: Record<string, unknown>; status?: Record<string, unknown>; messages?: unknown[]; permissions?: unknown[]; questions?: unknown[] | 'unreadable' }): { urls: string[]; ctl: AbortController } {
    const urls: string[] = [];
    const ctl = new AbortController();
    let n = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        urls.push(url);
        if (url.includes('/event')) {
          n++;
          if (n === 1) return Promise.resolve(stream([connected(), frame('evt_1', text('s', 'a'))]));
          if (n === 2) return Promise.resolve(stream([connected(opts.greeting)]));
          ctl.abort();
          return Promise.resolve(stream([]));
        }
        if (url.includes('/session/status')) return Promise.resolve(json(opts.status ?? {}));
        if (url.includes('/permission')) return Promise.resolve(json(opts.permissions ?? []));
        if (url.includes('/question')) {
          return opts.questions === 'unreadable' ? Promise.resolve(new Response('', { status: 404 })) : Promise.resolve(json(opts.questions ?? []));
        }
        if (url.includes('/session/s/children')) {
          return Promise.resolve(json([{ id: 'c_old', parentID: 's', time: { created: 120 } }, { id: 'c_new', parentID: 's', time: { created: 220 } }]));
        }
        if (url.includes('/session/c_new/children')) return Promise.resolve(json([]));
        if (url.includes('/session/s/message')) return Promise.resolve(json(opts.messages ?? history));
        if (url.includes('/session/c_new/message')) {
          return Promise.resolve(json([{ info: { id: 'msg_c', role: 'assistant' }, parts: [{ id: 'prt_child_step', type: 'step-finish', tokens }] }]));
        }
        return Promise.reject(new Error(`unexpected ${url}`));
      }),
    );
    return { urls, ctl };
  }
  const run = async (ctl: AbortController, anchor: string | null = 'msg_u2'): Promise<AstraEvent[]> => {
    const got: AstraEvent[] = [];
    await client().subscribeEvents((e) => got.push(e), ctl.signal, 's', undefined, { ...FAST, turnAnchor: () => anchor });
    return got;
  };
  const partIds = (got: AstraEvent[]): unknown[] =>
    got.filter((e) => e.type === 'message.part.updated').map((e) => (e.properties['part'] as { id?: string }).id).filter(Boolean);

  it('on a gap, re-reads THIS turn: its steps and tools, its final answer, its subagents, and the terminal', async () => {
    const { ctl, urls } = serve({ greeting: { resumed: false, gap: true } });
    const got = await run(ctl);

    // Nothing of the earlier turn (prt_old_*, c_old): replaying it would bill it
    // a second time. Of this turn: every step and tool, and the text of the
    // FINAL message only — an intermediate message's text would displace it.
    expect(partIds(got)).toEqual(['prt_tool', 'prt_step1', 'prt_answer', 'prt_step2', 'prt_child_step']);
    expect(got.filter((e) => e.type === 'message.updated').map((e) => (e.properties['info'] as { id: string }).id)).toEqual(['msg_u2', 'msg_a2', 'msg_a3', 'msg_c']);
    expect(urls.some((u) => u.includes('/session/c_old/'))).toBe(false);
    // the session finished while we were away: the idle the driver waits on is restored, last
    expect(got[got.length - 1]).toEqual({ id: undefined, type: 'session.idle', properties: { sessionID: 's' } });
  });

  it('a harness with replay off greets a reconnect like a first connection — treated as a gap, not as "nothing missed"', async () => {
    const { ctl } = serve({ greeting: {} });
    expect(partIds(await run(ctl))).toContain('prt_step2');
  });

  it('does not call a turn finished while the session is still busy', async () => {
    const { ctl } = serve({ greeting: { gap: true }, status: { s: { type: 'busy' } } });
    const got = await run(ctl);
    expect(partIds(got)).toContain('prt_step1');
    expect(got.some((e) => e.type === 'session.idle')).toBe(false);
  });

  it('nor when the session is idle with an unfinished answer — a process that restarted under the turn', async () => {
    const unfinished = [...history.slice(0, 4), { info: { id: 'msg_a3', role: 'assistant', time: { created: 260 } }, parts: [] }];
    const { ctl } = serve({ greeting: { gap: true }, messages: unfinished });
    expect((await run(ctl)).some((e) => e.type === 'session.idle')).toBe(false);
  });

  // The harness OOM-killed mid-`bash` and restarted: the store still says the
  // tool is running, the status map says nobody is.
  const midBash = [
    ...history.slice(0, 3),
    { info: { id: 'msg_a2', role: 'assistant', time: { created: 210 } }, parts: [{ id: 'prt_bash', type: 'tool', tool: 'bash', state: { status: 'running', input: { command: 'next build' } } }] },
  ];
  const bashStatus = (got: AstraEvent[]): unknown =>
    got.map((e) => e.properties['part'] as { id?: string; state?: { status?: string } } | undefined).find((p) => p?.id === 'prt_bash')?.state?.status;

  it('a tool stored as running in an idle session is fed as ENDED — nobody is running it, and it must not hold the tool ceiling open', async () => {
    const { ctl } = serve({ greeting: { gap: true }, messages: midBash });
    const got = await run(ctl);
    expect(bashStatus(got)).toBe('error');
    expect(got.some((e) => e.type === 'session.idle')).toBe(false); // still not a finished turn
  });

  it('while the session is busy the same part is what it says: running', async () => {
    const { ctl } = serve({ greeting: { gap: true }, messages: midBash, status: { s: { type: 'busy' } } });
    expect(bashStatus(await run(ctl))).toBe('running');
  });

  describe('an ask published during the gap', () => {
    const permissions = [
      { id: 'per_1', sessionID: 's', permission: 'bash', patterns: ['rm -rf dist'], metadata: {}, always: [] },
      { id: 'per_child', sessionID: 'c_new', permission: 'edit', patterns: ['a.ts'], metadata: {}, always: [] },
      { id: 'per_other', sessionID: 'someone_else', permission: 'bash', patterns: ['x'], metadata: {}, always: [] },
      { id: 'per_unscoped', permission: 'bash', patterns: ['x'] },
    ];
    const questions = [{ id: 'que_1', sessionID: 's', questions: [{ question: 'Which database?' }] }];
    const asked = (got: AstraEvent[]): string[] => got.filter((e) => e.type.endsWith('.asked')).map((e) => `${e.type}:${String(e.properties['id'])}`);

    it('is re-read from what the agent is parked on — this turn s sessions only', async () => {
      const { ctl } = serve({ greeting: { gap: true }, status: { s: { type: 'busy' } }, permissions, questions });
      const got = await run(ctl);
      expect(asked(got)).toEqual(['permission.asked:per_1', 'permission.asked:per_child', 'question.asked:que_1']);
      expect(got.find((e) => e.properties['id'] === 'per_1')?.properties).toMatchObject({ sessionID: 's', permission: 'bash', patterns: ['rm -rf dist'] });
    });

    it('even when the turn s messages cannot be told apart: what is pending is pending now', async () => {
      const { ctl } = serve({ greeting: { gap: true }, status: { s: { type: 'busy' } }, permissions, questions });
      expect(asked(await run(ctl, null))).toEqual(['permission.asked:per_1', 'question.asked:que_1']);
    });

    it('a list that cannot be read does not cost the turn its terminal', async () => {
      const { ctl } = serve({ greeting: { gap: true }, permissions, questions: 'unreadable' });
      const got = await run(ctl);
      expect(asked(got)).toContain('permission.asked:per_1');
      expect(got[got.length - 1]?.type).toBe('session.idle');
    });
  });

  it('re-reads nothing when it cannot tell which messages are the turn’s', async () => {
    const { ctl, urls } = serve({ greeting: { gap: true } });
    const got = await run(ctl, null);
    expect(partIds(got)).toEqual([]);
    expect(urls.some((u) => u.includes('/message'))).toBe(false);
  });
});
