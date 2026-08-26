// FigmaConnection model — one row per user holding their encrypted Figma
// OAuth tokens (AES-256-GCM, same scheme as github). Maps figma_connections
// snake_case rows to the camelCase domain record.

import type { FigmaConnectionRecord, FigmaConnectionStatus } from '../types/figma.types.js';

export function rowToFigmaConnection(row: Record<string, unknown>): FigmaConnectionRecord {
  return {
    id: row['id'] as string,
    userId: row['user_id'] as string,
    figmaUserId: (row['figma_user_id'] as string | null) ?? null,
    figmaHandle: (row['figma_handle'] as string | null) ?? null,
    accessTokenEncrypted: row['access_token_encrypted'] as string,
    refreshTokenEncrypted: row['refresh_token_encrypted'] as string,
    expiresAt: row['expires_at'] as Date,
    scopes: row['scopes'] as string,
    status: row['status'] as FigmaConnectionStatus,
    createdAt: row['created_at'] as Date,
    updatedAt: row['updated_at'] as Date,
  };
}

/** Insert/upsert shape for a connection — tokens are ALWAYS pre-encrypted. */
export interface UpsertFigmaConnection {
  userId: string;
  figmaUserId: string | null;
  figmaHandle: string | null;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string;
  expiresAt: Date;
  scopes?: string;
  status?: FigmaConnectionStatus;
}
