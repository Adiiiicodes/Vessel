// Store publishing — domain types + runtime config loader.
//
// Publishes a generated Expo app to an app store under the USER'S OWN developer
// account (BYO). v1 = Google Play only; the `appstore` variants exist so the Apple
// lane is a new provider, not a schema change.
//
// Config follows the pattern apk-build.types.ts established: read process.env with
// safe defaults, so this service is self-contained and needs no change to the
// shared env/app.config TypeBox schema to compile or run.
//
// See STORE_PUBLISHING_PLAN.md (workspace root) for the full design.

/** Stores we can publish to. Only `play` is implemented in v1. */
export type StorePlatform = 'play' | 'appstore';

/** Play release tracks, ordered least → most public. */
export type StoreTrack = 'internal' | 'alpha' | 'beta' | 'production';

/** Persisted connection health. */
export type StoreConnectionStatus = 'active' | 'invalid' | 'revoked';

/**
 * Per-app setup progress.
 *
 * `awaiting_manual` is the load-bearing state: neither store lets an API create an
 * app or push its first release, so the user must create the app in the console
 * and upload one artifact by hand. Automation unlocks only at `verified`.
 */
export type StoreSetupState = 'not_started' | 'awaiting_manual' | 'verified';

/** Submission lifecycle. `idle` is synthetic (no row yet) and never persisted. */
export type StoreSubmissionStatus =
  | 'queued'
  | 'auditing'
  | 'building'
  | 'uploading'
  | 'in_review'
  | 'live'
  | 'rejected'
  | 'failed';

export type StoreSubmissionApiStatus = StoreSubmissionStatus | 'idle';

/** Statuses that count as in-flight (per-app uniqueness + global cap). */
export const ACTIVE_SUBMISSION_STATUSES: StoreSubmissionStatus[] = [
  'queued',
  'auditing',
  'building',
  'uploading',
];

/** Terminal-but-not-final: the store has it, we are waiting on review. */
export const PENDING_REVIEW_STATUSES: StoreSubmissionStatus[] = ['in_review'];

// ─── Row shapes ──────────────────────────────────────────────────────────────

