/**
 * Give the container back.
 *
 * A workspace is a running container, a Docker volume and a warm-pool slot on a
 * build host that sits at 96% of its disk. `DELETE /dev/workspaces/:id` is the
 * only thing that removes one — stop leaves it `exited` and the reaper leaves it
 * alone — so a suite that provisions one and does not delete it leaks a
 * container per run.
 *
 * The two USERS and the team are left behind deliberately. Deleting them needs
 * routes that do not exist (there is no delete-team endpoint, and no
 * self-delete), and they are rows in a development database rather than
 * resources; the email carries the task id and the timestamp that made them, so
 * they are identifiable if they ever need clearing out.
 *
 * `VESSEL_E2E_KEEP=1` skips the delete, which is what makes `VESSEL_E2E_REUSE=1`
 * useful on the next run.
 */

import { existsSync, readFileSync } from 'node:fs';

import { API_BASE, STATE_PATH, type CollabState } from './state';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

export default async function globalTeardown(): Promise<void> {
  if (process.env.VESSEL_E2E_KEEP) {
    console.log('[t081] VESSEL_E2E_KEEP set — leaving the workspace running');
    return;
  }
  if (!existsSync(STATE_PATH)) return;

  const { workspaceId } = JSON.parse(readFileSync(STATE_PATH, 'utf8')) as CollabState;
  try {
    const res = await fetch(`${API_BASE}/dev/workspaces/${workspaceId}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(120_000),
    });
    console.log(`[t081] DELETE /dev/workspaces/${workspaceId} → ${res.status}`);
  } catch (err) {
    // A failed delete must not turn a green run red — the assertions are what
    // this suite is for — but it must be loud, because the cost is a container
    // nobody is watching.
    console.error(`[t081] COULD NOT DELETE WORKSPACE ${workspaceId}:`, err);
  }
}
