// The admin API's business layer: gate, resolve, validate, act, audit.
//
// EVERY call passes the same gate, in this order (IMPLEMENTATION-PLAN §4):
//   1. identity            — a platform access token or a scoped admin token;
//   2. ownership           — ProjectsRepository.findByIdForUser ⇒ 404, NEVER 403,
//                            so project ids cannot be probed;
//   3. plan entitlement    — `has_admin_panel` ⇒ 403 PLAN_FEATURE_REQUIRED;
//   4. provisioning        — no manifest / no `md_admin` ⇒ 404, so the panel says
//                            "this app has no panel" instead of rendering broken.
// The feature flag is enforced one level up, at registration: with it off the
// routes do not exist at all.
//
// It reaches the app's own database through the seam the Database tab already
// uses — NeonDsnResolver (lookup only, never provisions) + PgPoolManager (small,
// timeout-bounded, cached pools) — so no new connection path or secret appears.
//
// Content edits cost ZERO credits. There is no deductCreditsForAction here, by
// design: only a future AI Edit Assistant would bill.

import type { FastifyBaseLogger } from 'fastify';
import type { Pool } from 'pg';
import { AppError } from '@vessel/shared';
import { NeonDsnResolver, type NeonConfig } from '../dbviewer/neon-dsn.resolver.js';
import { PgPoolManager } from '../dbviewer/pg-pool.manager.js';
import { ProjectsRepository } from '../project/project.repository.js';
import type { PlanFeatures } from '../billing/plan-features.js';
import { adminSqlFromPool } from './admin-sql.js';
import {
  AdminContentRepository,
  isNotProvisionedError,
  type ContentStateDto,
  type ContentVersionDto,
  type FieldChange,
} from './admin-content.repository.js';
import { CAP, capabilitiesForPlan, requiredCapabilityForField } from './entitlement.js';
import { manifestFieldIndex, type AppManifest, type ContentDoc } from './site-content.js';

/** Bound one save request. The panel sends only dirty fields. */
export const MAX_CHANGES_PER_SAVE = 500;
/** Hard ceiling on a stored value, independent of the manifest's advisory limit. */
export const MAX_FIELD_LENGTH = 20_000;
export const MAX_PUBLISH_LABEL_LENGTH = 200;

export interface AdminProjectDto {
  id: string;
  name: string;
  url: string | null;
}

export interface AdminContext {
  userId: string;
  projectId: string;
  project: AdminProjectDto;
  plan: PlanFeatures;
  capabilities: string[];
}

export interface AdminPanelDeps {
  db: Pool;
  neon: NeonConfig;
  preview: { hostSuffix: string; publicScheme: string };
  planFeatures: { forUser(userId: string): Promise<PlanFeatures> };
  log: FastifyBaseLogger;
}

function validationError(message: string, details?: Record<string, unknown>): AppError {
  return new AppError(message, {
    code: 'VALIDATION_FAILED',
    statusCode: 400,
    ...(details ? { details } : {}),
  });
}

function notFound(message = 'Project not found'): AppError {
  return new AppError(message, { code: 'NOT_FOUND', statusCode: 404 });
}

export interface PublishPropagationCheck {
  /** true when the live pointer the panel just published now reads back as live. */
  verified: boolean;
  liveVersion: number | null;
}

/**
 * The comparison `verifyPublishPropagated` runs — pulled out as a pure function
 * so the "did the write we just committed actually take" logic is unit
 * testable with no database at all.
 */
export function checkPublishPropagation(published: number, liveVersion: number | null): PublishPropagationCheck {
  return { verified: liveVersion === published, liveVersion };
}

export class AdminPanelService {
  private readonly projects: ProjectsRepository;
  private readonly resolver: NeonDsnResolver;
  private readonly pools: PgPoolManager;

  constructor(private readonly deps: AdminPanelDeps) {
    this.projects = new ProjectsRepository(deps.db);
    this.resolver = new NeonDsnResolver(deps.neon, deps.log);
    this.pools = new PgPoolManager(deps.log);
  }

  async close(): Promise<void> {
    await this.pools.closeAll();
  }

  // ── Gate ───────────────────────────────────────────────────────────────────

