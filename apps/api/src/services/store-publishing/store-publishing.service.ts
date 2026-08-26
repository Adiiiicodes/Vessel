// Store publishing orchestration.
//
// Publishes a generated Expo app to Google Play under the USER'S OWN developer
// account. The shape of this service is dictated by one API fact:
//
//   "You can only use this API to make changes to an existing app (that has at
//    least one APK uploaded); thus, you will have to upload at least one APK
//    through the Play Console before you can use this API."
//
// So there is no "publish" button that works on day one. There is a SETUP phase
// (we build a signed AAB, the user creates the app in Play Console and uploads it
// once, we verify) and then a PUBLISH phase (fully automated, forever). FlutterFlow
// — the most mature product in this category — landed on exactly the same split.
//
// Trigger model matches the APK lane: in-process fire-and-forget, durable status
// in `store_submissions`, live log tailed through Redis. No new queue infra.

import type Dockerode from 'dockerode';
import type { Container } from 'dockerode';
import { PassThrough } from 'node:stream';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import { VolumeService } from '../sandbox/volume.service.js';
import { MaintenanceRepository } from '../maintenance/maintenance.repository.js';
import { buildBackendUrl } from '../../utils/preview-url.util.js';
import type { ApkStorage } from '../apk/apk-storage.js';
import { StorePublishingRepository } from './store-publishing.repository.js';
import { KeystoreService } from './signing/keystore.service.js';
import { PreSubmissionAuditService } from './audit/pre-submission-audit.service.js';
import { PlayProvider, parseServiceAccountKey } from './providers/play.provider.js';
import { decryptString, encryptString } from './utils/secret-box.js';
import { extractFileFromContainer, withTimeout } from './utils/container-file.util.js';
import { ensureBuilderImage } from './utils/builder-image.util.js';
import { buildListingDraft, renderPrivacyPolicy } from './listing/listing-generator.js';
import {
  PLAY_MAX_VERSION_CODE,
  requiresClosedTesting,
  type AuditReport,
  type StoreAppDto,
  type StoreAppRow,
  type StoreConnectionDto,
  type StoreConnectionRow,
  type StoreListingRow,
  type StorePlatform,
  type StorePrecondition,
  type StorePublishingConfig,
  type StoreStatusDto,
  type StoreSubmissionDto,
  type StoreSubmissionRow,
  type StoreSubmitStartDto,
  type StoreTrack,
} from './store-publishing.types.js';

const LOG_KEY_PREFIX = 'store-log:';
const LOG_LIST_MAX = 3000;
const LOG_TTL_SECONDS = 86_400;

/** Owner-scoped subset of the projects row this service needs. */
interface OwnedProject {
  id: string;
  platform: 'web' | 'mobile' | null;
  engine: 'anton' | 'dax' | 'both' | null;
  status: string;
  title: string | null;
  summary: string | null;
}

export class StorePublishingService {
  private readonly volumes: VolumeService;
  private readonly keystores: KeystoreService;
  private readonly audit: PreSubmissionAuditService;
  private readonly maintenance: MaintenanceRepository;
  private readonly logPartials = new Map<string, string>();

  constructor(
    private readonly docker: Dockerode,
    private readonly storage: ApkStorage,
    private readonly repo: StorePublishingRepository,
    private readonly db: Pool,
    private readonly redis: Redis,
    private readonly config: StorePublishingConfig,
    private readonly log: FastifyBaseLogger,
  ) {
    this.volumes = new VolumeService(this.docker, this.log);
    this.keystores = new KeystoreService(
      this.docker,
      this.config.builderImage,
      this.config.signingEncryptionKey,
      this.log,
    );
    this.audit = new PreSubmissionAuditService(this.docker, this.config.builderImage, this.log);
    this.maintenance = new MaintenanceRepository(this.db);
  }

  // ─── Connections ───────────────────────────────────────────────────────────

  /**
   * Store the user's Play service-account key after proving it authenticates.
   *
   * Validating here rather than at first use is deliberate: a bad or wrong-shaped
   * key is the single most common onboarding mistake in this product category
   * (FlutterFlow ships a dedicated help article for the 403 it produces), and a
   * failure three screens later inside a build is far harder to diagnose.
   */
  async connect(
    userId: string,
    platform: StorePlatform,
    credentialsJson: string,
  ): Promise<StoreConnectionDto> {
    this.assertEnabled();
    this.assertPlayOnly(platform);

    const key = parseServiceAccountKey(credentialsJson);
    const provider = new PlayProvider(key, this.log);
    await provider.verifyCredentials();

    const row = await this.repo.upsertConnection({
      userId,
      platform,
      credentialsEncrypted: encryptString(
        credentialsJson,
        this.config.credentialsEncryptionKey,
        'store credentials',
      ),
      accountEmail: key.client_email,
      accountType: null,
      accountCreatedAt: null,
    });
    this.log.info({ userId, platform }, 'store_connection_saved');
    return this.toConnectionDto(row, platform);
  }

  /**
   * Record the developer-account facts we cannot discover through the API.
   *
   * Play's API exposes no way to read an account's type or creation date, but both
   * decide whether the 12-testers-for-14-days closed-testing gate applies. Asking
   * the user is the only option; getting it wrong only ever changes a warning.
   */
  async setAccountDetails(
    userId: string,
    platform: StorePlatform,
    details: { accountType: 'personal' | 'organization'; accountCreatedAt: string | null },
  ): Promise<StoreConnectionDto> {
    this.assertEnabled();
    const existing = await this.repo.findConnection(userId, platform);
    if (!existing) throw this.notConnected();

    const row = await this.repo.upsertConnection({
      userId,
      platform,
      credentialsEncrypted: existing.credentials_encrypted,
      accountEmail: existing.account_email,
      accountType: details.accountType,
      accountCreatedAt: details.accountCreatedAt ? new Date(details.accountCreatedAt) : null,
    });
    return this.toConnectionDto(row, platform);
  }

