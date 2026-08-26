// Google Play Android Publisher (androidpublisher v3) provider.
//
// Auth is a service-account JWT via `google-auth-library` (already a dependency,
// already externalized in the esbuild bundle) plus plain `fetch` against the REST
// endpoints — deliberately NOT the `googleapis` package, which is ~50 MB for the
// four calls this needs.
//
// TWO API FACTS SHAPE THIS WHOLE FILE:
//
//  1. The API cannot create an app or push a first release. Google:
//     "You can only use this API to make changes to an existing app (that has at
//     least one APK uploaded); thus, you will have to upload at least one APK
//     through the Play Console before you can use this API."
//     → `verifyAppAccess` is how we detect the user finished that manual step.
//
//  2. `edits` is a transaction with brutal concurrency semantics:
//     "if anyone commits an edit or makes changes to an app through the Play
//     Console, all other edits for the app (owned by any user) are invalidated."
//     Because fact (1) FORCES every user into the Play Console, collisions are
//     likely, not theoretical. → `withEditRetry` restarts the whole sequence.

import { JWT } from 'google-auth-library';
import { AppError } from '@vessel/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { StoreTrack } from '../store-publishing.types.js';

const PLAY_API = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
const PLAY_UPLOAD_API = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3';
const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

/** Google recommends ~2 min for the bundle upload specifically. */
const UPLOAD_TIMEOUT_MS = 180_000;
const DEFAULT_TIMEOUT_MS = 30_000;

/** How many times to restart an edit that was invalidated under us. */
const EDIT_RETRY_ATTEMPTS = 3;

/** The fields we require from a service-account JSON key. */
export interface ServiceAccountKey {
  type: string;
  project_id: string;
  client_email: string;
  private_key: string;
}

export interface PlayTrackRelease {
  name?: string;
  versionCodes?: string[];
  status?: 'statusUnspecified' | 'draft' | 'inProgress' | 'halted' | 'completed';
  userFraction?: number;
}

export interface PlayTrack {
  track: string;
  releases?: PlayTrackRelease[];
}

/**
 * Parse and structurally validate a service-account JSON key.
 *
 * A user pasting the WRONG Google JSON (an OAuth client secret, a Firebase config)
 * is the single most likely onboarding mistake, so each missing field is named
 * rather than failing with a generic "invalid JSON".
 */
export function parseServiceAccountKey(raw: string): ServiceAccountKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError(
      'That file is not valid JSON. Upload the service-account key file you downloaded from Google Cloud Console.',
      { code: 'STORE_CREDENTIALS_INVALID', statusCode: 400 },
    );
  }
  // Arrays are objects too, so `typeof` alone lets `[]` through to the `type`
  // check below and produces a confusing 'type "unknown"' message.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('That file is not a service-account key.', {
      code: 'STORE_CREDENTIALS_INVALID',
      statusCode: 400,
    });
  }
  const key = parsed as Partial<ServiceAccountKey>;
  if (key.type !== 'service_account') {
    throw new AppError(
      `That file has type "${String(key.type ?? 'unknown')}", not "service_account". ` +
        `In Google Cloud Console create a Service Account, then add a JSON key to it.`,
      { code: 'STORE_CREDENTIALS_INVALID', statusCode: 400 },
    );
  }
  const missing = (['client_email', 'private_key', 'project_id'] as const).filter(
    (f) => typeof key[f] !== 'string' || !key[f],
  );
  if (missing.length > 0) {
    throw new AppError(`That service-account key is missing: ${missing.join(', ')}.`, {
      code: 'STORE_CREDENTIALS_INVALID',
      statusCode: 400,
    });
  }
  return key as ServiceAccountKey;
}

interface PlayErrorBody {
  error?: { code?: number; message?: string; status?: string; errors?: { reason?: string }[] };
}

export class PlayProvider {
  constructor(
    private readonly key: ServiceAccountKey,
    private readonly log: FastifyBaseLogger,
  ) {}

  private client: JWT | null = null;

