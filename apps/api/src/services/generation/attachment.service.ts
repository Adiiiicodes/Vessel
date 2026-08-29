// Generation attachment service — upload/validate/store images, resolve them
// for a generation, and stage them into a claimed warm container.
// Mirrors the Figma ingestion/staging pattern (figma.service.ts): a tar of
// buffers pushed via dockerode putArchive at /app, built with the SAME
// buildTarArchive helper figma staging uses.
//
// See BACKEND.md entry 8 / UX-AUDIT P0-7.

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import type { StorageService } from '../sandbox/storage.service.js';
import { resolveSandboxContainer } from '../sandbox/container-launcher.js';
import { buildTarArchive, type TarEntry } from '../figma/figma.service.js';
import { describeImages, type RecordedUsage } from './openrouter.client.js';
import { AttachmentRepository, type AttachmentRecord } from './attachment.repository.js';

/**
 * Cap on images sent to the vision pre-pass — keeps the spec focused + cost
 * bounded. Pinned to MAX_ATTACHMENTS_PER_GENERATION so every attached image
 * gets a transcription, not just the first 4 of a 5-image upload.
 */
const MAX_VISION_IMAGES = 5;

/** Product defaults (roadmap/phase6.md) — confirm with product if these change. */
export const MAX_ATTACHMENTS_PER_GENERATION = 5;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const ALLOWED_ATTACHMENT_CONTENT_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
/** TTL after which an upload never referenced by a generation is GC'd (~24h default). */
export const ATTACHMENT_ORPHAN_TTL_MS =
  (Number(process.env.GENERATION_ATTACHMENT_TTL_HOURS) || 24) * 60 * 60 * 1000;
/**
 * Per-user cap on not-yet-attached uploads. Distinct from the per-generation
 * cap above — this bounds storage abuse from a user who uploads repeatedly
 * without ever starting a generation, ahead of the orphan-TTL GC sweep.
 */
const MAX_PENDING_UPLOADS_PER_USER = 30;

const CONTENT_TYPE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export interface UploadedAttachmentFile {
  contentType: string;
  buffer: Buffer;
}

export interface AttachmentUploadResult {
  id: string;
  url: string;
  content_type: string;
  bytes: number;
}

/**
 * The conversation an upload belongs to (T107).
 *
 * BOTH ids, not just the thread. `GET /attachments/:id` decides who may see the
 * bytes with `hasWorkspaceAccess`, which takes a WORKSPACE — so the workspace is
 * written onto the row at upload time rather than only when a turn consumes it.
 * An image that only becomes serveable once it has been sent is an image the
 * composer cannot show back to the person who just picked it.
 */
export interface AttachmentThreadScope {
  threadId: string;
  workspaceId: string;
}

export class AttachmentService {
  private readonly repo: AttachmentRepository;

  constructor(
    db: Pool,
    private readonly storage: StorageService,
    /** Required only for stageIntoContainer (container putArchive). */
    private readonly docker: Dockerode,
    private readonly log: FastifyBaseLogger,
  ) {
    this.repo = new AttachmentRepository(db);
  }

  getRepository(): AttachmentRepository {
    return this.repo;
  }