  /**
   * Ownership + entitlement for one project. 404 for a project the caller does
   * not own (never 403 — that would confirm the id exists); 403 only for a plan
   * that genuinely lacks the feature.
   */
  async authorize(projectId: string, userId: string): Promise<AdminContext> {
    const project = await this.projects.findByIdForUser(projectId, userId);
    if (!project) throw notFound();

    const plan = await this.deps.planFeatures.forUser(userId);
    if (!plan.features.has_admin_panel) {
      throw new AppError('The admin panel is not available on your plan', {
        code: 'PLAN_FEATURE_REQUIRED',
        statusCode: 403,
        details: { feature: 'has_admin_panel', tier: plan.tier },
      });
    }

    const suffix = this.deps.preview.hostSuffix.trim();
    // The same lookup-only resolver `guard()` uses below — never throws (see its
    // own header), so this can run unconditionally without a try/catch. This is
    // the ONE live check `db.manage` needs: see entitlement.ts's header for why
    // it can't be a pure function of the plan alone.
    const hasDatabase = (await this.resolver.resolve(projectId)) !== null;
    return {
      userId,
      projectId,
      project: {
        id: project.id,
        name: project.title,
        // The app's own preview URL when this deployment serves one. Never the
        // admin host, and null rather than a guess.
        url: suffix ? `${this.deps.preview.publicScheme || 'https'}://${project.id}${suffix}/` : null,
      },
      plan,
      capabilities: capabilitiesForPlan(plan, hasDatabase),
    };
  }

  /**
   * Whether this project was actually generated WITH an admin panel — i.e.
   * `provisionAdminContent()` wrote a manifest row during generation (gate step 4
   * above). This is the check `authorize()` deliberately does NOT make: ownership
   * and plan entitlement are the button's gate, but "does this project even have a
   * panel" is a separate question two callers need answered explicitly —
   * `GET .../admin/entitlement` (so the dashboard can hide/disable the button
   * instead of showing one that dead-ends) and `POST .../admin/session` (so minting
   * a handoff link fails fast instead of sending the user to the runtime's "Not
   * found"). Every other route already gets this for free via `guard()`'s
   * `isNotProvisionedError` translation once it touches the content tables.
   */
  async isProvisioned(ctx: AdminContext): Promise<boolean> {
    try {
      return (await this.guard(ctx, (repo) => repo.getManifest())) !== null;
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 404) return false;
      throw err;
    }
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  async getManifest(ctx: AdminContext): Promise<AppManifest> {
    const manifest = await this.guard(ctx, (repo) => repo.getManifest());
    if (!manifest) {
      throw notFound('This app has no admin manifest — regenerate it to enable the panel');
    }
    return manifest;
  }

  async getContent(ctx: AdminContext): Promise<ContentStateDto> {
    const state = await this.guard(ctx, (repo) => repo.getContentState());
    if (!state) throw notFound('This app has no editable content yet');
    return state;
  }

  async listVersions(
    ctx: AdminContext,
  ): Promise<{ versions: ContentVersionDto[]; liveVersion: number | null }> {
    return this.guard(ctx, (repo) => repo.listVersions());
  }

  // ── Writes ─────────────────────────────────────────────────────────────────

  /**
   * Draft write. Every change is validated against the MANIFEST first — unknown
   * paths, non-string values, oversized values and fields the plan may not edit
   * are all rejected before a single row is touched.
   */
  async saveDraft(
    ctx: AdminContext,
    rawChanges: unknown,
  ): Promise<{ draft: ContentDoc; updatedAt: string }> {
    const changes = this.parseChanges(rawChanges);
    const manifest = await this.getManifest(ctx);
    const fields = manifestFieldIndex(manifest);
    const granted = new Set(ctx.capabilities);

    for (const change of changes) {
      const field = fields.get(change.path);
      if (!field) throw validationError(`Unknown field "${change.path}"`, { path: change.path });
      const capability = requiredCapabilityForField(field);
      if (!granted.has(capability)) {
        throw new AppError(`Editing "${field.label}" is not available on your plan`, {
          code: 'PLAN_FEATURE_REQUIRED',
          statusCode: 403,
          details: { path: change.path, capability, tier: ctx.plan.tier },
        });
      }
      if (field.maxLength !== undefined && change.value.length > field.maxLength) {
        throw validationError(
          `"${field.label}" must be at most ${field.maxLength} characters`,
          { path: change.path, maxLength: field.maxLength },
        );
      }
    }

    const result = await this.guard(ctx, (repo) => repo.saveDraft(changes, ctx.userId));
    await this.audit(ctx, 'content.save', { paths: changes.map((c) => c.path) });
    return result;
  }

  async publish(ctx: AdminContext, rawLabel: unknown): Promise<ContentVersionDto> {
    let label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : null;
    if (label && label.length > MAX_PUBLISH_LABEL_LENGTH) {
      throw validationError(`The publish note must be at most ${MAX_PUBLISH_LABEL_LENGTH} characters`);
    }
    if (label && !ctx.capabilities.includes(CAP.VERSIONS_NOTES)) {
      // Publish notes are a Business capability. Dropping the note is deliberate:
      // a cosmetic field the client should not have sent must never be the reason
      // a publish fails. The version itself is unaffected.
      this.deps.log.info(
        { projectId: ctx.projectId, tier: ctx.plan.tier },
        'admin_publish_note_dropped_tier',
      );
      label = null;
    }
    const version = await this.guard(ctx, (repo) => repo.publish(label, ctx.userId));
    await this.verifyPublishPropagated(ctx, version.version);
    await this.audit(ctx, 'content.publish', { version: version.version, label });
    return version;
  }