  private async accessToken(): Promise<string> {
    this.client ??= new JWT({
      email: this.key.client_email,
      key: this.key.private_key,
      scopes: [PLAY_SCOPE],
    });
    try {
      const { token } = await this.client.getAccessToken();
      if (!token) throw new Error('Google returned no access token');
      return token;
    } catch (err) {
      throw new AppError(
        `Could not authenticate with Google Play using that service account ` +
          `(${err instanceof Error ? err.message : String(err)}). ` +
          `Check the key has not been deleted in Google Cloud Console.`,
        { code: 'STORE_CREDENTIALS_REJECTED', statusCode: 400 },
      );
    }
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────

  private async request<T>(
    path: string,
    init: { method?: string; body?: BodyInit; contentType?: string; timeoutMs?: number } = {},
    base = PLAY_API,
  ): Promise<T> {
    const token = await this.accessToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.contentType ? { 'Content-Type': init.contentType } : {}),
        },
        // Spread rather than assign: under `exactOptionalPropertyTypes`, an
        // explicit `body: undefined` is not the same as an absent `body`.
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new AppError('Google Play did not respond in time. Please retry.', {
          code: 'STORE_PLAY_TIMEOUT',
          statusCode: 504,
        });
      }
      throw new AppError(
        `Could not reach Google Play (${err instanceof Error ? err.message : String(err)})`,
        { code: 'STORE_PLAY_UNREACHABLE', statusCode: 502 },
      );
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!response.ok) throw this.toAppError(response.status, text, path);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new AppError('Google Play returned a malformed response', {
        code: 'STORE_PLAY_BAD_RESPONSE',
        statusCode: 502,
      });
    }
  }

  /**
   * Map a Play error to something a non-technical user can act on. These strings
   * are the difference between a support ticket and a self-serve fix, so each of
   * the common failures gets a named cause and a next step.
   */
  private toAppError(status: number, body: string, path: string): AppError {
    let parsed: PlayErrorBody = {};
    try {
      parsed = JSON.parse(body) as PlayErrorBody;
    } catch {
      /* non-JSON error body — fall through to the generic message */
    }
    const message = parsed.error?.message ?? body.slice(0, 500);
    const reason = parsed.error?.errors?.[0]?.reason ?? '';

    // An edit invalidated by a concurrent Play Console change. Retriable.
    if (
      status === 400 &&
      (/edit.*(not valid|invalid|expired)/i.test(message) || reason === 'editAlreadyCommitted')
    ) {
      return new AppError(message, {
        code: 'STORE_EDIT_INVALIDATED',
        statusCode: 409,
      }) as AppError & { __retriable?: true };
    }

    if (status === 401) {
      return new AppError(
        'Google Play rejected the service-account credentials. Re-upload the key, or check it has not been revoked.',
        { code: 'STORE_CREDENTIALS_REJECTED', statusCode: 400 },
      );
    }

    if (status === 403) {
      // THE most common failure in this product category — FlutterFlow ships a
      // dedicated help article for it. Name the exact fix.
      return new AppError(
        'Google Play denied access to this app. In Play Console → Users and permissions, ' +
          'invite the service-account email and grant it "Release apps to testing tracks" ' +
          `and "Manage store presence" for this app. (Google said: ${message})`,
        { code: 'STORE_PLAY_PERMISSION_DENIED', statusCode: 403 },
      );
    }

    if (status === 404) {
      return new AppError(
        'Google Play does not have an app with this package name yet, or the service ' +
          'account cannot see it. Create the app in Play Console and upload the first ' +
          'release by hand — the API cannot create an app.',
        { code: 'STORE_APP_NOT_FOUND_ON_STORE', statusCode: 404 },
      );
    }

    if (status === 409 || /already.*used|apkUpgradeVersionConflict/i.test(message + reason)) {
      return new AppError(
        `Google Play already has a release with this version code. (${message})`,
        { code: 'STORE_VERSION_CODE_CONFLICT', statusCode: 409 },
      );
    }

    if (status === 429) {
      return new AppError('Google Play rate-limited the request. Please retry shortly.', {
        code: 'STORE_PLAY_RATE_LIMITED',
        statusCode: 429,
      });
    }

    this.log.warn({ status, path, message }, 'play_api_error');
    return new AppError(`Google Play returned an error: ${message}`, {
      code: 'STORE_PLAY_ERROR',
      statusCode: status >= 500 ? 502 : 400,
    });
  }

  // ─── Edit transaction ──────────────────────────────────────────────────────

  private async insertEdit(packageName: string): Promise<string> {
    const edit = await this.request<{ id?: string }>(
      `/applications/${encodeURIComponent(packageName)}/edits`,
      { method: 'POST' },
    );
    if (!edit?.id) throw new Error('Play returned an edit with no id');
    return edit.id;
  }

  private async commitEdit(packageName: string, editId: string): Promise<void> {
    await this.request(
      `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}:commit`,
      { method: 'POST' },
    );
  }

  private async deleteEdit(packageName: string, editId: string): Promise<void> {
    await this.request(
      `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}`,
      { method: 'DELETE' },
    ).catch(() => undefined); // best-effort cleanup; an abandoned edit expires anyway
  }

  /**
   * Run `body` inside a fresh edit, committing on success.
   *
   * Retries the WHOLE sequence when Play invalidates the edit, because a partial
   * retry is meaningless: the edit id is dead and everything staged in it is gone.
   * The upload is repeated too — wasteful, but correct, and the alternative is a
   * failed release the user has to re-drive by hand.
   */
  private async withEditRetry<T>(
    packageName: string,
    body: (editId: string) => Promise<T>,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= EDIT_RETRY_ATTEMPTS; attempt++) {
      const editId = await this.insertEdit(packageName);
      try {
        const result = await body(editId);
        await this.commitEdit(packageName, editId);
        return result;
      } catch (err) {
        lastError = err;
        await this.deleteEdit(packageName, editId);
        const code = (err as AppError | null)?.code;
        const retriable = code === 'STORE_EDIT_INVALIDATED' || code === 'STORE_PLAY_RATE_LIMITED';
        if (!retriable || attempt === EDIT_RETRY_ATTEMPTS) throw err;
        this.log.warn(
          { packageName, attempt, code },
          'play_edit_invalidated_retrying',
        );
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new AppError('Google Play kept invalidating our release. Close the Play Console and retry.', {
          code: 'STORE_EDIT_INVALIDATED',
          statusCode: 409,
        });
  }

  // ─── Public API ────────────────────────────────────────────────────────────

  /**
   * Prove the credentials authenticate at all, WITHOUT touching a specific app.
   * Run at connect time so a bad key is caught at the moment the user pastes it,
   * not three screens later inside a build.
   */
  async verifyCredentials(): Promise<void> {
    await this.accessToken();
  }

  /**
   * Prove the service account can open an edit for this package — i.e. the app
   * exists on Play AND our permissions actually work. This is the check that
   * turns `awaiting_manual` into `verified`; we never take the user's word that
   * they finished the console step.
   */
  async verifyAppAccess(packageName: string): Promise<void> {
    const editId = await this.insertEdit(packageName);
    await this.deleteEdit(packageName, editId);
  }

  /** All tracks with their releases. Used to discover Play's real version ceiling. */
  async listTracks(packageName: string): Promise<PlayTrack[]> {
    const editId = await this.insertEdit(packageName);
    try {
      const result = await this.request<{ tracks?: PlayTrack[] }>(
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}/tracks`,
      );
      return result?.tracks ?? [];
    } finally {
      await this.deleteEdit(packageName, editId);
    }
  }

  /**
   * The highest versionCode Play has ever seen for this app.
   *
   * Load-bearing: the user uploaded release #1 by hand (the API cannot), so Play's
   * history can legitimately contain codes we never issued. Trusting only our own
   * counter makes the first automated release fail with a confusing 403.
   */
  async highestVersionCode(packageName: string): Promise<number> {
    const tracks = await this.listTracks(packageName);
    let highest = 0;
    for (const track of tracks) {
      for (const release of track.releases ?? []) {
        for (const code of release.versionCodes ?? []) {
          const n = parseInt(code, 10);
          if (Number.isFinite(n) && n > highest) highest = n;
        }
      }
    }
    return highest;
  }

  /**
   * Upload an AAB and release it to a track, in one committed edit.
   * Returns the versionCode Play assigned (read from the bundle, not from us).
   */
  async uploadBundleToTrack(params: {
    packageName: string;
    aab: Buffer;
    track: StoreTrack;
    releaseName?: string;
    /** Release notes, en-US. Play shows these to testers. */
    releaseNotes?: string;
  }): Promise<{ versionCode: number }> {
    const { packageName, aab, track } = params;

    return this.withEditRetry(packageName, async (editId) => {
      const bundle = await this.request<{ versionCode?: number }>(
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}/bundles?uploadType=media`,
        {
          method: 'POST',
          // A VIEW over the existing bytes, not `new Uint8Array(aab)` — that
          // copies, and an AAB with all four ABIs runs to tens of megabytes.
          body: new Uint8Array(aab.buffer, aab.byteOffset, aab.byteLength),
          contentType: 'application/octet-stream',
          timeoutMs: UPLOAD_TIMEOUT_MS,
        },
        PLAY_UPLOAD_API,
      );

      const versionCode = bundle?.versionCode;
      if (typeof versionCode !== 'number') {
        throw new AppError('Google Play accepted the bundle but returned no version code', {
          code: 'STORE_PLAY_BAD_RESPONSE',
          statusCode: 502,
        });
      }

      await this.request(
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(track)}`,
        {
          method: 'PUT',
          contentType: 'application/json',
          body: JSON.stringify({
            track,
            releases: [
              {
                versionCodes: [String(versionCode)],
                status: 'completed',
                ...(params.releaseName ? { name: params.releaseName } : {}),
                ...(params.releaseNotes
                  ? { releaseNotes: [{ language: 'en-US', text: params.releaseNotes }] }
                  : {}),
              },
            ],
          }),
        },
      );

      return { versionCode };
    });
  }

  /**
   * Promote an already-uploaded versionCode from one track to another WITHOUT
   * re-uploading. Play supports this natively and it is much cheaper than a
   * rebuild — promotion should never cost a build.
   */
  async promoteToTrack(params: {
    packageName: string;
    versionCode: number;
    track: StoreTrack;
  }): Promise<void> {
    const { packageName, versionCode, track } = params;
    await this.withEditRetry(packageName, async (editId) => {
      await this.request(
        `/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(track)}`,
        {
          method: 'PUT',
          contentType: 'application/json',
          body: JSON.stringify({
            track,
            releases: [{ versionCodes: [String(versionCode)], status: 'completed' }],
          }),
        },
      );
    });
  }

  /**
   * Whether a versionCode is live on a track. The review poller uses this: Play
   * has no "review status" endpoint, so a version appearing on its target track
   * with status `completed` is the observable signal that review finished.
   */
  async isVersionLiveOnTrack(
    packageName: string,
    track: StoreTrack,
    versionCode: number,
  ): Promise<boolean> {
    const tracks = await this.listTracks(packageName);
    const target = tracks.find((t) => t.track === track);
    if (!target) return false;
    return (target.releases ?? []).some(
      (release) =>
        (release.status === 'completed' || release.status === 'inProgress') &&
        (release.versionCodes ?? []).includes(String(versionCode)),
    );
  }

  /** Push the generated listing text. Requires "Manage store presence". */
  async updateListing(params: {
    packageName: string;
    title: string;
    shortDescription: string;
    fullDescription: string;
    language?: string;
  }): Promise<void> {
    const language = params.language ?? 'en-US';
    await this.withEditRetry(params.packageName, async (editId) => {
      await this.request(
        `/applications/${encodeURIComponent(params.packageName)}/edits/${encodeURIComponent(editId)}/listings/${encodeURIComponent(language)}`,
        {
          method: 'PUT',
          contentType: 'application/json',
          body: JSON.stringify({
            language,
            title: params.title,
            shortDescription: params.shortDescription,
            fullDescription: params.fullDescription,
          }),
        },
      );
    });
  }
}
