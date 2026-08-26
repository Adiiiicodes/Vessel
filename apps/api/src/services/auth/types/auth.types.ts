// Auth domain types — internal types for auth service

import type { UserId, SessionId } from '@vessel/shared';

/** User entity from database */
export interface UserRecord {
  id: UserId;
  email: string;
  passwordHash: string | null;
  name: string;
  handle: string;
  bio: string | null;
  emailVerified: boolean;
  emailVerifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Session/refresh token record */
export interface SessionRecord {
  id: SessionId;
  userId: UserId;
  refreshTokenHash: string;
  userAgent: string | null;
  ipAddress: string | null;
  expiresAt: Date;
  createdAt: Date;
  lastUsedAt: Date;
}

/** Decoded JWT payload (access token) */
export interface AccessTokenPayload {
  sub: string; // User ID
  iat: number; // Issued at
  exp: number; // Expiration
  jti: string; // Token ID (for revocation)
  type: 'access';
}

/** Decoded JWT payload (refresh token) */
export interface RefreshTokenPayload {
  sub: string; // User ID
  iat: number;
  exp: number;
  jti: string; // Session ID
  type: 'refresh';
}
