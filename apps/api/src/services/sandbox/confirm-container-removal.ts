// Remove a container and return only when Docker confirms it is gone (ported
// from v2's confirm-container-removal).
//
// WHY. `remove({ force: true }).catch(() => undefined)` treats "Docker said no"
// and "Docker said it is still working on it" as "gone". The warm-container
// rebind then launches a replacement under the SAME `vessel.container_id` label
// while the old container still exists, and `resolveSandboxContainer` — which
// takes the first match for that label — can hand every later exec the dying
// one (audit 2026-12-28: two containers, one label).
//
// 404 is success: it was already gone. A 409 "removal already in progress" is
// Docker saying another remove got there first; it is polled with a bounded
// inspect until the 404. Anything else is a real failure and is thrown, so the
// caller keeps ownership of a container that still exists.

import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

interface RemovableContainer {
  remove(options: { force: boolean }): Promise<unknown>;
  inspect(): Promise<unknown>;
}

function statusCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'statusCode' in error
    ? error.statusCode
    : undefined;
}

function removalAlreadyInProgress(error: unknown): boolean {
  if (statusCode(error) !== 409 || typeof error !== 'object' || error === null) return false;
  const message = 'message' in error ? error.message : undefined;
  const json = 'json' in error ? error.json : undefined;
  const dockerMessage =
    typeof json === 'object' && json !== null && 'message' in json ? json.message : undefined;
  return [message, dockerMessage].some(
    (value) => typeof value === 'string' && /removal\b.*\balready in progress/i.test(value),
  );
}

/**
 * Docker has not said the container is gone, and has not said the removal
 * failed either: it is still removing, or stopped answering. The container must
 * be treated as dying — it can still inspect as running for a moment.
 */
export class ContainerRemovalPendingError extends Error {
  constructor(containerId: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for Docker to finish removing container ${containerId}`);
    this.name = 'ContainerRemovalPendingError';
  }
}

export async function confirmContainerRemoval(
  container: RemovableContainer,
  containerId: string,
  timeoutMs = 30_000,
  pollIntervalMs = 500,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const timeoutError = (): Error => new ContainerRemovalPendingError(containerId, timeoutMs);
  /** Bound a Docker call by what is left of the deadline: a stalled daemon must not hang the claim that is waiting on this. */
  const bounded = async <T>(call: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        call,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(timeoutError()), Math.max(0, deadline - performance.now()));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  try {
    // The remove itself too, not only the polls after a 409.
    await bounded(container.remove({ force: true }));
    return;
  } catch (error) {
    if (statusCode(error) === 404) return;
    if (!removalAlreadyInProgress(error)) throw error;
  }

  while (performance.now() < deadline) {
    try {
      // Only a 404 proves absence.
      await bounded(container.inspect());
    } catch (error) {
      if (statusCode(error) === 404) return;
      throw error;
    }
    const waitMs = Math.min(pollIntervalMs, deadline - performance.now());
    if (waitMs <= 0) break;
    await sleep(waitMs);
  }
  throw timeoutError();
}