  async getConnection(userId: string, platform: StorePlatform): Promise<StoreConnectionDto> {
    const row = await this.repo.findConnection(userId, platform);
    return this.toConnectionDto(row, platform);
  }

  async disconnect(userId: string, platform: StorePlatform): Promise<void> {
    await this.repo.deleteConnection(userId, platform);
    this.log.info({ userId, platform }, 'store_connection_removed');
  }

  // ─── Per-project setup ─────────────────────────────────────────────────────

  /**
   * Reserve the app's store identity and mint its permanent upload keystore.
   *
   * The package name is written once and frozen: Play treats a changed
   * applicationId as an entirely different app, and package names are globally
   * unique and permanent across the whole store — unpublishing never frees one.
   */
  async setupApp(
    projectId: string,
    userId: string,
    platform: StorePlatform,
    options: { packageName?: string } = {},
  ): Promise<StoreAppDto> {
    this.assertEnabled();
    this.assertPlayOnly(platform);

    const project = await this.getOwnedProject(projectId, userId);
    this.assertMobileAndReady(project);

    const connection = await this.repo.findConnection(userId, platform);
    if (!connection) throw this.notConnected();

    // RESUMABLE, not create-once. The row is written before the keystore is
    // minted (the keystore needs the row's id), so a failure in between — a
    // missing builder image, a Docker hiccup — would otherwise leave an app that
    // reports itself "configured" but can never be signed, with no way back
    // through the UI. Re-running setup therefore repairs whatever is missing
    // rather than short-circuiting on the row's existence.
    const existing = await this.repo.findApp(projectId, platform);

    const app =
      existing ??
      (await this.repo.createApp({
        projectId,
        userId,
        platform,
        // Frozen here forever: Play treats a changed applicationId as a
        // different app, and names are globally unique and permanent.
        packageName: options.packageName?.trim()
          ? normalizePackageName(options.packageName.trim())
          : defaultPackageName(projectId),
      }));

    if (existing && options.packageName?.trim()) {
      const requested = normalizePackageName(options.packageName.trim());
      if (requested !== existing.package_name) {
        throw new AppError(
          `This app is already registered as "${existing.package_name}". A package name ` +
            'cannot be changed once it is set — Google treats a different name as a ' +
            'different app.',
          { code: 'STORE_PACKAGE_NAME_FROZEN', statusCode: 409 },
        );
      }
    }

    // Mint the keystore before the first build, not during it: a build that
    // discovered it could not sign would waste 20+ minutes of Gradle first.
    if (!app.upload_keystore_encrypted || !app.upload_keystore_password_encrypted) {
      const keystore = await this.keystores.generate({
        appName: project.title ?? 'App',
        organization: 'MicroDolphin',
      });
      await this.repo.setKeystore(
        app.id,
        keystore.keystoreEncrypted,
        keystore.passwordEncrypted,
        keystore.keyAlias,
      );
    }

    // Only advance the state once a signing key actually exists.
    if (app.setup_state === 'not_started') {
      await this.repo.setSetupState(app.id, 'awaiting_manual');
    }

    // Seed a listing draft so the user edits rather than starts from nothing.
    // upsertListing COALESCEs, so re-running never clobbers the user's edits.
    await this.repo.upsertListing(app.id, {
      ...buildListingDraft({
        title: project.title,
        summary: project.summary,
        projectId,
      }),
      privacy_policy_url: this.privacyPolicyUrl(projectId),
    });

    this.log.info(
      { projectId, packageName: app.package_name, resumed: existing !== null },
      'store_app_setup',
    );
    const refreshed = await this.repo.findApp(projectId, platform);
    return this.toAppDto(refreshed ?? app, platform);
  }

  /**
   * Check whether the user finished the manual Play Console step.
   *
   * We never take their word for it. Opening (and immediately discarding) an edit
   * proves BOTH that the app exists on Play AND that our service account's
   * permissions actually work — catching a mis-granted permission now rather than
   * inside a build.
   */
  async verifySetup(
    projectId: string,
    userId: string,
    platform: StorePlatform,
  ): Promise<StoreAppDto> {
    this.assertEnabled();
    this.assertPlayOnly(platform);
    await this.getOwnedProject(projectId, userId);

    const { app, provider, connection } = await this.resolvePublishContext(
      projectId,
      userId,
      platform,
    );

    try {
      await provider.verifyAppAccess(app.package_name);
    } catch (err) {
      // Only a CREDENTIAL problem invalidates the connection. A 404 here is the
      // expected, normal state while the user has not finished creating the app
      // in Play Console — flagging their account as broken for that would send
      // them off fixing something that was never wrong.
      const code = (err as AppError | null)?.code;
      if (code === 'STORE_CREDENTIALS_REJECTED' || code === 'STORE_PLAY_PERMISSION_DENIED') {
        await this.repo
          .markConnectionInvalid(connection.id, err instanceof Error ? err.message : String(err))
          .catch(() => undefined);
      }
      throw err;
    }

    await this.repo.markConnectionVerified(connection.id);
    await this.repo.setSetupState(app.id, 'verified');

    // Adopt Play's version ceiling immediately. The user's manual first upload
    // consumed at least one versionCode we never issued; not learning it here
    // makes the first automated release fail with a confusing 403.
    const highest = await provider.highestVersionCode(app.package_name).catch(() => 0);
    if (highest > 0) {
      await this.repo.setLastVersion(app.id, highest, app.last_version_name ?? '1.0.0');
    }

    this.log.info({ projectId, packageName: app.package_name, highest }, 'store_app_verified');
    const refreshed = await this.repo.findApp(projectId, platform);
    return this.toAppDto(refreshed ?? app, platform);
  }

