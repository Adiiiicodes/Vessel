// Session/refresh token model
// Tracks active sessions per user for revocation

import type { UserId, SessionId } from '@vessel/shared';
import type { SessionRecord } from '../types/auth.types.js';

/**
 * Session entity representing an active refresh token.
 * Used for token rotation and revocation.
 */
export class Session {
  private constructor(
    public readonly id: SessionId,
    public readonly userId: UserId,
    public readonly refreshTokenHash: string,
    public readonly userAgent: string | null,
    public readonly ipAddress: string | null,
    public readonly expiresAt: Date,
    public readonly createdAt: Date,
    public readonly lastUsedAt: Date,
  ) {
    Object.freeze(this);
  }

  static fromRecord(record: SessionRecord): Session {
    return new Session(
      record.id,
      record.userId,
      record.refreshTokenHash,
      record.userAgent,
      record.ipAddress,
      record.expiresAt,
      record.createdAt,
      record.lastUsedAt,
    );
  }

  /**
   * Check if session is expired.
   */
  isExpired(): boolean {
    return this.expiresAt < new Date();
  }
}
