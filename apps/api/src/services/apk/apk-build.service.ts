// APK build orchestration service.
//
// Launches the dedicated Android-SDK build worker (image `config.image`) as an
// ephemeral, TRUSTED container per build — same Dockerode mechanics as
// VolumeService's helper, but with full egress (default bridge network, no
// gVisor/cap-drop) because Gradle must reach Google Maven / Maven Central / npm.
// The project SOURCE reaches the worker by bind-mounting the always-current
// per-project volume `md-proj-<id>` read-only at /src (the same volume the
// generation/refine dehydrate writes). The worker writes the finished apk to
// /out/app.apk; we `getArchive` it out, upload to the active object store, and
// hand the FE a presigned URL.
//
// Trigger model: direct in-process fire-and-forget launch (no new queue infra) —
// matches the existing architecture. Status is durable in `apk_builds`; live
// build output is tailed via the Redis list `apk-log:<buildId>`.

import type Dockerode from 'dockerode';
import type { Container } from 'dockerode';
import { PassThrough, type Readable } from 'node:stream';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import { VolumeService } from '../sandbox/volume.service.js';
import { buildBackendUrl } from '../../utils/preview-url.util.js';
import { ApkStorage } from './apk-storage.js';
import { ApkBuildRepository } from './apk-build.repository.js';
import type {
  ApkBuildConfig,
  ApkBuildRow,
  ApkBuildStartDto,
  ApkBuildStateDto,
} from './apk-build.types.js';

/** Owner-scoped subset of the projects row this service needs. */
interface OwnedProject {
  platform: 'web' | 'mobile' | null;
  engine: 'web' | 'mobile' | 'both' | null;
  status: string;
  title: string | null;
  artifact_url: string | null;
}

const LOG_KEY_PREFIX = 'apk-log:';
const LOG_LIST_MAX = 3000; // keep the last N lines per build
const LOG_TTL_SECONDS = 86_400; // 24h — logs outlive the build for post-mortems

/**
 * Bound a docker await so a wedged daemon call (a hijacked stream that never
 * ends, a wait() that hangs) fails fast and loud instead of hanging a build
 * forever. Mirrors VolumeService.withTimeout.
 */
