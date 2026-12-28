// thread-session.ts — WHERE a thread turn runs and WHICH session it continues.
//
// The container a turn drives (woken if asleep), the agent-declared probe, and
// the session-reuse decision. Split out of `thread-turn.ts`, which calls these
// before it sends anything.

import { OpencodeClient } from '../controller/opencode-client.js';
import type { AstraPlatform } from '../controller/types.js';
import { decideRefineSessionReuse } from '../sandbox/session-reuse.js';
import { agentAuthHeaders } from '../../utils/agent-auth.util.js';
import type { ThreadTurnDeps } from './thread-turn.types.js';

/** The in-container workspace root every thread turn is scoped to. */
export const THREAD_WORK_DIR = '/app';

/** How long the agent-declared probe may take. It is one GET of a config already in memory. */
const AGENT_PROBE_TIMEOUT_MS = 5_000;

/**
 * Is `agent` in the sealed config the running harness was started with?
 *
 * WHY A TURN ASKS. An agent that exists only in the sealed config (the
 * read-only `answer`) exists only in containers created AFTER the config named
 * it: the config is baked into the container's env at creation, and a stopped
 * workspace is brought back with a plain start that keeps the old env. The
 * harness fails closed on a name it does not know, which reached the user as
 * "Something went wrong" on every question while build turns kept working.
 * Asking first turns that into a failure that says what is wrong.
 *
 * `GET /config` is the harness's own pinned config, so this reads what will
 * actually resolve the name. Null on anything unreadable: the prompt then goes
 * ahead and the harness's own fail-closed check is still there.
 */
export async function agentDeclared(baseUrl: string, workspaceId: string, agent: string): Promise<boolean | null> {
  try {
    const res = await fetch(`${baseUrl}/config?directory=${encodeURIComponent(THREAD_WORK_DIR)}`, {
      headers: { ...agentAuthHeaders(workspaceId), accept: 'application/json' },
      signal: AbortSignal.timeout(AGENT_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const config = (await res.json()) as { agent?: Record<string, unknown> } | null;
    return config?.agent?.[agent] !== undefined;
  } catch {
    return null;
  }
}

/**
 * Which session, if any, this turn should continue.
 *
 * The decision itself is `decideRefineSessionReuse` — the same rule the
 * refinement seam uses, and deliberately so: "should this turn continue an
 * existing session" is one question with one answer, and a thread asking it
 * differently is how two seams end up disagreeing about what a warm session is.
 * What differs is only WHOSE session is being asked about.
 */
export async function resolveThreadSession(
  deps: ThreadTurnDeps,
  input: { threadId: string; platform: AstraPlatform; containerId: string; baseUrl: string; workspaceId: string },
): Promise<{ resumeSessionId: string | null; reason: string }> {
  const [sessionId, meta] = await Promise.all([
    deps.threads.getAgentSessionFor(input.threadId, input.platform).catch(() => null),
    deps.threads.getAgentSessionMeta(input.threadId, input.platform).catch(() => null),
  ]);
  const probe =
    deps.probeSession ??
    ((baseUrl: string, id: string): Promise<boolean> =>
      new OpencodeClient({ baseUrl, directory: THREAD_WORK_DIR, workspaceId: input.workspaceId }).sessionExists(id));
  return decideRefineSessionReuse({
    sessionId,
    meta,
    containerId: input.containerId,
    probeLive: (id) => probe(input.baseUrl, id),
  });
}

/**
 * The container this turn drives, woken if it was asleep.
 *
 * `resume` is called only when the row does not already say `running`, and it
 * is idempotent anyway — but the check is worth making rather than always
 * calling: `ResumeService.resume` takes an advisory lock, and a chat thread
 * where every turn queues behind that lock is a chat thread that feels broken
 * on the second message.
 */
export async function resolveTarget(
  deps: ThreadTurnDeps,
  workspaceId: string,
): Promise<{ containerId: string; host: string; port: number }> {
  let row = await deps.container.getProjectContainerRow(workspaceId);
  if (!row || row.status !== 'running') {
    await deps.resume.resume(workspaceId);
    row = await deps.container.getProjectContainerRow(workspaceId);
  }
  if (!row?.container_id) {
    throw new Error('workspace has no live container');
  }
  const endpoints = await deps.container.getContainerEndpoints(row.container_id);
  if (!endpoints?.host) {
    throw new Error('could not resolve the workspace container address');
  }
  // The agent is booted by the container's entrypoint, so it is usually up
  // before we look — but a workspace that has just been resumed is exactly the
  // case where it is not, and prompting an engine that has not finished
  // starting is a turn that fails on its first call.
  await deps.waitForEngineServices(endpoints.host, endpoints.ports);
  return { containerId: row.container_id, host: endpoints.host, port: endpoints.ports.agent };
}
