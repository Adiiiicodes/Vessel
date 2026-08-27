// Sandbox domain types — container state, build progress, and artifact references

export type ContainerStatus = 'queued' | 'building' | 'running' | 'stopped' | 'failed' | 'expired' | 'cancelled';

/** The project_containers.status enum (the typed source of truth for routing). */
export type ProjectContainerStatus =
  | 'provisioning'
  | 'running'
  | 'stopped'
  | 'resuming'
  | 'failed'
  | 'destroyed';

export interface ContainerState {
  projectId: string;
  generationId: string;
  userId: string;
  status: ContainerStatus;
  containerId?: string;
  imageId?: string;
  /**
   * The container's address on the sandbox network, e.g. `172.31.0.7` — how the
   * API and the preview proxy actually reach it (ADR-0001). Under the Docker
   * Desktop escape hatch this is `127.0.0.1`, because there loopback genuinely
   * is the reachable address.
   *
   * Stored rather than inspected per request: the proxy is on the hot path and
   * a `docker inspect` per preview request would be absurd. Rewritten on every
   * (re)start, since a bridge IP does not survive one.
   */
  containerIp?: string;
  // Host port mapped to container:3000 (frontend dev server). Named `port`
  // for legacy reasons; treat as the frontend / preview port.
  port?: number;
  // Host port mapped to container:5000 (backend). Optional — absent for
  // containers provisioned before Phase 2, for nextjs-fullstack projects,
  // and for projects with no backend at all (techStack.backend === 'none').
  backendPort?: number;
  // Host port mapped to container:3001 — the SECOND dev server a DUAL web+mobile
  // project runs (Expo web, booted from /app/mobile-app). Only a dual project has
  // one; it is what the preview proxy's `mobile-<projectId>` lane forwards to.
  // Docker assigns this host port at container create (no allocator row), so it is
  // released with the container and can never leak.
  mobilePort?: number;
  previewUrl?: string;
  // Browser URL of the mobile (Expo web) preview — the `mobile-<projectId>` host.
  // Present only for dual projects whose mobile dev server came up.
  mobilePreviewUrl?: string;
  // FIX-1c — lifecycle of a dual project's mobile lane, independent of
  // `mobilePreviewUrl` so the frontend can tell "still starting" apart from
  // "gave up" instead of reading an eternal null both ways. Set only when a
  // dual project actually attempts the mobile lane (resume or generation);
  // ABSENT is the backward-compatible default — treat it exactly like the old
  // behavior (a bare null/absent `mobilePreviewUrl`, no extra state to show).
  //   'starting' — a boot attempt (or the late-registration watcher — see
  //                armMobileLaneWatcher) is in flight; no URL yet.
  //   'ready'    — `mobilePreviewUrl` is live.
  //   'failed'   — every attempt (including the bounded watcher) gave up;
  //                terminal until the next resume re-arms the lane.
  mobileLane?: 'starting' | 'ready' | 'failed';
  // Lifecycle of the companion Node backend in `<workDir>/server`, mirroring
  // `mobileLane` and for the same reason: so the frontend can tell "still
  // coming up" apart from "gave up".
  //
  // This exists because the backend boot used to be fire-and-forget — a server
  // that never started produced one warn line in a log the user cannot read,
  // while the generation reported success and handed over an app whose every
  // API call fails. There was no state anywhere that said so. ABSENT is the
  // backward-compatible default and means "this project has no companion
  // backend", which is the common case (a plain website has none).
  //   'starting' — launched, not yet answering.
  //   'ready'    — answering on `backendPort`.
  //   'failed'   — did not come up, and the repair attempts did not recover it.
  backendLane?: 'starting' | 'ready' | 'failed';
  zipKey?: string;
  startedAt?: number;
  stoppedAt?: number;
  errorMessage?: string;
}

export interface BuildProgress {
  type: 'build' | 'run' | 'log' | 'ready' | 'error';
  message: string;
  timestamp: number;
  data?: Record<string, unknown>;
}

export interface ArtifactRef {
  zipKey: string;
  projectId: string;
  userId: string;
  generationId: string;
  sizeBytes: number;
  uploadedAt: Date;
}

// ── Warm container pool types ─────────────────────────────────────────────────

/**
 * Warm-pool entry — one pre-built, project-unbound sandbox container ready
 * to be claimed. Backed by Postgres `warm_containers` table (mig 019).
 */
export interface PoolEntry {
  containerId: string;
  previewPort: number;
  backendPort: number;
  imageId: string;
  host: string;
}

/** Row shape from `project_containers` Postgres table */
export interface ProjectContainerRow {
  project_id: string;
  container_id: string;
  preview_port: number | null;
  // Optional second host port mapped to container:5000 (backend). Added in
  // migration 018. NULL for rows created before Phase 2 and for projects
  // whose techStack.backend is 'nextjs' or 'none'.
  backend_port: number | null;
  host: string;
  username: string;
  status: ProjectContainerStatus;
  image_id: string | null;
  last_started_at: Date | null;
  last_stopped_at: Date | null;
  created_at: Date;
  last_active_at: Date;
  // Nullable for rows created before migration 007. Populated on every new
  // provision. Used by /sandbox/files/.../{tree,content} for JWT-fallback
  // ownership checks.
  user_id: string | null;
}
