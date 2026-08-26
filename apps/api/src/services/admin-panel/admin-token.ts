// Two tokens, both scoped to ONE project, neither usable as the other.
//
//   handoff  (aud 'admin-handoff', ~60s, SINGLE USE) — minted by the dashboard for
//            a project it owns and carried in the URL the browser opens. It travels
//            in a query string, so it is short-lived, exchanged immediately, and
//            burned on first use (Redis, keyed by jti).
//   session  (aud 'admin',         ~8h)              — what the runtime holds in an
//            HttpOnly cookie and forwards as `Authorization: Bearer` on every call.
//
// AUDIENCE CONFUSION IS THE RISK, so it is closed in both directions:
//   • these tokens carry `type: 'admin'|'admin-handoff'`, and the platform's
//     verifyAccessToken rejects anything whose `type` is not 'access';
//   • verification here demands the exact audience AND that the scope names the
//     project in the URL, so a token for project A is a 404 on project B.
//
// Signed with the platform's existing RS256 keypair (services/auth/utils/jwt.util)
// — no new key material, no new rotation story.

import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';

const ALGORITHM = 'RS256';

export const ADMIN_HANDOFF_AUDIENCE = 'admin-handoff';
export const ADMIN_SESSION_AUDIENCE = 'admin';

export type AdminTokenKind = 'admin' | 'admin-handoff';

export interface AdminTokenPayload {
  /** The MicroDolphin user the panel acts as (slice 1's admin IS the owner). */
  sub: string;
  jti: string;
  type: AdminTokenKind;
  /** `project:<projectId>` — the only project this token may touch. */
  scope: string;
  /** Plan tier at mint time. Advisory only: entitlement is re-read server-side. */
  tier?: string;
  exp?: number;
}

export interface MintedAdminToken {
  token: string;
  jti: string;
  /** ISO expiry, for the cookie the runtime sets. */
  expiresAt: string;
}

export function adminScope(projectId: string): string {
  return `project:${projectId}`;
}

export function projectIdFromScope(scope: string): string | null {
  return scope.startsWith('project:') ? scope.slice('project:'.length) : null;
}

function sign(
  kind: AdminTokenKind,
  audience: string,
  userId: string,
  projectId: string,
  ttlSeconds: number,
  tier?: string,
): MintedAdminToken {
  const jti = randomUUID();
  const payload: Omit<AdminTokenPayload, 'exp'> = {
    sub: userId,
    jti,
    type: kind,
    scope: adminScope(projectId),
    ...(tier ? { tier } : {}),
  };
  const token = jwt.sign(payload, config.jwt.privateKey, {
    algorithm: ALGORITHM,
    expiresIn: ttlSeconds,
    issuer: config.jwt.issuer,
    audience,
  });
  return { token, jti, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString() };
}

/** Single-use, seconds-long, carried in a URL. */
export function signAdminHandoffToken(
  userId: string,
  projectId: string,
  ttlSeconds: number = config.adminPanel.handoffTtlS,
): MintedAdminToken {
  return sign('admin-handoff', ADMIN_HANDOFF_AUDIENCE, userId, projectId, ttlSeconds);
}

/** The working session token; lives in the runtime's HttpOnly cookie. */
export function signAdminSessionToken(
  userId: string,
  projectId: string,
  tier: string,
  ttlSeconds: number = config.adminPanel.sessionTtlS,
): MintedAdminToken {
  return sign('admin', ADMIN_SESSION_AUDIENCE, userId, projectId, ttlSeconds, tier);
}

/**
 * Verify a token of exactly ONE kind. Rejects a wrong audience, a wrong `type`, a
 * malformed payload and (when `projectId` is given) a scope for another project.
 */
export async function verifyAdminToken(
  token: string,
  kind: AdminTokenKind,
  projectId?: string,
): Promise<AdminTokenPayload> {
  const audience = kind === 'admin' ? ADMIN_SESSION_AUDIENCE : ADMIN_HANDOFF_AUDIENCE;
  const decoded = await new Promise<unknown>((resolve, reject) => {
    jwt.verify(
      token,
      config.jwt.publicKey,
      { algorithms: [ALGORITHM], issuer: config.jwt.issuer, audience },
      (err: jwt.VerifyErrors | null, payload: unknown) => (err ? reject(err) : resolve(payload)),
    );
  });

  if (!decoded || typeof decoded !== 'object') throw new Error('Malformed admin token payload');
  const payload = decoded as Partial<AdminTokenPayload>;
  if (typeof payload.sub !== 'string' || typeof payload.jti !== 'string') {
    throw new Error('Malformed admin token payload');
  }
  if (payload.type !== kind) throw new Error('Wrong admin token type');
  if (typeof payload.scope !== 'string') throw new Error('Admin token has no scope');
  if (projectId && payload.scope !== adminScope(projectId)) {
    throw new Error('Admin token is scoped to a different project');
  }
  return payload as AdminTokenPayload;
}
