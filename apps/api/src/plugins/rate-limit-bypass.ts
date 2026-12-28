// Which URLs the per-IP rate limiter must not count.
//
// ITS OWN MODULE BECAUSE IT IS POLICY, NOT PLUMBING. `rate-limit.ts` reads
// `config` at import time, so anything living beside it can only be tested by a
// process that has a full validated environment — and this rule is a string
// prefix. Splitting it costs one file and makes the test the two lines it
// should be.

/**
 * `/health` is probe traffic: counting it fills Redis with keys nobody reads.
 *
 * `/internal/` is the service-to-service surface, and T116 is why it is here.
 * Every route under it authenticates with `x-internal-token` compared by
 * `timingSafeEqual` (`services/workspace/routes/workspace-internal.routes.ts`),
 * which is also why `route-guard.ts` lists it as not-user-authenticated.
 * ONE EXCEPTION: `/internal/agent-llm/` (services/llm-gateway) is called by
 * sandboxes, which must never hold the shared secret. It authenticates with a
 * per-container token derived from that secret and bounds itself (see its
 * header) — so this bypass also unmeters a route tenant code can reach, and
 * that route, not this limiter, is what has to refuse abuse.
 *
 * The per-IP counter did not know that: the hub is ONE container with ONE ip, so
 * every call it makes shares a single 100-per-minute budget.
 *
 * The hub sends `POST /internal/workspaces/:id/heartbeat` once per socket JOIN
 * and then per connection on a timer. That is one request per person opening a
 * workspace, so the budget was being spent by the platform's own users:
 * measured under load at 150 concurrent sockets, **54 heartbeats answered 429**;
 * at 200 sockets, **104**. A refused heartbeat is the signal that keeps a
 * workspace out of the reaper's hands, so the busiest workspaces were the ones
 * that stopped being renewed — a limiter meant to bound anonymous abuse was
 * quietly deciding how many people may collaborate.
 *
 * THE TRAILING SLASH IS LOAD-BEARING. `/internal` alone would also match a
 * public route that merely starts with the word, handing an anonymous caller an
 * unmetered endpoint.
 */
export const BYPASSED_PREFIXES: readonly string[] = ['/health', '/internal/'];

export function isRateLimitBypassed(url: string): boolean {
  return BYPASSED_PREFIXES.some((p) => url.startsWith(p));
}