  /**
   * Validate + store a batch of uploaded images. Enforces per-request count,
   * per-file size/type, and the per-user pending-upload quota. Throws
   * AppError (4xx) on any violation — nothing is stored if the batch is
   * rejected.
   */
  async upload(
    userId: string,
    files: UploadedAttachmentFile[],
    /** Absent ⇒ the generation composer's unscoped upload, as before. */
    scope?: AttachmentThreadScope,
  ): Promise<AttachmentUploadResult[]> {
    if (files.length === 0) {
      throw new AppError('No files provided', { code: 'ATTACHMENT_EMPTY', statusCode: 400 });
    }
    if (files.length > MAX_ATTACHMENTS_PER_GENERATION) {
      throw new AppError(`At most ${MAX_ATTACHMENTS_PER_GENERATION} images per upload`, {
        code: 'ATTACHMENT_TOO_MANY',
        statusCode: 400,
      });
    }
    for (const file of files) {
      if (!ALLOWED_ATTACHMENT_CONTENT_TYPES.has(file.contentType)) {
        throw new AppError(`Unsupported image type: ${file.contentType}`, {
          code: 'ATTACHMENT_INVALID_TYPE',
          statusCode: 415,
        });
      }
      if (file.buffer.length > MAX_ATTACHMENT_BYTES) {
        throw new AppError(`Image exceeds the ${MAX_ATTACHMENT_BYTES}-byte limit`, {
          code: 'ATTACHMENT_TOO_LARGE',
          statusCode: 413,
        });
      }
    }

    const pending = await this.repo.countPendingForUser(userId);
    if (pending + files.length > MAX_PENDING_UPLOADS_PER_USER) {
      throw new AppError(
        'Too many pending image uploads — start a generation or wait for cleanup',
        { code: 'ATTACHMENT_QUOTA_EXCEEDED', statusCode: 429 },
      );
    }

    const results: AttachmentUploadResult[] = [];
    for (const file of files) {
      const ext = CONTENT_TYPE_EXT[file.contentType] ?? 'bin';
      const key = `attachments/${userId}/${randomUUID()}.${ext}`;
      const { url } = await this.storage.uploadAssetBuffer(key, file.buffer, file.contentType);
      const record = await this.repo.create({
        userId,
        storageKey: key,
        contentType: file.contentType,
        bytes: file.buffer.length,
        ...(scope ? { threadId: scope.threadId, workspaceId: scope.workspaceId } : {}),
      });
      results.push({ id: record.id, url, content_type: record.contentType, bytes: record.bytes });
    }
    return results;
  }

  /**
   * Resolve attachment ids referenced by a stream request. Throws AppError
   * 404 if any id is unknown or belongs to another user (findByIdsForUser is
   * already scoped to userId, so a foreign id simply doesn't come back —
   * indistinguishable from "doesn't exist", which is the point).
   */
  async resolveForGeneration(userId: string, ids: string[]): Promise<AttachmentRecord[]> {
    if (ids.length === 0) return [];
    if (ids.length > MAX_ATTACHMENTS_PER_GENERATION) {
      throw new AppError(`At most ${MAX_ATTACHMENTS_PER_GENERATION} attachments per generation`, {
        code: 'ATTACHMENT_TOO_MANY',
        statusCode: 400,
      });
    }
    const found = await this.repo.findByIdsForUser(ids, userId);
    if (found.length !== ids.length) {
      throw new AppError('One or more attachment ids were not found', {
        code: 'ATTACHMENT_NOT_FOUND',
        statusCode: 404,
      });
    }
    return found;
  }

