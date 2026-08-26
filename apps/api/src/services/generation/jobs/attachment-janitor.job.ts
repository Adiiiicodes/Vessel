// Generation-attachment janitor — sweeps `generation_attachments` rows never
// referenced by a generation (generation_id IS NULL) past the orphan TTL,
// deleting both the S3 object and the DB row. Mirrors the projects janitor
// (src/services/project/jobs/janitor.job.ts) pattern: last-resort cleanup for
// uploads a user abandoned mid-composer (never submitted, or submitted a
// DIFFERENT prompt without the attachment).
//
// Wired from the scheduler plugin — see scheduler.ts.

import type { FastifyBaseLogger } from 'fastify';
import type { AttachmentRepository } from '../attachment.repository.js';
import type { StorageService } from '../../sandbox/storage.service.js';

export class AttachmentJanitor {
  constructor(
    private readonly repo: AttachmentRepository,
    private readonly storage: StorageService,
    private readonly log: FastifyBaseLogger,
    private readonly ttlMs: number,
  ) {}

  async runOnce(): Promise<void> {
    let orphans;
    try {
      orphans = await this.repo.findExpiredOrphans(this.ttlMs);
    } catch (err) {
      this.log.error({ err }, 'attachment_janitor_query_failed');
      return;
    }
    if (orphans.length === 0) return;

    this.log.info(
      { count: orphans.length, ttlMs: this.ttlMs },
      'attachment_janitor_sweeping_orphans',
    );

    // Best-effort S3 delete per row, but ALWAYS drop the DB row regardless of
    // whether the S3 delete succeeded — an occasional leaked S3 object is
    // cheap and can be swept by a bucket lifecycle rule, whereas a row that
    // can never be deleted (e.g. the key was already gone) would wedge every
    // future sweep on the same rows forever.
    const idsToDelete: string[] = [];
    for (const attachment of orphans) {
      try {
        await this.storage.deleteArtifact(attachment.storageKey);
      } catch (err) {
        this.log.warn(
          { err, id: attachment.id, key: attachment.storageKey },
          'attachment_janitor_s3_delete_failed',
        );
      }
      idsToDelete.push(attachment.id);
    }

    try {
      await this.repo.deleteByIds(idsToDelete);
      this.log.info({ count: idsToDelete.length }, 'attachment_janitor_swept');
    } catch (err) {
      this.log.error({ err }, 'attachment_janitor_db_delete_failed');
    }
  }
}
