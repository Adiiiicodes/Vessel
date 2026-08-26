// Anton ↔ CoreService HTTP API request / response shapes.
//
// Contract source of truth: `backendV2/CONTRACTS/anton-internal-api.md`.
// Anton's container image was deleted in the Astra migration (P4); these
// shapes remain only for anton.client.ts, whose readiness/resume health-poll
// and the still-unmigrated web refine flow reference them.

// ── Common ─────────────────────────────────────────────────────────────────

export interface AntonErrorBody {
  error: { code: string; message: string };
}

// ── CoreService → Anton (4.x) ──────────────────────────────────────────────

export interface HealthResponse {
  // Anton's /health reports 'healthy' when up; older builds reported 'ok'. Both
  // mean ready. 'degraded' = partially up (treated as not-ready).
  status: 'ok' | 'healthy' | 'degraded';
  version?: string;
  uptimeSeconds?: number;
  reason?: string;
}

export interface GitHubPayload {
  token: string;
  repo_url: string;
  commit_message: string;
  is_first_push: boolean;
}

export interface GenerateRequest {
  project_id: string;
  generation_id: string;
  user_id: string;
  prompt: string;
  github?: GitHubPayload;
}

export interface GenerateResponse {
  accepted: boolean;
  generation_id: string;
}

export interface CancelRequest {
  generation_id: string;
}

export interface CancelResponse {
  cancelled: boolean;
}

export interface StatusResponse {
  status: 'running' | 'complete' | 'failed' | 'cancelled';
  files_written: number;
  current_agent: string;
}

export interface ShutdownResponse {
  shutting_down: boolean;
}

export interface SnapshotSaveRequest {
  project_id: string;
  snapshot_key: string;
}

export interface SnapshotSaveResponse {
  saved: boolean;
  bytes: number;
}

export interface SnapshotRestoreRequest {
  project_id: string;
  snapshot_key: string;
}

export interface SnapshotRestoreResponse {
  restored: boolean;
}

// Header constants used by the client + internal-auth route guard.
export const ANTON_API_VERSION = '1';
export const HEADER_API_VERSION = 'x-anton-api-version';
export const HEADER_INTERNAL_TOKEN = 'x-internal-token';
