// Minimal in-memory fake of the ioredis surface QuestionsStore/boot-sweep use:
// GET/SET (EX/NX)/DEL, a sorted set for the boot-sweep index (ZADD/
// ZRANGEBYSCORE/ZREM), and a list for the per-project asked history (LPUSH/
// LTRIM/LRANGE/EXPIRE). Not a general ioredis mock — just enough to prove the
// idempotency/TTL semantics for real, the way the rest of this codebase
// hand-mocks Redis per test (see admin-panel/routes/__tests__ for the pattern).
//
// The list commands matter more than they look: QuestionsStore swallows their
// errors by design (a lost history must never fail a run), so a fake WITHOUT
// them makes every asked-history test pass while exercising nothing.

export function createFakeRedis(): {
  redis: {
    get: (key: string) => Promise<string | null>;
    set: (...args: unknown[]) => Promise<string | null>;
    del: (key: string) => Promise<number>;
    zadd: (key: string, score: number, member: string) => Promise<number>;
    zrangebyscore: (key: string, min: string | number, max: string | number) => Promise<string[]>;
    zrem: (key: string, member: string) => Promise<number>;
    lpush: (key: string, ...values: string[]) => Promise<number>;
    ltrim: (key: string, start: number, stop: number) => Promise<'OK'>;
    lrange: (key: string, start: number, stop: number) => Promise<string[]>;
    expire: (key: string, seconds: number) => Promise<number>;
  };
  store: Map<string, string>;
  lists: Map<string, string[]>;
} {
  const store = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const lists = new Map<string, string[]>();

  return {
    store,
    lists,
    redis: {
      async get(key: string) {
        return store.has(key) ? store.get(key)! : null;
      },
      // Supports the subset used here: SET key value ['EX', n] ['NX']
      async set(...args: unknown[]) {
        const [key, value, ...rest] = args as [string, string, ...unknown[]];
        const nx = rest.includes('NX');
        if (nx && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      },
      async del(key: string) {
        return store.delete(key) ? 1 : 0;
      },
      async zadd(key: string, score: number, member: string) {
        const z = zsets.get(key) ?? new Map<string, number>();
        z.set(member, score);
        zsets.set(key, z);
        return 1;
      },
      async zrangebyscore(key: string, min: string | number, max: string | number) {
        const z = zsets.get(key);
        if (!z) return [];
        const lo = min === '-inf' ? -Infinity : Number(min);
        const hi = max === '+inf' ? Infinity : Number(max);
        return [...z.entries()]
          .filter(([, score]) => score >= lo && score <= hi)
          .sort((a, b) => a[1] - b[1])
          .map(([member]) => member);
      },
      async zrem(key: string, member: string) {
        const z = zsets.get(key);
        if (!z) return 0;
        return z.delete(member) ? 1 : 0;
      },
      // LPUSH prepends each value in turn, so a multi-value push leaves the
      // LAST argument at the head — matching real Redis, which is what makes
      // "newest first" mean what the store's callers think it means.
      async lpush(key: string, ...values: string[]) {
        const list = lists.get(key) ?? [];
        for (const v of values) list.unshift(v);
        lists.set(key, list);
        return list.length;
      },
      async ltrim(key: string, start: number, stop: number) {
        const list = lists.get(key);
        if (list) lists.set(key, list.slice(start, stop + 1));
        return 'OK' as const;
      },
      async lrange(key: string, start: number, stop: number) {
        const list = lists.get(key) ?? [];
        return list.slice(start, stop + 1);
      },
      async expire(key: string, _seconds: number) {
        return lists.has(key) || store.has(key) ? 1 : 0;
      },
    },
  };
}