async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`apk step "${label}" timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class ApkBuildService {
  private readonly volumes: VolumeService;
  /** Per-build carry buffer for partial (newline-less) log chunks. */
  private readonly logPartials = new Map<string, string>();
  /** Guards ensureBuilderImage so a burst of starts pulls at most once. */
  private builderImageReady = false;

  constructor(
    private readonly docker: Dockerode,
    private readonly storage: ApkStorage,
    private readonly repo: ApkBuildRepository,
    private readonly db: Pool,
    private readonly redis: Redis,
    private readonly config: ApkBuildConfig,
    private readonly log: FastifyBaseLogger,
  ) {
    this.volumes = new VolumeService(this.docker, this.log);
  }

  // ─── Public API (called by routes) ─────────────────────────────────────────

  /**
   * Start a build. Validates the project is an owned, mobile, generated project;
   * enforces the global concurrency cap and per-project single-active-build
   * invariant; then kicks the heavy build in the background and returns
   * immediately with the queued build id.
   */
  async startBuild(projectId: string, userId: string): Promise<ApkBuildStartDto> {
    if (!this.config.enabled) {
      throw new AppError('APK builds are disabled', {
        code: 'APK_BUILD_DISABLED',
        statusCode: 403,
      });
    }

    const project = await this.getOwnedProject(projectId, userId);

    if (!this.isMobile(project)) {
      throw new AppError('APK builds are only available for mobile projects', {
        code: 'APK_NOT_MOBILE_PROJECT',
        statusCode: 400,
      });
    }
    if (project.status !== 'ready' && project.status !== 'ready_with_warnings') {
      throw new AppError('Project is not ready to build', {
        code: 'APK_PROJECT_NOT_READY',
        statusCode: 400,
      });
    }

    // Global cap — best-effort (a race between two starts can momentarily exceed
    // it; the per-project unique index still prevents two builds for one project).
    const active = await this.repo.countActive();
    if (active >= this.config.maxConcurrent) {
      throw new AppError('The build queue is full, try again shortly', {
        code: 'APK_BUILD_BUSY',
        statusCode: 429,
      });
    }

    const build = await this.repo.createBuild(projectId, userId); // 409 if one active

    // Fire-and-forget: the FE polls GET /projects/:id/apk for progress.
    void this.runBuild(build.id, projectId, userId).catch((err: unknown) => {
      this.log.error({ err, projectId, buildId: build.id }, 'apk_run_build_unhandled');
    });

    return { buildId: build.id, status: 'queued' };
  }

  /** Latest build state for a project (owner-scoped). `idle` when none exists. */
  async getStatus(projectId: string, userId: string): Promise<ApkBuildStateDto> {
    await this.getOwnedProject(projectId, userId); // ownership 404
    const build = await this.repo.getLatestForProject(projectId);
    if (!build) {
      return { buildId: null, status: 'idle', sizeBytes: null, error: null, updatedAt: null };
    }
    return {
      buildId: build.id,
      status: build.status,
      sizeBytes: build.size_bytes != null ? Number(build.size_bytes) : null,
      error: build.error,
      updatedAt: this.rowUpdatedAt(build),
    };
  }

  /**
   * Stream the latest READY build's .apk from the object store. 404 until one is
   * ready. The route pipes this through the authenticated API rather than handing
   * the browser a presigned object-store URL — a MinIO presigned URL embeds the
   * loopback MINIO_ENDPOINT and is unreachable from a remote browser.
   */
  async getDownloadFile(
    projectId: string,
    userId: string,
  ): Promise<{ body: Readable; contentLength: number | null; filename: string }> {
    const project = await this.getOwnedProject(projectId, userId);
    const build = await this.repo.getLatestForProject(projectId);
    if (!build || build.status !== 'ready' || !build.apk_key) {
      throw new AppError('No APK is ready for download', {
        code: 'APK_NOT_READY',
        statusCode: 404,
      });
    }
    const { body, contentLength } = await this.storage.getApkStream(build.apk_key);
    const safeName =
      (project.title ?? 'app').replace(/[^a-z0-9_\-. ]/gi, '-').trim() || 'app';
    return {
      body,
      contentLength:
        contentLength ?? (build.size_bytes != null ? Number(build.size_bytes) : null),
      filename: `${safeName}.apk`,
    };
  }

  /** Tail the live build log for a project's latest build (owner-scoped). */
  async getLogs(
    projectId: string,
    userId: string,
  ): Promise<{ buildId: string | null; lines: string[] }> {
    await this.getOwnedProject(projectId, userId);
    const build = await this.repo.getLatestForProject(projectId);
    if (!build) return { buildId: null, lines: [] };
    const lines = await this.redis.lrange(`${LOG_KEY_PREFIX}${build.id}`, 0, -1);
    return { buildId: build.id, lines };
  }

  /**
   * Fail any builds stranded in an active state (e.g. a server restart killed
   * the in-process runner mid-build). Intended to be called once on boot.
   * Best-effort: it inspects the recorded container, and if it is gone or no
   * longer running, marks the build failed so the FE stops polling forever.
   */
  async reconcileStuckBuilds(): Promise<void> {
    const builds = await this.repo.findActiveBuilds().catch(() => [] as ApkBuildRow[]);
    for (const b of builds) {
      let running = false;
      if (b.container_id) {
        try {
          const info = await this.docker.getContainer(b.container_id).inspect();
          running = info.State?.Running === true;
        } catch {
          running = false; // container gone
        }
      }
      if (!running) {
        await this.repo
          .markFailed(b.id, 'Build interrupted (server restarted); please retry')
          .catch(() => undefined);
        this.log.warn({ buildId: b.id, projectId: b.project_id }, 'apk_build_reconciled_failed');
      }
    }
  }

  // ─── Build execution ───────────────────────────────────────────────────────

  /**
   * The heavy async body. Every failure path funnels to markFailed; the builder
   * container is always removed in finally. Never throws to its caller (startBuild
   * runs it detached).
   */
  private async runBuild(buildId: string, projectId: string, userId: string): Promise<void> {
    let container: Container | null = null;
    try {
      await this.repo.setBuilding(buildId);
      await this.ensureBuilderImage();

      // Source transport: the per-project volume (always current — re-dehydrated
      // after every generation/refine) bind-mounted read-only. ensureProjectVolume
      // is idempotent and returns the canonical name `md-proj-<id>`.
      const sourceVolume = await this.volumes.ensureProjectVolume(projectId);
      const gradleVolume = await this.ensureVolume(this.config.gradleCacheVolume);

      // Bake the app's companion-backend URL into the APK. Metro inlines
      // EXPO_PUBLIC_* at bundle time, so setting it in the builder's env makes the
      // installed app call the OPEN `api-<projectId>` backend subdomain from a real
      // phone — no preview token needed. Only when a public suffix is configured
      // (prod); a local build has no reachable subdomain, so nothing is baked (a
      // frontend-only app never reads it either, so it's harmless when present).
      const backendApiUrl = this.config.backendUrlHostSuffix
        ? buildBackendUrl(projectId, 0, {
            hostSuffix: this.config.backendUrlHostSuffix,
            publicScheme: this.config.backendUrlScheme,
            previewBaseUrl: '',
            previewHost: 'localhost',
          })
        : '';
      const env = [
        `PROJECT_ID=${projectId}`,
        `APK_VARIANT=${this.config.variant}`,
        ...(backendApiUrl ? [`EXPO_PUBLIC_API_URL=${backendApiUrl}`] : []),
        ...(this.config.expoToken ? [`EXPO_TOKEN=${this.config.expoToken}`] : []),
      ];

      // Plain, TRUSTED create-options — NOT the hardened ContainerLauncher.
      // No NetworkMode → Docker default bridge = full egress for Maven/npm.
      container = await this.docker.createContainer({
        Image: this.config.image,
        Tty: false,
        Env: env,
        Labels: {
          'microdolphin.apk_build_id': buildId,
          'microdolphin.project_id': projectId,
          'microdolphin.kind': 'apk-build',
        },
        HostConfig: {
          Binds: [`${sourceVolume}:/src:ro`, `${gradleVolume}:/gradle-cache`],
          Memory: this.config.memoryMb * 1024 * 1024,
          AutoRemove: false,
          RestartPolicy: { Name: 'no' },
        },
      });
      await this.repo.setContainerId(buildId, container.id);

      await container.start();
      this.log.info({ buildId, projectId, containerId: container.id }, 'apk_build_started');

      // Tail combined stdout+stderr into the Redis log list (fire-and-forget).
      void this.streamLogsToRedis(container, buildId);

      const result = (await withTimeout(
        container.wait(),
        this.config.timeoutMs,
        'apk-build',
      )) as { StatusCode?: number };
      const exitCode = result.StatusCode ?? -1;

      if (exitCode !== 0) {
        const tail = await this.collectTail(container).catch(() => '');
        throw new AppError(
          `Build failed (exit ${exitCode})` + (tail ? `: ${tail}` : ''),
          { code: 'APK_BUILD_FAILED', statusCode: 500 },
        );
      }

      await this.repo.setUploading(buildId);
      const apk = await this.extractApk(container);
      const key = `apk/${userId}/${projectId}/${buildId}.apk`;
      const { sizeBytes } = await this.storage.uploadApkBuffer(key, apk);
      await this.repo.markReady(buildId, key, sizeBytes);
      this.log.info({ buildId, projectId, key, sizeBytes }, 'apk_build_ready');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error({ err, buildId, projectId }, 'apk_build_failed');
      await this.repo.markFailed(buildId, msg).catch(() => undefined);
    } finally {
      this.logPartials.delete(buildId);
      if (container) {
        await container.remove({ force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * getArchive /out/app.apk and strip the single POSIX tar entry's 512-byte
   * header to recover the raw apk bytes — identical to
   * ContainerService.extractWorkspace's tar-header strip.
   */
  private async extractApk(container: Container): Promise<Buffer> {
    const tarStream = (await withTimeout(
      container.getArchive({ path: '/out/app.apk' }),
      120_000,
      'getArchive apk',
    )) as unknown as NodeJS.ReadableStream;

    const chunks: Uint8Array[] = [];
    await new Promise<void>((resolve, reject) => {
      tarStream.on('data', (c: Uint8Array) => chunks.push(c));
      tarStream.on('end', resolve);
      tarStream.on('error', reject);
    });
    const tarBuf = Buffer.concat(chunks);
    if (tarBuf.length < 512) {
      throw new Error('apk archive is truncated (no tar header)');
    }
    // POSIX tar: size at offset 124, 12-byte null-padded octal; content at 512.
    const sizeOctal = tarBuf.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim();
    const size = parseInt(sizeOctal, 8);
    if (!Number.isFinite(size) || size <= 0 || 512 + size > tarBuf.length) {
      throw new Error(`apk archive has an invalid size header (${sizeOctal || 'empty'})`);
    }
    return tarBuf.subarray(512, 512 + size);
  }

  /**
   * Demux the container's follow log stream and push each completed line to the
   * Redis list `apk-log:<buildId>`, capped + TTL'd. Best-effort — a log tail
   * failure must never fail the build.
   */
  private async streamLogsToRedis(container: Container, buildId: string): Promise<void> {
    try {
      const stream = (await container.logs({
        follow: true,
        stdout: true,
        stderr: true,
      })) as unknown as NodeJS.ReadableStream;

      const out = new PassThrough();
      const err = new PassThrough();
      const onData = (chunk: Buffer): void => {
        void this.appendLog(buildId, chunk.toString('utf8'));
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
      // Flush any trailing partial line.
      const leftover = this.logPartials.get(buildId);
      if (leftover) await this.pushLines(buildId, [leftover]).catch(() => undefined);
    } catch (e) {
      this.log.warn({ err: e, buildId }, 'apk_log_stream_failed');
    }
  }

  /** Split an incoming chunk into complete lines and push them to Redis. */
  private async appendLog(buildId: string, text: string): Promise<void> {
    const buf = (this.logPartials.get(buildId) ?? '') + text;
    const parts = buf.split('\n');
    this.logPartials.set(buildId, parts.pop() ?? '');
    const lines = parts.map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
    if (lines.length === 0) return;
    await this.pushLines(buildId, lines).catch(() => undefined);
  }

  private async pushLines(buildId: string, lines: string[]): Promise<void> {
    const key = `${LOG_KEY_PREFIX}${buildId}`;
    const pipeline = this.redis.pipeline();
    for (const line of lines) pipeline.rpush(key, line.slice(0, 4000));
    pipeline.ltrim(key, -LOG_LIST_MAX, -1);
    pipeline.expire(key, LOG_TTL_SECONDS);
    await pipeline.exec();
  }

  /** Drain a finished container's last log lines for the failure message. */
  private async collectTail(container: Container): Promise<string> {
    const buf = (await container.logs({
      stdout: true,
      stderr: true,
      follow: false,
      tail: 40,
    })) as unknown as Buffer;
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
    // Strip 8-byte docker multiplex frame headers heuristically + collapse noise.
    return text
      // Intentionally keeps TAB/LF/CR (\x09\x0a\x0d) while stripping other
      // non-printable bytes from raw docker multiplexed log frames.
      // eslint-disable-next-line no-control-regex
      .replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-12)
      .join(' | ')
      .slice(0, 800);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  /**
   * Ensure the builder image is present locally; pull on first miss. The image is
   * typically pre-built on the host (not in a registry), so a pull failure yields
   * an actionable "pre-build microdolphin/apk-builder" error rather than an
   * opaque createContainer 404. Mirrors VolumeService.ensureHelperImage.
   */
  private async ensureBuilderImage(): Promise<void> {
    if (this.builderImageReady) return;
    try {
      await this.docker.getImage(this.config.image).inspect();
      this.builderImageReady = true;
      return;
    } catch {
      // not present — try to pull
    }
    try {
      const stream = await this.docker.pull(this.config.image);
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          this.docker.modem.followProgress(stream, (e: Error | null) =>
            e ? reject(e) : resolve(),
          );
        }),
        600_000,
        'pull apk-builder',
      );
      this.builderImageReady = true;
      this.log.info({ image: this.config.image }, 'apk_builder_image_pulled');
    } catch (err) {
      throw new AppError(
        `APK builder image "${this.config.image}" is missing and could not be pulled ` +
          `(${err instanceof Error ? err.message : String(err)}). ` +
          `Pre-build it on the worker host: \`bash apk-build-worker/build.sh\`.`,
        { code: 'APK_BUILDER_IMAGE_MISSING', statusCode: 503 },
      );
    }
  }

  /** Create a named volume if absent (idempotent); returns the name. */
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
      `SELECT platform, engine, status, title, artifact_url
         FROM projects WHERE id = $1 AND user_id = $2`,
      [projectId, userId],
    );
    const row = rows[0];
    if (!row) {
      throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
    return row;
  }

  /**
   * Mobile detection mirrors the FE `isMobileProject`: explicit platform wins;
   * legacy rows (platform null) fall back to the engine (dax/both = mobile).
   */
  private isMobile(project: OwnedProject): boolean {
    if (project.platform === 'mobile') return true;
    if (project.platform === 'web') return false;
    return project.engine === 'mobile' || project.engine === 'both';
  }

  /** Best transition timestamp for the FE (finished > started > created). */
  private rowUpdatedAt(build: ApkBuildRow): string {
    const d = build.finished_at ?? build.started_at ?? build.created_at;
    return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
  }
}