  // ─── Status ────────────────────────────────────────────────────────────────

  async getStatus(
    projectId: string,
    userId: string,
    platform: StorePlatform,
  ): Promise<StoreStatusDto> {
    await this.getOwnedProject(projectId, userId);

    const connection = await this.repo.findConnection(userId, platform);
    const app = await this.repo.findApp(projectId, platform);
    const submission = app ? await this.repo.getLatestSubmission(app.id) : null;

    return {
      connection: this.toConnectionDto(connection, platform),
      app: this.toAppDto(app, platform),
      latestSubmission: this.toSubmissionDto(submission),
      preconditions: await this.preconditions(projectId, connection, app),
    };
  }

  /**
   * Everything that must be true before Publish is clickable. Returned rather
   * than thrown so the UI can show the whole checklist at once instead of
   * revealing one blocker per attempt.
   */
  private async preconditions(
    projectId: string,
    connection: StoreConnectionRow | null,
    app: StoreAppRow | null,
  ): Promise<StorePrecondition[]> {
    const maintained = await this.maintenance
      .findActiveByProjectId(projectId)
      .then((row) => row !== null)
      .catch(() => false);

    return [
      {
        code: 'connected',
        satisfied: connection?.status === 'active',
        message: 'Connect your Google Play developer account.',
      },
      {
        code: 'app_setup',
        satisfied: app?.setup_state === 'verified',
        message:
          'Create the app in Play Console and upload the first release by hand — ' +
          'the Play API cannot create an app.',
      },
      {
        code: 'maintenance_active',
        satisfied: maintained,
        message:
          'Turn on app maintenance. A published app needs its backend to stay up; ' +
          "if it goes down, Google penalises YOUR developer account, not ours.",
      },
    ];
  }

  // ─── Listing ───────────────────────────────────────────────────────────────

  async getListing(
    projectId: string,
    userId: string,
    platform: StorePlatform,
  ): Promise<StoreListingRow | null> {
    await this.getOwnedProject(projectId, userId);
    const app = await this.repo.findApp(projectId, platform);
    if (!app) throw this.appNotSetUp();
    return this.repo.findListing(app.id);
  }

  async saveListing(
    projectId: string,
    userId: string,
    platform: StorePlatform,
    listing: {
      title?: string;
      shortDescription?: string;
      fullDescription?: string;
      contactEmail?: string;
      category?: string;
      iconKey?: string;
      featureGraphicKey?: string;
      screenshotKeys?: string[];
    },
  ): Promise<StoreListingRow> {
    this.assertEnabled();
    await this.getOwnedProject(projectId, userId);
    const app = await this.repo.findApp(projectId, platform);
    if (!app) throw this.appNotSetUp();

    return this.repo.upsertListing(app.id, {
      title: listing.title ?? null,
      short_description: listing.shortDescription ?? null,
      full_description: listing.fullDescription ?? null,
      contact_email: listing.contactEmail ?? null,
      category: listing.category ?? null,
      icon_key: listing.iconKey ?? null,
      feature_graphic_key: listing.featureGraphicKey ?? null,
      screenshot_keys: listing.screenshotKeys,
      privacy_policy_url: this.privacyPolicyUrl(projectId),
    });
  }