  /**
   * TRAIN #22 (bakery 8f3ac2bc): a publish that reports success is not proof the
   * live site will ever see it — `publish()` above commits `live_version` in the
   * same transaction as the new `content_versions` row, so a DIVERGENCE can only
   * come from something outside that transaction (a stale pooled connection, a
   * resolver returning a different DSN than the one the app itself reads with,
   * …). Re-reading the live pointer over a FRESH `guard()` call — a new DSN
   * resolve + a new pool checkout, never the connection `publish` just used —
   * is the cheapest test that panel-writes and app-reads still agree, and it is
   * the "at minimum log loudly" the propagation contract requires. Best-effort:
   * a check that itself fails must never fail the publish, which already
   * committed.
   */
  private async verifyPublishPropagated(ctx: AdminContext, published: number): Promise<void> {
    try {
      const state = await this.guard(ctx, (repo) => repo.getContentState());
      const check = checkPublishPropagation(published, state?.liveVersion ?? null);
      if (check.verified) {
        this.deps.log.info(
          { projectId: ctx.projectId, version: published },
          'admin_publish_propagation_verified',
        );
      } else {
        this.deps.log.error(
          { projectId: ctx.projectId, published, liveVersion: check.liveVersion },
          'admin_publish_propagation_mismatch',
        );
      }
    } catch (err) {
      this.deps.log.error(
        { err, projectId: ctx.projectId, published },
        'admin_publish_propagation_check_failed',
      );
    }
  }

  async rollback(
    ctx: AdminContext,
    rawVersion: unknown,
  ): Promise<{ liveVersion: number; draft: ContentDoc }> {
    const version = typeof rawVersion === 'number' ? rawVersion : Number.NaN;
    if (!Number.isInteger(version) || version < 1) {
      throw validationError('`version` must be a positive integer');
    }
    const result = await this.guard(ctx, (repo) => repo.rollback(version));
    await this.audit(ctx, 'content.rollback', { version });
    return result;
  }

  // ── Plumbing ───────────────────────────────────────────────────────────────

  private parseChanges(raw: unknown): FieldChange[] {
    if (!Array.isArray(raw)) throw validationError('`changes` must be an array');
    if (raw.length === 0) throw validationError('`changes` must not be empty');
    if (raw.length > MAX_CHANGES_PER_SAVE) {
      throw validationError(`At most ${MAX_CHANGES_PER_SAVE} fields can be saved at once`);
    }
    return raw.map((entry): FieldChange => {
      if (!entry || typeof entry !== 'object') throw validationError('Each change must be an object');
      const { path, value } = entry as { path?: unknown; value?: unknown };
      if (typeof path !== 'string' || path.length === 0) {
        throw validationError('Each change needs a string `path`');
      }
      if (typeof value !== 'string') {
        throw validationError(`Field "${path}" must be a string`, { path });
      }
      if (value.length > MAX_FIELD_LENGTH) {
        throw validationError(`Field "${path}" is too long`, { path });
      }
      return { path, value };
    });
  }

  /** Resolve the app DB, run one repository call, translate driver errors. */
  private async guard<T>(
    ctx: AdminContext,
    fn: (repo: AdminContentRepository) => Promise<T>,
  ): Promise<T> {
    const dsn = await this.resolver.resolve(ctx.projectId);
    if (!dsn) throw notFound('This app has no database, so it has no admin panel');
    const repo = new AdminContentRepository(adminSqlFromPool(this.pools.get(dsn)));
    try {
      return await fn(repo);
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (isNotProvisionedError(err)) {
        throw notFound('This app has no editable content yet');
      }
      this.deps.log.warn({ err, projectId: ctx.projectId }, 'admin_panel_db_error');
      throw new AppError('The project database is unavailable', {
        code: 'DB_UNAVAILABLE',
        statusCode: 502,
      });
    }
  }

  /**
   * Minimal audit trail on the PLATFORM database (§3 #34 becomes cheap later).
   * Best-effort: an audit failure must never fail the write it describes.
   */
  private async audit(
    ctx: AdminContext,
    action: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.deps.db.query(
        `INSERT INTO admin_audit (project_id, user_id, action, detail) VALUES ($1, $2, $3, $4::jsonb)`,
        [ctx.projectId, ctx.userId, action, JSON.stringify(detail)],
      );
    } catch (err) {
      this.deps.log.warn({ err, projectId: ctx.projectId, action }, 'admin_audit_write_failed');
    }
  }
}
