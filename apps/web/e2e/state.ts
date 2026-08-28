/**
 * What `global-setup` hands to the spec, and the HTTP it takes to build it.
 *
 * EVERYTHING HERE GOES THROUGH A PUBLIC ROUTE. No service credential, no
 * signing key, no psql. Two users register through `POST /auth/register`, one
 * of them creates a team, invites the other by email and attaches a workspace —
 * all Bearer-authenticated routes any account may call. The only development
 * affordance used is `POST /dev/workspaces`, which is unauthenticated by design
 * and gated out of production in `app.ts`; T081 added `ownerUserId` to it so the
 * workspace it creates belongs to a user that can actually log in.
 */

import os from 'node:os';
import path from 'node:path';

/** A registered user, with the token the API accepts and the name the hub uses. */
export interface E2eUser {
  email: string;
  password: string;
  userId: string;
  /**
   * authd derives this from the email plus six characters of the new user id;
   * it is what the hub puts on presence, locks and cursors, so it is what the
   * assertions look for on the screen.
   */
  handle: string;
  name: string;
  accessToken: string;
}

export interface CollabState {
  workspaceId: string;
  teamId: string;
  /** The workspace's OWNER — see the note in global-setup. Observes. */
  owner: E2eUser;
  /** The invited team member. Acts: opens files, types, runs commands. */
  member: E2eUser;
  /** The port the workspace declared, straight out of `POST /dev/workspaces`. */
  previewPort: number;
  /** Timings, so the log entry does not have to be reconstructed from stdout. */
  provisionMs: number;
  /**
   * Evidence for the finding in the log: which of the two users the sandbox
   * routes will answer. Filled in by global-setup with real status codes.
   */
  sandboxGate: {
    ownerPreviewToken: number;
    memberPreviewToken: number;
    ownerReadiness: number;
    memberReadiness: number;
    memberProjectStatus: number;
  };
}

/**
 * OUTSIDE THE REPOSITORY, for two reasons.
 *
 * It holds two working passwords and two access tokens, and a file that cannot
 * be committed by accident is better than one that is merely gitignored.
 *
 * And it must not live under `test-results/`: Playwright EMPTIES its output
 * directory at the start of a run, before `globalSetup` is called, so a state
 * file written there is gone by the time the next run looks for it — which is
 * not a lost cache, it is a second container provisioned on a host that is
 * already at 98% of its disk.
 */
export const STATE_PATH = path.join(os.tmpdir(), 'vessel-t081-collab-state.json');

export const API_BASE =
  process.env.VESSEL_E2E_API_URL ?? 'https://api.vessel.localhost';
