// The in-container agent's password.
//
// The agent (opencode) listens on 0.0.0.0:8000 and every workspace is on the
// same Docker bridge, so without a password code in one workspace can drive the
// agent in another. The password has to differ per workspace, because a tenant
// can read its own container's environment.
//
// It is DERIVED rather than stored: HMAC-SHA256(INTERNAL_SHARED_SECRET,
// "agent:" + workspaceId), hex. The launcher puts it in the container's
// environment, and every client — this API, and the Go hub, which holds the
// same secret (apps/hub/internal/agentauth) — recomputes it from the workspace
// id. Nothing to persist, nothing to look up, and it survives a restart.
//
// No secret ⇒ no password and no header, which is the state before this file.
// A container launched before this existed has no password and ignores the
// header, so sending it is always safe.
import { createHmac } from 'node:crypto';

/** The harness checks HTTP Basic for exactly this user (packages/astra/src/server/app.ts). */
export const AGENT_AUTH_USER = 'astra';

// Set once at boot (app.ts) from the validated config. Module state rather
// than a parameter because the agent's clients are built in a dozen places
// that have a workspace id and no config.
let bootSecret = '';
export function configureAgentAuth(secret: string): void {
  bootSecret = secret;
}

/** Null when there is no secret to derive one from. */
export function agentPassword(workspaceId: string, secret: string = bootSecret): string | null {
  if (!secret || !workspaceId) return null;
  return createHmac('sha256', secret).update(`agent:${workspaceId}`).digest('hex');
}

/** `{ authorization }` for the agent of this workspace, or `{}`. */
export function agentAuthHeaders(workspaceId: string | undefined, secret?: string): Record<string, string> {
  const pw = workspaceId ? agentPassword(workspaceId, secret) : null;
  if (!pw) return {};
  return { authorization: `Basic ${Buffer.from(`${AGENT_AUTH_USER}:${pw}`).toString('base64')}` };
}

/**
 * "Did the agent answer" for the unauthenticated `/config` liveness probes.
 * A 401 is the agent, up, asking for a password the probe does not carry.
 */
export function agentAnswered(res: { ok: boolean; status: number }): boolean {
  return res.ok || res.status === 401;
}
