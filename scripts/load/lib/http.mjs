// The HTTP half of the driver, and the reason it is paced.
//
// THE API RATE-LIMITS PER IP AND THIS WHOLE TEST IS ONE IP.
// `apps/api/src/plugins/rate-limit.ts` counts every request from `request.ip`
// into a fixed 60-second window whose default `RATE_LIMIT_MAX` is 100, and the
// auth routes get their own tighter per-path counters out of `AuthContract`
// (register 5/min, login 10/min). A load driver that ignores this measures the
// limiter, not the platform: every number after the first minute would be a 429
// served in under a millisecond, which looks like a system that got faster.
//
// So the driver keeps a token bucket UNDER the server's, and any 429 it does
// receive is recorded as a finding rather than silently retried away — a 429 the
// pacer did not expect is real news about a limit the test crossed.
//
// The socket phases deliberately move almost nothing over HTTP: cursor updates,
// file reads, notepad writes and terminal I/O are all socket frames. HTTP here
// is bootstrap (register, login, team), workspace lifecycle (create, poll,
// delete) and nothing else, which is why a 70/minute budget is comfortable.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class PacedHttp {
  /**
   * @param {{base: string, budget?: number, windowMs?: number, log?: (s:string)=>void}} o
   */
  constructor({ base, budget = 70, windowMs = 60_000, log = () => {} }) {
    this.base = base.replace(/\/$/, '');
    this.budget = budget;
    this.windowMs = windowMs;
    this.log = log;
    /** @type {number[]} timestamps of requests inside the current window */
    this.recent = [];
    this.counts = { total: 0, byStatus: {}, e429: 0, e5xx: 0, netErr: 0 };
    this.chain = Promise.resolve();
  }

  async #slot() {
    // Serialised through `chain` so two concurrent callers cannot both look at
    // a bucket with one token left and both take it.
    const wait = this.chain.then(async () => {
      for (;;) {
        const now = Date.now();
        this.recent = this.recent.filter((t) => now - t < this.windowMs);
        if (this.recent.length < this.budget) {
          this.recent.push(now);
          return;
        }
        const oldest = this.recent[0];
        await sleep(Math.max(50, this.windowMs - (now - oldest) + 25));
      }
    });
    this.chain = wait.catch(() => {});
    return wait;
  }

  /**
   * @returns {Promise<{status:number, body:any, ms:number, headers:Headers|null}>}
   */
  async call(method, path, { body, token, timeoutMs = 60_000 } = {}) {
    await this.#slot();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const started = Date.now();
    try {
      const res = await fetch(`${this.base}${path}`, {
        method,
        signal: ac.signal,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const ms = Date.now() - started;
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      this.counts.total += 1;
      this.counts.byStatus[res.status] = (this.counts.byStatus[res.status] ?? 0) + 1;
      if (res.status === 429) this.counts.e429 += 1;
      if (res.status >= 500) this.counts.e5xx += 1;
      return { status: res.status, body: parsed, ms, headers: res.headers };
    } catch (err) {
      this.counts.total += 1;
      this.counts.netErr += 1;
      return { status: 0, body: { error: String(err?.message ?? err) }, ms: Date.now() - started, headers: null };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Same as `call`, but a non-2xx throws with the body attached. */
  async need(method, path, opts = {}) {
    const r = await this.call(method, path, opts);
    if (r.status < 200 || r.status >= 300) {
      const e = new Error(`${method} ${path} → HTTP ${r.status}: ${JSON.stringify(r.body)?.slice(0, 400)}`);
      e.status = r.status;
      e.body = r.body;
      throw e;
    }
    return r;
  }
}

export { sleep };