export interface StoreConnectionRow {
  id: string;
  user_id: string;
  platform: StorePlatform;
  credentials_encrypted: string;
  account_email: string | null;
  account_type: 'personal' | 'organization' | null;
  account_created_at: Date | null;
  status: StoreConnectionStatus;
  last_error: string | null;
  last_verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface StoreAppRow {
  id: string;
  project_id: string;
  user_id: string;
  platform: StorePlatform;
  package_name: string;
  store_app_id: string | null;
  upload_keystore_encrypted: string | null;
  upload_keystore_password_encrypted: string | null;
  key_alias: string;
  last_version_code: number;
  last_version_name: string | null;
  setup_state: StoreSetupState;
  created_at: Date;
  updated_at: Date;
}

export interface StoreSubmissionRow {
  id: string;
  store_app_id: string;
  project_id: string;
  user_id: string;
  track: StoreTrack;
  version_code: number | null;
  version_name: string | null;
  artifact_key: string | null;
  size_bytes: string | null;
  status: StoreSubmissionStatus;
  audit_report: AuditReport | null;
  rejection_reason: string | null;
  error: string | null;
  container_id: string | null;
  authorized_by: string | null;
  authorized_at: Date | null;
  created_at: Date;
  started_at: Date | null;
  submitted_at: Date | null;
  finished_at: Date | null;
}

export interface StoreListingRow {
  id: string;
  store_app_id: string;
  title: string | null;
  short_description: string | null;
  full_description: string | null;
  icon_key: string | null;
  feature_graphic_key: string | null;
  screenshot_keys: string[];
  privacy_policy_url: string | null;
  contact_email: string | null;
  category: string | null;
  data_safety: Record<string, unknown> | null;
  content_rating: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

// ─── Pre-submission audit ────────────────────────────────────────────────────

export type AuditSeverity = 'blocking' | 'warning';

export interface AuditFinding {
  /** Stable machine id, e.g. 'placeholder_text'. */
  code: string;
  severity: AuditSeverity;
  /** One-line human statement of what is wrong. */
  message: string;
  /** Where it was found (file path, route, asset name) — may be empty. */
  locations: string[];
  /** What the user (or a refine run) should do about it. */
  remediation: string;
}

export interface AuditReport {
  passed: boolean;
  ranAt: string;
  findings: AuditFinding[];
}

// ─── DTOs ────────────────────────────────────────────────────────────────────

export interface StoreConnectionDto {
  connected: boolean;
  platform: StorePlatform;
  status: StoreConnectionStatus | null;
  accountEmail: string | null;
  accountType: 'personal' | 'organization' | null;
  /**
   * True when this account must complete Play's 12-testers-for-14-consecutive-days
   * closed test before production access. Personal accounts created after
   * 2023-11-13; organization accounts are exempt.
   */
  closedTestingRequired: boolean;
  lastError: string | null;
  lastVerifiedAt: string | null;
}

export interface StoreAppDto {
  configured: boolean;
  platform: StorePlatform;
  packageName: string | null;
  setupState: StoreSetupState;
  lastVersionCode: number;
  lastVersionName: string | null;
}

export interface StoreSubmissionDto {
  submissionId: string | null;
  status: StoreSubmissionApiStatus;
  track: StoreTrack | null;
  versionCode: number | null;
  versionName: string | null;
  sizeBytes: number | null;
  error: string | null;
  rejectionReason: string | null;
  auditReport: AuditReport | null;
  updatedAt: string | null;
}

/** Everything the publish panel needs in one call. */
export interface StoreStatusDto {
  connection: StoreConnectionDto;
  app: StoreAppDto;
  latestSubmission: StoreSubmissionDto;
  /** Blocking preconditions the UI should surface before enabling Publish. */
  preconditions: StorePrecondition[];
}

export interface StorePrecondition {
  code: string;
  satisfied: boolean;
  message: string;
}

export interface StoreSubmitStartDto {
  submissionId: string;
  status: StoreSubmissionStatus;
}

// ─── Config ──────────────────────────────────────────────────────────────────

export interface StorePublishingConfig {
  /** Feature flag — false ships the feature dark (routes 403, FE hides the panel). */
  enabled: boolean;
  /** Builder image reused from the APK lane; must contain the Android SDK + keytool. */
  builderImage: string;
  /** Hard wall-clock cap for one AAB build (ms). Heavier than an APK: all ABIs. */
  buildTimeoutMs: number;
  /**
   * Container memory cap (MB) for an AAB build. Deliberately higher than the APK
   * lane's default: an AAB must contain EVERY ABI (that is the point of the
   * format), so the single-ABI trick that keeps the APK build inside 5 GB is not
   * available here.
   */
  builderMemoryMb: number;
  /** Global cap on concurrently active submissions. */
  maxConcurrent: number;
  /** Named Docker volume persisting the Gradle cache (shared with the APK lane). */
  gradleCacheVolume: string;
  /** targetSdkVersion for generated builds. Config, not a constant — Google
   *  ratchets this annually (API 36 required for new apps from 2026-08-31). */
  targetSdkVersion: number;
  /** 32-byte base64 key encrypting upload keystores at rest. */
  signingEncryptionKey: string;
  /** 32-byte base64 key encrypting store credentials at rest. */
  credentialsEncryptionKey: string;
  /** Stable production backend host suffix for published apps (plan §7 B3). */
  prodHostSuffix: string;
  /** Scheme for that URL. */
  prodScheme: string;
  /** Fallback preview suffix, used when no production suffix is configured. */
  previewHostSuffix: string;
  /**
   * This backend's OWN public origin (e.g. https://api.microdolphin.com), used to
   * build the hosted privacy-policy URL we hand to Play.
   *
   * Not the preview wildcard: that suffix routes to per-project sandbox
   * containers, so a policy URL built from it would 404. Falls back to
   * GITHUB_BACKEND_URL, which is already the established "this API's public URL"
   * variable in this codebase.
   */
  publicApiUrl: string;
  /** How often the review poller reconciles in-flight submissions (ms). */
  pollIntervalMs: number;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Build the config from the environment.
 *
 * Encryption keys fall back to `GITHUB_TOKEN_ENCRYPTION_KEY` when unset — the same
 * precedent `FIGMA_TOKEN_ENCRYPTION_KEY` already set (app.config.ts). That keeps a
 * dev box working with one key while production can separate them.
 */
export function loadStorePublishingConfig(): StorePublishingConfig {
  const fallbackKey = process.env.GITHUB_TOKEN_ENCRYPTION_KEY || '';
  return {
    enabled: (process.env.STORE_PUBLISHING_ENABLED ?? 'true') !== 'false',
    builderImage: process.env.APK_BUILDER_IMAGE || 'microdolphin/apk-builder:latest',
    buildTimeoutMs: envInt('STORE_BUILD_TIMEOUT_MS', 2_400_000), // 40 min
    builderMemoryMb: envInt('STORE_BUILDER_MEMORY_MB', 6144), // 6 GB — all ABIs
    maxConcurrent: envInt('STORE_MAX_CONCURRENT_SUBMISSIONS', 1),
    gradleCacheVolume: process.env.APK_GRADLE_CACHE_VOLUME || 'md-gradle-cache',
    targetSdkVersion: envInt('STORE_TARGET_SDK_VERSION', 36),
    signingEncryptionKey: process.env.STORE_SIGNING_ENCRYPTION_KEY || fallbackKey,
    credentialsEncryptionKey: process.env.STORE_CREDENTIALS_ENCRYPTION_KEY || fallbackKey,
    prodHostSuffix: process.env.PROD_APP_HOST_SUFFIX || '',
    prodScheme: process.env.PROD_APP_SCHEME || 'https',
    previewHostSuffix: process.env.PREVIEW_HOST_SUFFIX || '',
    publicApiUrl: (
      process.env.STORE_PUBLIC_API_URL ||
      process.env.GITHUB_BACKEND_URL ||
      ''
    ).replace(/\/+$/, ''),
    pollIntervalMs: envInt('STORE_SUBMISSION_POLL_INTERVAL_MS', 900_000), // 15 min
  };
}

// ─── Play-specific constants ─────────────────────────────────────────────────

/**
 * Play Console's closed-testing gate applies to PERSONAL developer accounts
 * created after this date: 12 testers opted in for 14 CONSECUTIVE days before
 * production access is granted. (Lowered from 20 testers on 2024-12-11 — any
 * material citing 20 is stale.) Organization accounts are exempt.
 */
export const PLAY_CLOSED_TESTING_CUTOFF = new Date('2023-11-13T00:00:00Z');
export const PLAY_CLOSED_TESTING_MIN_TESTERS = 12;
export const PLAY_CLOSED_TESTING_DAYS = 14;

/** Play listing field limits (rejections here are cheap to prevent). */
export const PLAY_LIMITS = {
  title: 30,
  shortDescription: 80,
  fullDescription: 4000,
  minPhoneScreenshots: 2,
  maxPhoneScreenshots: 8,
} as const;

/** `versionCode` ceiling Play enforces. */
export const PLAY_MAX_VERSION_CODE = 2_100_000_000;

/**
 * Whether a connection must satisfy the closed-testing gate before it can release
 * to production. Unknown account metadata is treated as "gated" on purpose: it is
 * far better to warn a user who is exempt than to let one hit a wall mid-release.
 */
export function requiresClosedTesting(
  accountType: 'personal' | 'organization' | null,
  accountCreatedAt: Date | null,
): boolean {
  if (accountType === 'organization') return false;
  if (!accountCreatedAt) return true;
  return accountCreatedAt.getTime() >= PLAY_CLOSED_TESTING_CUTOFF.getTime();
}