  /**
   * Resolve attachment ids named by a THREAD TURN.
   *
   * The thread is the scope, not the caller — a turn is taken in a shared
   * conversation, so a teammate must be able to send an image somebody else on
   * the team attached to the same thread. Membership has already been proved by
   * the route before this is reached; what this adds is that an id from ANOTHER
   * thread (or no thread at all) is not found, which is the same 404 a
   * non-existent id gets.
   *
   * Order follows the ids the caller asked for, so the paths staged into the
   * container and the descriptions injected into the prompt line up with what
   * the user picked rather than with row order.
   */
  async resolveForThread(threadId: string, ids: string[]): Promise<AttachmentRecord[]> {
    if (ids.length === 0) return [];
    if (ids.length > MAX_ATTACHMENTS_PER_GENERATION) {
      throw new AppError(`At most ${MAX_ATTACHMENTS_PER_GENERATION} attachments per turn`, {
        code: 'ATTACHMENT_TOO_MANY',
        statusCode: 400,
      });
    }
    const found = await this.repo.findByIdsForThread(ids, threadId);
    if (found.length !== ids.length) {
      throw new AppError('One or more attachment ids were not found', {
        code: 'ATTACHMENT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const byId = new Map(found.map((record) => [record.id, record]));
    return ids.map((id) => byId.get(id)!).filter((record): record is AttachmentRecord => !!record);
  }

  /**
   * Stage resolved attachments into a claimed warm container at
   * /app/.attachments/<id>.<ext> (mirrors /app/.figma/figma-context.json
   * staging) and mark them attached (stops orphan GC). Returns the
   * in-container absolute paths, passed to the engine dispatch. Throws on
   * failure — caller decides whether to degrade (matching the Figma
   * staging contract: the generation must never hard-fail on attachment
   * plumbing more than the caller lets it).
   */
  async stageIntoContainer(
    containerId: string,
    projectId: string,
    generationId: string,
    attachments: AttachmentRecord[],
  ): Promise<string[]> {
    if (attachments.length === 0) return [];

    const entries: TarEntry[] = [{ path: '.attachments' }];
    const paths: string[] = [];
    for (const attachment of attachments) {
      const buffer = await this.storage.downloadAssetBuffer(attachment.storageKey);
      const ext = CONTENT_TYPE_EXT[attachment.contentType] ?? 'bin';
      const relPath = `.attachments/${attachment.id}.${ext}`;
      entries.push({ path: relPath, content: buffer });
      paths.push(`/app/${relPath}`);
    }
    const archive = buildTarArchive(entries);
    const sandbox = await resolveSandboxContainer(this.docker, containerId);
    await sandbox.putArchive(archive, { path: '/app' });

    await this.repo.markAttached(
      attachments.map((a) => a.id),
      projectId,
      generationId,
    );
    this.log.info(
      { containerId, projectId, generationId, count: attachments.length },
      'generation_attachments_staged',
    );
    return paths;
  }

  /**
   * Sibling to stageIntoContainer — ADDITIONALLY stages each attachment's
   * ORIGINAL bytes into one or more servable app directories (e.g.
   * `public/attachments` for a web build, `assets/attachments` for a mobile
   * one), so a prompt like "use this exact logo" can point the model at a real
   * file instead of the vision transcription's regenerated approximation. Pure
   * host-side: same putArchive mechanism as stageIntoContainer (no engine or
   * warm-pool image involvement), and the SAME ownership tradeoff — the tar
   * builder bakes in uid/gid 0 (root), so the files land world-readable
   * (mode 644) but root-owned; /app is sticky with no CAP_CHOWN in the
   * sandbox, so that is the only lever available and it is fine here too: the
   * model only needs to READ these files (reference them from source), never
   * rename/delete them.
   *
   * `targetDirs` are container-absolute directories (e.g.
   * `/app/public/attachments`, `/app/website/public/attachments`,
   * `/app/mobile-app/assets/attachments`) — the caller decides them from the
   * generation's output layout (see `attachmentAssetTargetDir` in
   * pipeline.service.ts). Every attachment is staged into EVERY target dir
   * (a dual build stages into both the web and mobile surfaces). Returns the
   * full list of in-container absolute file paths written, in target-dir then
   * attachment order. Throws on failure — same as stageIntoContainer, the
   * caller decides whether to degrade.
   */
  async stageAttachmentsIntoAssets(
    containerId: string,
    attachments: AttachmentRecord[],
    targetDirs: string[],
  ): Promise<string[]> {
    if (attachments.length === 0 || targetDirs.length === 0) return [];

    const files: Array<{ attachment: AttachmentRecord; buffer: Buffer; ext: string }> = [];
    for (const attachment of attachments) {
      const buffer = await this.storage.downloadAssetBuffer(attachment.storageKey);
      const ext = CONTENT_TYPE_EXT[attachment.contentType] ?? 'bin';
      files.push({ attachment, buffer, ext });
    }

    const entries: TarEntry[] = [];
    const seenDirs = new Set<string>();
    const paths: string[] = [];
    for (const dir of targetDirs) {
      // putArchive extracts relative to /app, so every entry path here is
      // /app-relative — strip the leading /app/ (and any trailing slash).
      const rel = dir.replace(/^\/app\/?/, '').replace(/\/+$/, '');
      if (!rel) continue;
      // Explicit directory entries for every path segment, not just the
      // leaf — `public/` and `assets/` may not exist yet at this point in a
      // fresh generation, and relying on the extractor to auto-vivify parents
      // is the one thing this module never assumes (see buildTarArchive).
      let cur = '';
      for (const segment of rel.split('/')) {
        cur = cur ? `${cur}/${segment}` : segment;
        if (!seenDirs.has(cur)) {
          seenDirs.add(cur);
          entries.push({ path: cur });
        }
      }
      for (const { attachment, buffer, ext } of files) {
        const relPath = `${rel}/${attachment.id}.${ext}`;
        entries.push({ path: relPath, content: buffer });
        paths.push(`/app/${relPath}`);
      }
    }
    if (entries.length === 0) return [];

    const archive = buildTarArchive(entries);
    const sandbox = await resolveSandboxContainer(this.docker, containerId);
    await sandbox.putArchive(archive, { path: '/app' });

    this.log.info(
      { containerId, count: attachments.length, targetDirs },
      'generation_attachments_staged_verbatim',
    );
    return paths;
  }

  /**
   * Image-to-app vision pre-pass: transcribe the attached design image(s) into
   * a text UI spec via a vision-capable model, so the (text-only) codegen model
   * can reconstruct the design. Best-effort — returns null (never throws) on any
   * failure, so a vision hiccup degrades to a normal prompt-only build instead
   * of breaking the generation. Reads the bytes back from storage (same source
   * stageIntoContainer uses) and base64-encodes them into a data URL.
   */
  async describeForGeneration(
    attachments: AttachmentRecord[],
    cfg: {
      apiKey: string;
      model: string;
      timeoutMs: number;
      appUrl: string;
      /**
       * Report this call's tokens and cost to the `llm_call_events` ledger. Absent
       * ⇒ unreported, the pre-existing behaviour — this is the image-to-app vision
       * pre-pass, likely the single most expensive non-engine call a generation
       * makes, and it was invisible to every per-generation cost the product
       * displayed.
       */
      onUsage?: ((usage: RecordedUsage) => void) | undefined;
      /**
       * Override the vision model's framing (T107).
       *
       * The default asks for an image-to-app REBUILD SPEC — every visible
       * string, every token, up to 1,800 tokens — which is what a generation
       * wants and is far too much to paste beside one sentence in a chat turn.
       * The thread-turn pre-pass passes a short one; every existing caller
       * passes nothing and is unchanged.
       */
      systemPrompt?: string | undefined;
      instruction?: string | undefined;
      maxTokens?: number | undefined;
    },
  ): Promise<string | null> {
    if (attachments.length === 0) return null;
    try {
      const images: Array<{ base64: string; contentType: string }> = [];
      for (const attachment of attachments.slice(0, MAX_VISION_IMAGES)) {
        const buffer = await this.storage.downloadAssetBuffer(attachment.storageKey);
        images.push({ base64: buffer.toString('base64'), contentType: attachment.contentType });
      }
      const result = await describeImages({
        images,
        apiKey: cfg.apiKey,
        model: cfg.model,
        timeoutMs: cfg.timeoutMs,
        appUrl: cfg.appUrl,
        log: this.log,
        onUsage: cfg.onUsage,
        ...(cfg.systemPrompt ? { systemPrompt: cfg.systemPrompt } : {}),
        ...(cfg.instruction ? { instruction: cfg.instruction } : {}),
        ...(cfg.maxTokens ? { maxTokens: cfg.maxTokens } : {}),
      });
      this.log.info(
        { count: images.length, chars: result.text.length, cost_usd: result.costUsd ?? 0 },
        'generation_attachments_described',
      );
      return result.text;
    } catch (err) {
      this.log.warn({ err }, 'generation_attachment_describe_failed');
      return null;
    }
  }
}
