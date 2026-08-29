// APK build domain types + runtime config loader.
//
// This service builds an installable Android .apk for a generated Expo (mobile)
// project in a SEPARATE, dedicated Android-SDK build worker (image
// `microdolphin/apk-builder`), launched per-build as an ephemeral, trusted
// container via the shared Dockerode handle. The lean sandbox image is never
// touched. Status is tracked in the `apk_builds` Postgres table; live build
// output is tailed through a Redis list; the finished .apk is uploaded to the
// active object store (MinIO local / Supabase prod) and served as a presigned
// URL.

/**
 * The build lifecycle. `idle` is a synthetic API-only state returned when a
 * project has never been built; it is never persisted. The DB CHECK constraint
 * only allows the four persisted states below.
 */
export type ApkBuildStatus =
  | 'queued'
  | 'building'
  | 'uploading'
  | 'ready'
  | 'failed';

/** API-facing status; adds the synthetic `idle` (no build row yet). */
export type ApkBuildApiStatus = ApkBuildStatus | 'idle';

/** Which Gradle variant the worker assembles. */
export type ApkBuildVariant = 'release' | 'debug';

/** Row shape of the `apk_builds` table (pg returns BIGINT as string). */
export interface ApkBuildRow {
  id: string;
  workspace_id: string;
  user_id: string;
  status: ApkBuildStatus;
  apk_key: string | null;
  size_bytes: string | null;
  error: string | null;
  container_id: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

/** Shape returned by GET /projects/:id/apk. */
export interface ApkBuildStateDto {
  buildId: string | null;
  status: ApkBuildApiStatus;
  sizeBytes: number | null;
  error: string | null;
  /** ISO timestamp of the most recent state transition (or creation). */
  updatedAt: string | null;
}

/** Shape returned by POST /projects/:id/apk. */
export interface ApkBuildStartDto {
  buildId: string;
  status: ApkBuildStatus;
}

/**
 * Knobs for the build worker. Read from process.env with safe defaults so this
 * service is self-contained and needs no change to the shared env/app.config
 * schema to compile or run. The INTEGRATION SPEC documents promoting these into
 * `config.apkBuild` if the team prefers the validated-config path.
 */
export interface ApkBuildConfig {
  /** Feature flag — false ships the feature dark (routes 403, FE hides button). */
  enabled: boolean;
  /** Builder image tag launched per build. Must be present on the Docker host. */
  image: string;
  /** Hard wall-clock cap for a single build (ms). */
  timeoutMs: number;
  /** Per-build container memory cap (MB). Gradle/AGP need ~3-4 GB. */
  memoryMb: number;
  /** Global cap on concurrently active builds (queued/building/uploading). */
  maxConcurrent: number;
  /** release (ad-hoc signed, sideload-installable) or debug (debug-signed). */
  variant: ApkBuildVariant;
  /** Optional Expo/EAS token forwarded to the worker (unused by the prebuild path). */
  expoToken: string;
  /** Named Docker volume that persists the Gradle cache across builds. */
  gradleCacheVolume: string;
  /**
   * Preview wildcard suffix (e.g. '.testing.preview.microdolphin.com'), used to
   * bake the app's companion-backend URL (EXPO_PUBLIC_API_URL =
   * `<scheme>://api-<projectId><suffix>`) into the APK so a phone reaches the open
   * backend subdomain. Empty ⇒ no URL is baked (local builds).
   */
  backendUrlHostSuffix: string;
  /** Scheme for that URL ('https' prod). */
  backendUrlScheme: string;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Build the ApkBuildConfig from the environment. Safe defaults mirror the A6
 * report. `expoToken` reuses the existing EXPO_TOKEN var (same value the DAX
 * preview path reads) so no new secret is required for the prebuild path.
 */
export function loadApkBuildConfig(): ApkBuildConfig {
  return {
    enabled: (process.env.APK_BUILD_ENABLED ?? 'true') !== 'false',
    image: process.env.APK_BUILDER_IMAGE || 'microdolphin/apk-builder:latest',
    timeoutMs: envInt('APK_BUILD_TIMEOUT_MS', 1_500_000), // 25 min
    memoryMb: envInt('APK_BUILDER_MEMORY_MB', 5120), // 5 GB
    maxConcurrent: envInt('APK_BUILD_MAX_CONCURRENT', 1),
    variant: process.env.APK_BUILD_VARIANT === 'debug' ? 'debug' : 'release',
    expoToken: process.env.EXPO_TOKEN || '',
    gradleCacheVolume: process.env.APK_GRADLE_CACHE_VOLUME || 'md-gradle-cache',
    backendUrlHostSuffix: process.env.PREVIEW_HOST_SUFFIX || '',
    backendUrlScheme: process.env.PREVIEW_PUBLIC_SCHEME || 'https',
  };
}
