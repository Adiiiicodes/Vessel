// Preview token utility — HMAC-SHA256 signed tokens for preview proxy access
// Token format: base64url(payload) + "." + base64url(hmac-sha256-signature)
// Payload:      "{projectId}.{userId}.{expiresAt}"

import { createHmac, timingSafeEqual } from 'node:crypto';

export function signPreviewToken(
  projectId: string,
  userId: string,
  expiresAt: number,
  secret: string,
): string {
  const payload = `${projectId}.${userId}.${expiresAt}`;
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${Buffer.from(payload).toString('base64url')}.${sig}`;
}

/**
 * Cookie name for a given project's preview token.
 * Scoped per-project so multiple project previews can coexist in the same browser session.
 */
export function previewCookieName(projectId: string): string {
  return `preview_${projectId}`;
}

export function verifyPreviewToken(
  token: string,
  projectId: string,
  secret: string,
): { valid: boolean; userId?: string } {
  try {
    const dotIndex = token.lastIndexOf('.');
    if (dotIndex === -1) return { valid: false };

    const payloadB64 = token.slice(0, dotIndex);
    const sig = token.slice(dotIndex + 1);

    const payload = Buffer.from(payloadB64, 'base64url').toString();
    const parts = payload.split('.');
    if (parts.length !== 3) return { valid: false };

    const [tProjectId, tUserId, tExpires] = parts as [string, string, string];

    if (tProjectId !== projectId) return { valid: false };
    if (Date.now() > Number(tExpires)) return { valid: false };

    const expected = createHmac('sha256', secret).update(payload).digest('base64url');

    const sigBuf = new Uint8Array(Buffer.from(sig, 'base64url'));
    const expBuf = new Uint8Array(Buffer.from(expected, 'base64url'));
    if (sigBuf.length !== expBuf.length) return { valid: false };
    if (!timingSafeEqual(sigBuf, expBuf)) return { valid: false };

    return { valid: true, userId: tUserId };
  } catch {
    return { valid: false };
  }
}