  /** Render the hosted privacy policy for a project. Served unauthenticated. */
  async renderPrivacyPolicy(projectId: string): Promise<string> {
    const { rows } = await this.db.query<{ title: string | null; created_at: Date }>(
      `SELECT title, created_at FROM projects WHERE id = $1`,
      [projectId],
    );
    const project = rows[0];
    if (!project) {
      throw new AppError('Not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
    const app = await this.repo.findApp(projectId, 'play');
    const listing = app ? await this.repo.findListing(app.id) : null;
    const hasBackend = await this.hasCompanionBackend(projectId);

    return renderPrivacyPolicy({
      appName: listing?.title ?? project.title ?? 'This app',
      contactEmail: listing?.contact_email ?? null,
      collectsAccountData: hasBackend,
      storesUserContent: hasBackend,
      updatedAt: new Date(),
    });
  }

  // ─── Audit ─────────────────────────────────────────────────────────────────

  async runAudit(
    projectId: string,
    userId: string,
    platform: StorePlatform,
  ): Promise<AuditReport> {
    this.assertEnabled();
    await this.getOwnedProject(projectId, userId);
    const app = await this.repo.findApp(projectId, platform);
    if (!app) throw this.appNotSetUp();

    const listing = await this.repo.findListing(app.id);
    const others = await this.repo.findOtherPublishedListings(app.id);
    return this.audit.run({
      projectId,
      listing,
      backendUrl: await this.productionBackendUrl(projectId),
      otherListings: others,
    });
  }

  // ─── Submission ────────────────────────────────────────────────────────────

  /**
   * Build a signed AAB and release it to a track.
   *
   * Default track is `internal`, never production: production requires the 12x14
   * closed-testing gate anyway, so defaulting there would manufacture confusing
   * failures. Promotion is a separate, explicit act (`promote`). Every mature
   * platform in this category makes the same choice.
   */
  async submit(
    projectId: string,
    userId: string,
    platform: StorePlatform,
    options: { track?: StoreTrack } = {},
  ): Promise<StoreSubmitStartDto> {
    this.assertEnabled();
    this.assertPlayOnly(platform);

    const project = await this.getOwnedProject(projectId, userId);
    this.assertMobileAndReady(project);

    const { app, connection } = await this.resolvePublishContext(projectId, userId, platform);
    if (app.setup_state !== 'verified') {
      throw new AppError(
        'Finish setting this app up on Google Play first — create it in Play Console, ' +
          'upload the first release by hand, then verify.',
        { code: 'STORE_SETUP_INCOMPLETE', statusCode: 409 },
      );
    }

    // Publishing an app whose backend can reap is how a user loses their own
    // developer account standing. Hard precondition, not a warning.
    const maintained = await this.maintenance.findActiveByProjectId(projectId);
    if (!maintained) {
      throw new AppError(
        'Turn on app maintenance before publishing. A published app needs a backend that ' +
          "stays up — if it goes down, Google penalises your developer account, not ours.",
        { code: 'STORE_MAINTENANCE_REQUIRED', statusCode: 409 },
      );
    }

    const track = options.track ?? 'internal';
    if (track === 'production') {
      const gated = requiresClosedTesting(connection.account_type, connection.account_created_at);
      if (gated) {
        throw new AppError(
          'Google requires 12 testers for 14 consecutive days on a closed test before a new ' +
            'personal developer account can release to production. Release to a testing track ' +
            'first, then promote once Google grants production access.',
          { code: 'STORE_CLOSED_TESTING_REQUIRED', statusCode: 409 },
        );
      }
    }

    const active = await this.repo.countActiveSubmissions();
    if (active >= this.config.maxConcurrent) {
      throw new AppError('The publishing queue is full, try again shortly', {
        code: 'STORE_QUEUE_BUSY',
        statusCode: 429,
      });
    }

    const submission = await this.repo.createSubmission({
      storeAppId: app.id,
      projectId,
      userId,
      track,
      authorizedBy: userId,
    });

    void this.runSubmission(submission.id, app.id, projectId, userId, track).catch(
      (err: unknown) => {
        this.log.error({ err, projectId, submissionId: submission.id }, 'store_submission_unhandled');
      },
    );

    return { submissionId: submission.id, status: 'queued' };
  }

  /**
   * Promote an already-uploaded release between tracks. Play supports this
   * natively without a re-upload, so a promotion must never cost a rebuild.
   */
  async promote(
    projectId: string,
    userId: string,
    platform: StorePlatform,
    track: StoreTrack,
  ): Promise<StoreSubmissionDto> {
    this.assertEnabled();
    this.assertPlayOnly(platform);
    await this.getOwnedProject(projectId, userId);

    const { app, provider, connection } = await this.resolvePublishContext(
      projectId,
      userId,
      platform,
    );

    if (track === 'production' && requiresClosedTesting(connection.account_type, connection.account_created_at)) {
      throw new AppError(
        'Google has not granted this developer account production access yet — it needs ' +
          '12 testers on a closed test for 14 consecutive days first.',
        { code: 'STORE_CLOSED_TESTING_REQUIRED', statusCode: 409 },
      );
    }

    const latest = await this.repo.getLatestSubmission(app.id);
    if (!latest?.version_code || (latest.status !== 'in_review' && latest.status !== 'live')) {
      throw new AppError('There is no released version to promote yet', {
        code: 'STORE_NOTHING_TO_PROMOTE',
        statusCode: 409,
      });
    }

    await provider.promoteToTrack({
      packageName: app.package_name,
      versionCode: latest.version_code,
      track,
    });

    const promoted = await this.repo.createSubmission({
      storeAppId: app.id,
      projectId,
      userId,
      track,
      authorizedBy: userId,
    });
    await this.repo.setSubmissionArtifact(
      promoted.id,
      latest.artifact_key ?? '',
      latest.size_bytes ? Number(latest.size_bytes) : 0,
      latest.version_code,
      latest.version_name ?? '',
    );
    await this.repo.markSubmitted(promoted.id);

    this.log.info(
      { projectId, track, versionCode: latest.version_code },
      'store_release_promoted',
    );
    const row = await this.repo.getSubmissionById(promoted.id);
    return this.toSubmissionDto(row);
  }

  async listSubmissions(
    projectId: string,
    userId: string,
    platform: StorePlatform,
  ): Promise<StoreSubmissionDto[]> {
    await this.getOwnedProject(projectId, userId);
    const app = await this.repo.findApp(projectId, platform);
    if (!app) return [];
    const rows = await this.repo.listSubmissions(app.id);
    return rows.map((r) => this.toSubmissionDto(r));
  }

  async getLogs(
    projectId: string,
    userId: string,
    platform: StorePlatform,
  ): Promise<{ submissionId: string | null; lines: string[] }> {
    await this.getOwnedProject(projectId, userId);
    const app = await this.repo.findApp(projectId, platform);
    if (!app) return { submissionId: null, lines: [] };
    const submission = await this.repo.getLatestSubmission(app.id);
    if (!submission) return { submissionId: null, lines: [] };
    const lines = await this.redis.lrange(`${LOG_KEY_PREFIX}${submission.id}`, 0, -1);
    return { submissionId: submission.id, lines };
  }

  // ─── Submission execution ──────────────────────────────────────────────────

  /**
   * The heavy async body: audit → build → upload → mark in review. Never throws
   * to its caller (submit runs it detached); every failure funnels to markFailed.
   */
  private async runSubmission(
    submissionId: string,
    storeAppId: string,
    projectId: string,
    userId: string,
    track: StoreTrack,
  ): Promise<void> {
    let container: Container | null = null;
    try {
      const app = await this.repo.findAppById(storeAppId);
      if (!app) throw new Error('store app disappeared mid-submission');

      // 1. Audit — blocking findings stop the release before it costs a build.
      await this.repo.setSubmissionStatus(submissionId, 'auditing');
      await this.appendLog(submissionId, 'Running pre-submission checks…');
      const listing = await this.repo.findListing(storeAppId);
      const report = await this.audit.run({
        projectId,
        listing,
        backendUrl: await this.productionBackendUrl(projectId),
        otherListings: await this.repo.findOtherPublishedListings(storeAppId),
      });
      await this.repo.setAuditReport(submissionId, report);
      if (!report.passed) {
        const blocking = report.findings.filter((f) => f.severity === 'blocking');
        await this.appendLog(
          submissionId,
          `Pre-submission checks failed: ${blocking.map((f) => f.message).join(' ')}`,
        );
        throw new AppError(
          `Pre-submission checks found ${blocking.length} blocking issue(s). ` +
            `Fix them and try again.`,
          { code: 'STORE_AUDIT_FAILED', statusCode: 422 },
        );
      }
      await this.appendLog(submissionId, 'Pre-submission checks passed.');

      // 2. Version. max(ours, Play's) + 1 — see nextVersionCode.
      const provider = await this.providerForUser(userId, 'play');
      const versionCode = await this.nextVersionCode(app, provider);
      const versionName = deriveVersionName(app.last_version_name, versionCode);
      await this.appendLog(
        submissionId,
        `Building version ${versionName} (versionCode ${versionCode})…`,
      );

      // 3. Build the signed AAB.
      await this.repo.setSubmissionStatus(submissionId, 'building');
      const { aab, container: buildContainer } = await this.buildAab({
        submissionId,
        projectId,
        app,
        versionCode,
        versionName,
      });
      container = buildContainer;

      const artifactKey = `aab/${userId}/${projectId}/${submissionId}.aab`;
      const { sizeBytes } = await this.storage.uploadApkBuffer(
        artifactKey,
        aab,
        'application/octet-stream',
      );
      await this.repo.setSubmissionArtifact(
        submissionId,
        artifactKey,
        sizeBytes,
        versionCode,
        versionName,
      );
      await this.appendLog(submissionId, `Built ${formatBytes(sizeBytes)}. Uploading to Google Play…`);

      // 4. Upload + release.
      await this.repo.setSubmissionStatus(submissionId, 'uploading');
      const uploaded = await provider.uploadBundleToTrack({
        packageName: app.package_name,
        aab,
        track,
        releaseName: versionName,
      });

      // Play assigns the authoritative versionCode from the bundle itself; trust
      // it over ours in case the injection was overridden by a dynamic app.config.
      await this.repo.setLastVersion(app.id, uploaded.versionCode, versionName);

      // Push the listing text too — best-effort. A listing failure must not fail
      // a release that already reached Play, or the user is left with a shipped
      // build recorded as failed.
      if (listing?.title && listing.short_description && listing.full_description) {
        await provider
          .updateListing({
            packageName: app.package_name,
            title: listing.title,
            shortDescription: listing.short_description,
            fullDescription: listing.full_description,
          })
          .catch((err: unknown) => {
            this.log.warn({ err, projectId }, 'store_listing_update_failed');
            void this.appendLog(
              submissionId,
              'Uploaded, but the store listing text could not be updated. You can edit it in Play Console.',
            );
          });
      }

      await this.repo.markSubmitted(submissionId);
      await this.appendLog(
        submissionId,
        `Released to the ${track} track as version ${versionName}. Google review can take up to 7 days.`,
      );
      this.log.info(
        { projectId, submissionId, track, versionCode: uploaded.versionCode },
        'store_submission_uploaded',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error({ err, submissionId, projectId }, 'store_submission_failed');
      await this.appendLog(submissionId, `Failed: ${msg}`);
      await this.repo.markFailed(submissionId, msg).catch(() => undefined);
    } finally {
      this.logPartials.delete(submissionId);
      if (container) await container.remove({ force: true }).catch(() => undefined);
    }
  }

  /**
   * The next safe versionCode.
   *
   * max(our counter, Play's real ceiling) + 1. Reading Play matters because the
   * user uploaded release #1 by hand — the API cannot create an app — so Play's
   * history legitimately contains codes we never issued. Trusting only our own
   * counter makes the first automated release fail with a 403
   * apkUpgradeVersionConflict that reads like a bug.
   */
  private async nextVersionCode(app: StoreAppRow, provider: PlayProvider): Promise<number> {
    const remote = await provider.highestVersionCode(app.package_name).catch((err: unknown) => {
      // A read failure must not block a release; our own counter is a safe floor.
      this.log.warn({ err, packageName: app.package_name }, 'store_version_probe_failed');
      return 0;
    });
    const next = Math.max(app.last_version_code, remote) + 1;
    if (next > PLAY_MAX_VERSION_CODE) {
      throw new AppError('This app has reached the maximum Play version code', {
        code: 'STORE_VERSION_CODE_EXHAUSTED',
        statusCode: 409,
      });
    }
    return next;
  }

  /** Run the builder container in AAB mode and return the bundle bytes. */
  private async buildAab(params: {
    submissionId: string;
    projectId: string;
    app: StoreAppRow;
    versionCode: number;
    versionName: string;
  }): Promise<{ aab: Buffer; container: Container }> {
    const { submissionId, projectId, app, versionCode, versionName } = params;

    if (!app.upload_keystore_encrypted || !app.upload_keystore_password_encrypted) {
      throw new AppError('This app has no signing key. Re-run store setup.', {
        code: 'STORE_KEYSTORE_MISSING',
        statusCode: 500,
      });
    }
    const keystoreB64 = decryptString(
      app.upload_keystore_encrypted,
      this.config.signingEncryptionKey,
      'signing keystore',
    );
    const keystorePassword = decryptString(
      app.upload_keystore_password_encrypted,
      this.config.signingEncryptionKey,
      'signing keystore',
    );

    await ensureBuilderImage(this.docker, this.config.builderImage, this.log);
    const sourceVolume = await this.volumes.ensureProjectVolume(projectId);
    const gradleVolume = await this.ensureVolume(this.config.gradleCacheVolume);
    const backendUrl = await this.productionBackendUrl(projectId);

    const container = await this.docker.createContainer({
      Image: this.config.builderImage,
      Tty: false,
      Env: [
        `PROJECT_ID=${projectId}`,
        'BUILD_FORMAT=aab',
        `STORE_KEYSTORE_B64=${keystoreB64}`,
        `STORE_KEYSTORE_PASSWORD=${keystorePassword}`,
        `STORE_KEY_ALIAS=${app.key_alias}`,
        `STORE_PACKAGE_NAME=${app.package_name}`,
        `STORE_VERSION_CODE=${versionCode}`,
        `STORE_VERSION_NAME=${versionName}`,
        `STORE_TARGET_SDK=${this.config.targetSdkVersion}`,
        ...(backendUrl ? [`EXPO_PUBLIC_API_URL=${backendUrl}`] : []),
      ],
      Labels: {
        'microdolphin.store_submission_id': submissionId,
        'microdolphin.project_id': projectId,
        'microdolphin.kind': 'store-build',
      },
      HostConfig: {
        Binds: [`${sourceVolume}:/src:ro`, `${gradleVolume}:/gradle-cache`],
        Memory: this.config.builderMemoryMb * 1024 * 1024,
        AutoRemove: false,
        RestartPolicy: { Name: 'no' },
      },
    });
    await this.repo.setSubmissionContainerId(submissionId, container.id);

    await container.start();
    void this.streamLogsToRedis(container, submissionId);

    const result = (await withTimeout(
      container.wait(),
      this.config.buildTimeoutMs,
      'store-aab-build',
    )) as { StatusCode?: number };

    if ((result.StatusCode ?? -1) !== 0) {
      const tail = await this.collectTail(container).catch(() => '');
      throw new AppError(
        `The Android build failed (exit ${result.StatusCode ?? -1})` + (tail ? `: ${tail}` : ''),
        { code: 'STORE_BUILD_FAILED', statusCode: 500 },
      );
    }

    const aab = await extractFileFromContainer(container, '/out/app.aab');
    return { aab, container };
  }

  // ─── Review polling ────────────────────────────────────────────────────────

  /**
   * Reconcile in-review submissions against Play.
   *
   * Play exposes no "review status" endpoint, so the observable signal is the
   * version appearing on its target track. Runs on a scheduler, not a request:
   * review takes days, and no user is going to sit on a polling page for that.
   */
  async pollInReviewSubmissions(): Promise<void> {
    if (!this.config.enabled) return;
    const pending = await this.repo.findSubmissionsInReview().catch(() => []);
    for (const submission of pending) {
      try {
        const app = await this.repo.findAppById(submission.store_app_id);
        if (!app) continue;
        const provider = await this.providerForUser(submission.user_id, app.platform);
        const live = await provider.isVersionLiveOnTrack(
          app.package_name,
          submission.track,
          submission.version_code ?? 0,
        );
        if (live) {
          await this.repo.markLive(submission.id);
          this.log.info({ submissionId: submission.id }, 'store_submission_live');
        }
      } catch (err) {
        // A single unreachable account must not stall the whole sweep.
        this.log.warn({ err, submissionId: submission.id }, 'store_submission_poll_failed');
      }
    }
  }

  /**
   * Fail submissions stranded by a server restart (the fire-and-forget runner
   * never resumes across one). Mirrors ApkBuildService.reconcileStuckBuilds.
   */
  async reconcileStuckSubmissions(): Promise<void> {
    const rows = await this.repo.findActiveSubmissions().catch(() => [] as StoreSubmissionRow[]);
    for (const row of rows) {
      let running = false;
      if (row.container_id) {
        try {
          const info = await this.docker.getContainer(row.container_id).inspect();
          running = info.State?.Running === true;
        } catch {
          running = false;
        }
      }
      if (!running) {
        await this.repo
          .markFailed(row.id, 'Publishing was interrupted (the server restarted); please retry')
          .catch(() => undefined);
        this.log.warn({ submissionId: row.id }, 'store_submission_reconciled_failed');
      }
    }
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private assertEnabled(): void {
    if (!this.config.enabled) {
      throw new AppError('Store publishing is disabled', {
        code: 'STORE_PUBLISHING_DISABLED',
        statusCode: 403,
      });
    }
  }

  /** v1 is Play-only; the Apple lane is a separate provider, not a flag. */
  private assertPlayOnly(platform: StorePlatform): void {
    if (platform !== 'play') {
      throw new AppError('App Store publishing is not available yet', {
        code: 'STORE_PLATFORM_UNSUPPORTED',
        statusCode: 501,
      });
    }
  }

  private notConnected(): AppError {
    return new AppError('Connect your Google Play developer account first', {
      code: 'STORE_NOT_CONNECTED',
      statusCode: 409,
    });
  }

  private appNotSetUp(): AppError {
    return new AppError('This project has not been set up for the store yet', {
      code: 'STORE_APP_NOT_SET_UP',
      statusCode: 409,
    });
  }

  private async providerForUser(userId: string, platform: StorePlatform): Promise<PlayProvider> {
    const connection = await this.repo.findConnection(userId, platform);
    if (!connection) throw this.notConnected();
    const json = decryptString(
      connection.credentials_encrypted,
      this.config.credentialsEncryptionKey,
      'store credentials',
    );
    return new PlayProvider(parseServiceAccountKey(json), this.log);
  }

  private async resolvePublishContext(
    projectId: string,
    userId: string,
    platform: StorePlatform,
  ): Promise<{ app: StoreAppRow; provider: PlayProvider; connection: StoreConnectionRow }> {
    const connection = await this.repo.findConnection(userId, platform);
    if (!connection) throw this.notConnected();
    const app = await this.repo.findApp(projectId, platform);
    if (!app) throw this.appNotSetUp();
    const json = decryptString(
      connection.credentials_encrypted,
      this.config.credentialsEncryptionKey,
      'store credentials',
    );
    return { app, provider: new PlayProvider(parseServiceAccountKey(json), this.log), connection };
  }

  /** Does this project have a companion backend whose uptime we must guarantee? */
  private async hasCompanionBackend(projectId: string): Promise<boolean> {
    const { rows } = await this.db.query<{ backend_port: number | null }>(
      `SELECT backend_port FROM project_containers
        WHERE project_id = $1 AND status <> 'destroyed'
        ORDER BY created_at DESC LIMIT 1`,
      [projectId],
    );
    return rows[0]?.backend_port != null;
  }

  /**
   * The URL a PUBLISHED app should call.
   *
   * Prefers the stable production suffix over the preview one. The preview
   * subdomain routes to an ephemeral sandbox held up by an idle TTL — fine for a
   * sideloaded APK, wrong for a store listing that must work months from now.
   */
  private async productionBackendUrl(projectId: string): Promise<string | null> {
    if (!(await this.hasCompanionBackend(projectId))) return null;
    const suffix = this.config.prodHostSuffix || this.config.previewHostSuffix;
    if (!suffix) return null;
    return buildBackendUrl(projectId, 0, {
      hostSuffix: suffix,
      publicScheme: this.config.prodScheme,
      previewBaseUrl: '',
      previewHost: 'localhost',
    });
  }

  /**
   * The hosted privacy-policy URL handed to Play.
   *
   * Built from this API's OWN public origin — not the preview wildcard, which
   * routes to per-project sandbox containers and would 404. Play requires a live,
   * publicly reachable, non-PDF URL with no login wall, so this must be a real
   * address that resolves from anywhere; when no public origin is configured
   * (local dev) we return null and the audit blocks the release rather than
   * shipping a dead link.
   */
  private privacyPolicyUrl(projectId: string): string | null {
    if (!this.config.publicApiUrl) return null;
    return `${this.config.publicApiUrl}/store/p/${projectId}/privacy`;
  }

  private async ensureVolume(name: string): Promise<string> {
    try {
      await this.docker.getVolume(name).inspect();
    } catch {
      await this.docker
        .createVolume({ Name: name, Labels: { 'microdolphin.kind': 'apk-gradle-cache' } })
        .catch(() => undefined);
    }
    return name;
  }

  /** Owner-scoped project fetch. 404 (not 403) so ids can't be probed. */
  private async getOwnedProject(projectId: string, userId: string): Promise<OwnedProject> {
    const { rows } = await this.db.query<OwnedProject>(
      `SELECT id, platform, engine, status, title, summary
         FROM projects WHERE id = $1 AND user_id = $2`,
      [projectId, userId],
    );
    const row = rows[0];
    if (!row) {
      throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
    return row;
  }

  private assertMobileAndReady(project: OwnedProject): void {
    const isMobile =
      project.platform === 'mobile' ||
      (project.platform === null && (project.engine === 'dax' || project.engine === 'both'));
    if (!isMobile) {
      throw new AppError('Only mobile projects can be published to an app store', {
        code: 'STORE_NOT_MOBILE_PROJECT',
        statusCode: 400,
      });
    }
    if (project.status !== 'ready' && project.status !== 'ready_with_warnings') {
      throw new AppError('This project is not finished building yet', {
        code: 'STORE_PROJECT_NOT_READY',
        statusCode: 400,
      });
    }
  }

  // ─── DTO mapping ───────────────────────────────────────────────────────────

  private toConnectionDto(
    row: StoreConnectionRow | null,
    platform: StorePlatform,
  ): StoreConnectionDto {
    if (!row) {
      return {
        connected: false,
        platform,
        status: null,
        accountEmail: null,
        accountType: null,
        closedTestingRequired: false,
        lastError: null,
        lastVerifiedAt: null,
      };
    }
    return {
      connected: true,
      platform: row.platform,
      status: row.status,
      accountEmail: row.account_email,
      accountType: row.account_type,
      closedTestingRequired: requiresClosedTesting(row.account_type, row.account_created_at),
      lastError: row.last_error,
      lastVerifiedAt: toIso(row.last_verified_at),
    };
  }

  private toAppDto(row: StoreAppRow | null, platform: StorePlatform): StoreAppDto {
    if (!row) {
      return {
        configured: false,
        platform,
        packageName: null,
        setupState: 'not_started',
        lastVersionCode: 0,
        lastVersionName: null,
      };
    }
    return {
      configured: true,
      platform: row.platform,
      packageName: row.package_name,
      setupState: row.setup_state,
      lastVersionCode: row.last_version_code,
      lastVersionName: row.last_version_name,
    };
  }

  private toSubmissionDto(row: StoreSubmissionRow | null): StoreSubmissionDto {
    if (!row) {
      return {
        submissionId: null,
        status: 'idle',
        track: null,
        versionCode: null,
        versionName: null,
        sizeBytes: null,
        error: null,
        rejectionReason: null,
        auditReport: null,
        updatedAt: null,
      };
    }
    return {
      submissionId: row.id,
      status: row.status,
      track: row.track,
      versionCode: row.version_code,
      versionName: row.version_name,
      sizeBytes: row.size_bytes != null ? Number(row.size_bytes) : null,
      error: row.error,
      rejectionReason: row.rejection_reason,
      auditReport: row.audit_report,
      updatedAt: toIso(row.finished_at ?? row.submitted_at ?? row.started_at ?? row.created_at),
    };
  }

  // ─── Logging ───────────────────────────────────────────────────────────────

  private async streamLogsToRedis(container: Container, submissionId: string): Promise<void> {
    try {
      const stream = (await container.logs({
        follow: true,
        stdout: true,
        stderr: true,
      })) as unknown as NodeJS.ReadableStream;

      const out = new PassThrough();
      const err = new PassThrough();
      const onData = (chunk: Buffer): void => {
        void this.appendLog(submissionId, chunk.toString('utf8'));
      };
      out.on('data', onData);
      err.on('data', onData);

      const modem = container.modem as {
        demuxStream: (
          s: NodeJS.ReadableStream,
          o: NodeJS.WritableStream,
          e: NodeJS.WritableStream,
        ) => void;
      };
      modem.demuxStream(stream, out, err);

      await new Promise<void>((resolve) => {
        const done = (): void => resolve();
        stream.on('end', done);
        stream.on('close', done);
        stream.on('error', done);
      });
      const leftover = this.logPartials.get(submissionId);
      if (leftover) await this.pushLines(submissionId, [leftover]).catch(() => undefined);
    } catch (e) {
      this.log.warn({ err: e, submissionId }, 'store_log_stream_failed');
    }
  }

  private async appendLog(submissionId: string, text: string): Promise<void> {
    const buf = (this.logPartials.get(submissionId) ?? '') + text;
    const parts = buf.split('\n');
    this.logPartials.set(submissionId, parts.pop() ?? '');
    const lines = parts.map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
    if (lines.length === 0) return;
    await this.pushLines(submissionId, lines).catch(() => undefined);
  }

  private async pushLines(submissionId: string, lines: string[]): Promise<void> {
    const key = `${LOG_KEY_PREFIX}${submissionId}`;
    const pipeline = this.redis.pipeline();
    for (const line of lines) pipeline.rpush(key, line.slice(0, 4000));
    pipeline.ltrim(key, -LOG_LIST_MAX, -1);
    pipeline.expire(key, LOG_TTL_SECONDS);
    await pipeline.exec();
  }

  private async collectTail(container: Container): Promise<string> {
    const buf = (await container.logs({
      stdout: true,
      stderr: true,
      follow: false,
      tail: 40,
    })) as unknown as Buffer;
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
    return (
      text
        // Keeps TAB/LF/CR while stripping other non-printable bytes from raw
        // docker multiplexed log frames.
        // eslint-disable-next-line no-control-regex
        .replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-12)
        .join(' | ')
        .slice(0, 800)
    );
  }
}

// ─── Pure helpers (exported for tests) ───────────────────────────────────────

/** The default package name: deterministic, high-entropy, collision-resistant. */
export function defaultPackageName(projectId: string): string {
  const hex = projectId.replace(/[^a-f0-9]/gi, '').slice(0, 16).toLowerCase();
  return `app.astra.p${hex || '0000000000000000'}`;
}

/**
 * Coerce a user-supplied package name into something Play accepts: at least two
 * dot-separated segments, each starting with a letter, `[a-zA-Z0-9_]` only.
 * Throws rather than silently mangling — this value can never be changed later.
 */
export function normalizePackageName(input: string): string {
  const cleaned = input.trim().toLowerCase();
  const segments = cleaned.split('.').filter(Boolean);
  if (segments.length < 2) {
    throw new AppError(
      'A package name needs at least two parts, like com.yourcompany.yourapp',
      { code: 'STORE_PACKAGE_NAME_INVALID', statusCode: 400 },
    );
  }
  for (const segment of segments) {
    if (!/^[a-z][a-z0-9_]*$/.test(segment)) {
      throw new AppError(
        `"${segment}" is not a valid package-name part — each part must start with a ` +
          'letter and contain only letters, numbers, and underscores.',
        { code: 'STORE_PACKAGE_NAME_INVALID', statusCode: 400 },
      );
    }
  }
  return segments.join('.');
}

/**
 * A user-facing version string for a versionCode.
 *
 * Bumps the patch component of the previous name when it parses, otherwise falls
 * back to `1.0.<code>`. versionName is display-only — Play enforces nothing on it
 * — so readability beats cleverness here.
 */
export function deriveVersionName(previous: string | null, versionCode: number): string {
  if (previous) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(previous.trim());
    if (match) {
      const [, major, minor, patch] = match as unknown as [string, string, string, string];
      return `${major}.${minor}.${parseInt(patch, 10) + 1}`;
    }
  }
  return `1.0.${versionCode}`;
}

function toIso(value: Date | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
