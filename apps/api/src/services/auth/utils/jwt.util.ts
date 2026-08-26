// JWT utilities — signing, verification, token rotation (practice #64)
// Uses asymmetric RS256, explicit algorithm, short expiry

import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { config } from '../../../config/index.js';
import type { AccessTokenPayload, RefreshTokenPayload } from '../types/auth.types.js';
import type { UserId, SessionId, TokenPair } from '@vessel/shared';

const ALGORITHM = 'RS256';

/**
 * Sign a new access token.
 * Short-lived (15 min default), contains user ID.
 */
export function signAccessToken(userId: UserId): { token: string; jti: string } {
  const jti = randomUUID();
  const expiresInSeconds = Math.floor(config.jwt.accessExpiryMs / 1000);

  const payload: Omit<AccessTokenPayload, 'iat' | 'exp'> = {
    sub: userId,
    jti,
    type: 'access',
  };

  const token = jwt.sign(payload, config.jwt.privateKey, {
    algorithm: ALGORITHM,
    expiresIn: expiresInSeconds,
    issuer: config.jwt.issuer,
  });

  return { token, jti };
}

/**
 * Sign a new refresh token.
 * Longer-lived (7 days default), jti is the session ID.
 */
export function signRefreshToken(userId: UserId, sessionId: SessionId): string {
  const expiresInSeconds = Math.floor(config.jwt.refreshExpiryMs / 1000);

  const payload: Omit<RefreshTokenPayload, 'iat' | 'exp'> = {
    sub: userId,
    jti: sessionId, // Session ID for revocation
    type: 'refresh',
  };

  return jwt.sign(payload, config.jwt.privateKey, {
    algorithm: ALGORITHM,
    expiresIn: expiresInSeconds,
    issuer: config.jwt.issuer,
  });
}

/**
 * Verify and decode an access token.
 * Throws on invalid/expired tokens.
 */
export async function verifyAccessToken(token: string): Promise<AccessTokenPayload> {
  return new Promise((resolve, reject) => {
    jwt.verify(
      token,
      config.jwt.publicKey,
      {
        algorithms: [ALGORITHM],
        issuer: config.jwt.issuer,
      },
      (err: jwt.VerifyErrors | null, decoded: unknown) => {
        if (err) {
          reject(err);
          return;
        }

        // Validate the decoded object has the expected shape before narrowing
        if (
          !decoded ||
          typeof decoded !== 'object' ||
          !('type' in decoded) ||
          !('sub' in decoded) ||
          !('jti' in decoded)
        ) {
          reject(new Error('Malformed token payload'));
          return;
        }

        const payload = decoded as AccessTokenPayload;
        if (payload.type !== 'access') {
          reject(new Error('Invalid token type'));
          return;
        }

        resolve(payload);
      },
    );
  });
}

/**
 * Verify and decode a refresh token.
 * Throws on invalid/expired tokens.
 */
export async function verifyRefreshToken(token: string): Promise<RefreshTokenPayload> {
  return new Promise((resolve, reject) => {
    jwt.verify(
      token,
      config.jwt.publicKey,
      {
        algorithms: [ALGORITHM],
        issuer: config.jwt.issuer,
      },
      (err: jwt.VerifyErrors | null, decoded: unknown) => {
        if (err) {
          reject(err);
          return;
        }

        // Validate the decoded object has the expected shape before narrowing
        if (
          !decoded ||
          typeof decoded !== 'object' ||
          !('type' in decoded) ||
          !('sub' in decoded) ||
          !('jti' in decoded)
        ) {
          reject(new Error('Malformed token payload'));
          return;
        }

        const payload = decoded as RefreshTokenPayload;
        if (payload.type !== 'refresh') {
          reject(new Error('Invalid token type'));
          return;
        }

        resolve(payload);
      },
    );
  });
}

/**
 * Generate a complete token pair (access + refresh).
 */
export function generateTokenPair(userId: UserId, sessionId: SessionId): TokenPair {
  const { token: accessToken } = signAccessToken(userId);
  const refreshToken = signRefreshToken(userId, sessionId);

  return {
    accessToken,
    refreshToken,
    expiresIn: Math.floor(config.jwt.accessExpiryMs / 1000),
  };
}
