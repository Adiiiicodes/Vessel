// Creating a workspace, from a template or from a brief. (T105.)
//
// WHAT THIS REPLACES. Until now the only thing in this platform that could
// bring a workspace into existence was a GENERATION: the composer collected
// answers, the pipeline picked a template from them, and a workspace fell out
// of the far end. `POST /dev/workspaces` (T045) is the one other path, and it
// is unauthenticated, hard-codes `web-blank`, and is registered only outside
// production — a substrate probe, not a product surface.
//
// So this is the first authenticated, membership-scoped route that creates one.
// It reuses the substrate probe's implementation rather than growing a second
// one: `provisionDevWorkspace` claims a warm container, stages a template and
// boots a dev server, and every one of those steps is the same step a
// generation takes. T105 parameterises it by template instead of forking it,
// and `POST /dev/workspaces` now delegates here so there is exactly one
// definition of "make a workspace exist".
//
// WHAT IT DOES NOT DO. It does not import a repo (`kind: 'import'` is rejected
// with a code rather than silently treated as blank) and it does not stage a
// DUAL web+mobile tree, which is why no template declares `target: 'both'` —
// see template-catalog.ts.
//
// THE BRIEF PATH ends in somebody else's code on purpose. A brief creates the
// workspace, creates its thread, and then hands the brief to
// `POST /threads/:id/turns` (stream-contract.md §5.2) as an ordinary first turn
// with `intent: 'build'`. There is no private entry point into the run engine
// here and there must not be: a first run that took a different path from every
// later run is a first run with its own bugs. When that route is not in the
// tree the workspace is still created and still boots, and the response says
// `firstRun: 'deferred'` rather than pretending a run started.

import type { Pool } from 'pg';

import {
  TEMPLATES,
  engineForTemplate,
  isTemplateId,
  routeBrief,
  titleFromBrief,
  type RunConfig,
  type TemplateId,
  type WorkspaceTarget,
} from './template-catalog.js';

/** Longest brief accepted, matching `POST /threads/:id/turns`'s own ceiling. */
export const MAX_BRIEF_CHARS = 100_000;

/** Per-user create budget. Fixed window, see `checkCreateBudget`. */
export const CREATE_LIMIT_MAX = 5;
export const CREATE_LIMIT_WINDOW_SECONDS = 3600;

export type WorkspaceKind = 'template' | 'brief' | 'import';

/**
 * The subset of ioredis this module needs. Narrow on purpose: the limiter is
 * three commands and a test that has to construct a whole Redis client to
 * exercise it is a test nobody writes.
 */
export interface CreateLimiterRedis {
  incr(key: string): Promise<number>;
  pttl(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
}

export interface ProvisionResult {
  containerId: string;
  containerIp: string;
  previewPort: number;
  claimMs: number;
  stageMs: number;
  bootMs: number;
  /** From `provisionAppDatabase`; `null` when another worker held the lock. */
  dbProvisioned?: boolean | null;
}

export interface WorkspaceProvisioner {
  provisionDevWorkspace(
    workspaceId: string,
    userId: string,
    opts?: { template?: string; engine?: 'web' | 'mobile' },
  ): Promise<ProvisionResult>;
}

export interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/**
 * How the first run went. Returned by the caller-supplied starter so this
 * module never has to know how a turn is started — see the header.
 */
export type FirstRunOutcome =
  | { status: 'started'; runId: string }
  /** The turns route is not registered in this build. */
  | { status: 'deferred'; detail?: string }
  /** It IS registered and it refused or failed. */
  | { status: 'failed'; detail?: string };

export type FirstRunStarter = (args: {
  threadId: string;
  workspaceId: string;
  prompt: string;
}) => Promise<FirstRunOutcome>;

export interface WorkspaceServiceDeps {
  db: Pool;
  redis: CreateLimiterRedis;
  log: Logger;
  pipeline: WorkspaceProvisioner;
}

export interface CreateWorkspaceInput {
  userId: string;
  kind: WorkspaceKind;
  name?: string | undefined;
  template?: string | undefined;
  brief?: string | undefined;
  target?: WorkspaceTarget | undefined;
  teamId?: string | null | undefined;
  /** Present only for `kind: 'brief'`. Absent ⇒ no run is attempted. */
  startFirstRun?: FirstRunStarter | undefined;
}

/** The workspace row, as the create response reports it. */
export interface CreatedWorkspace {
  id: string;
  title: string;
  status: string;
  kind: string;
  template: string | null;
  engine: string | null;
  teamId: string | null;
  rootPath: string;
  runConfig: RunConfig;
  createdAt: string | null;
}

export interface CreateWorkspaceResult {
  workspace: CreatedWorkspace;
  /** The claimed warm container, for the callers that report the substrate. */
  containerId: string;
  containerIp: string;
  previewPort: number;
  thread: { id: string };
  run: { id: string } | null;
  firstRun: 'started' | 'deferred' | 'failed' | 'not_applicable';
  /**
   * `'none'` — this template ships no schema, so no database was ever wanted.
   * `'provisioned'` — a real Neon branch, schema applied, DSN in the app's env.
   * `'unprovisioned'` — the template wants one and did not get one. NOT an
   * error: `NEON_API_KEY` is optional in development and the app still boots,
   * it just shows empty data. Reported so a caller is never left guessing which
   * of the two it got.
   */
  database: 'none' | 'provisioned' | 'unprovisioned';
  timings: { claimMs: number; stageMs: number; bootMs: number; totalMs: number };
}

/** A failure with an HTTP status and a machine-readable code on it. */
export class WorkspaceCreateError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    /** Set once the row exists, so a boot failure can still name the workspace. */
    readonly workspaceId?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'WorkspaceCreateError';
  }
}

interface CreatedRow {
  workspace_id: string;
  title: string;
  status: string;
  kind: string;
  template: string | null;
  engine: string | null;
  team_id: string | null;
  root_path: string;
  run_config: RunConfig;
  created_at: Date | string | null;
  thread_id: string;
}

const toIso = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * THE FIXED WINDOW, and it is fixed for the reason `plugins/rate-limit.ts`
 * spells out at length: the expiry is set ONCE, by the request that created the
 * counter, never by the requests that are being refused. A limiter that
 * re-expires on every call cannot let a retrying client out — each refusal
 * pushes the deadline another hour away, so the client that asks most often is
 * the one that stays banned longest. That defect shipped (T053b/T102) and this
 * is the corrected shape, keyed per USER rather than per IP.
 *
 * Per user and not per IP because this is an authenticated route that claims a
 * container: the resource being protected is the warm pool and the memory of
 * one 16 GB build host, and an IP key would let one account behind a phone's
 * carrier NAT exhaust it for everybody else on that carrier.
 *
 * `ttlMs < 0` is not a redundant arm. PTTL answers -1 for a key with no TTL,
 * which is exactly what a crash between the INCR and the EXPIRE leaves behind,
 * and without it that counter would never expire.
 */
export async function checkCreateBudget(
  redis: CreateLimiterRedis,
  userId: string,
  now = Date.now(),
): Promise<{ allowed: boolean; remaining: number; retryAfterSeconds: number }> {
  void now;
  const key = `rl:workspace-create:${userId}`;
  const count = await redis.incr(key);
  let ttlMs = await redis.pttl(key);
  if (count === 1 || ttlMs < 0) {
    await redis.expire(key, CREATE_LIMIT_WINDOW_SECONDS);
    ttlMs = CREATE_LIMIT_WINDOW_SECONDS * 1000;
  }
  return {
    allowed: count <= CREATE_LIMIT_MAX,
    remaining: Math.max(0, CREATE_LIMIT_MAX - count),
    // Floored at 1 so a caller asking in the last few hundred ms of the window
    // is never told to retry in zero seconds.
    retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
  };
}

/** What the request asked for, once it has been proven to make sense. */
export interface ResolvedPlan {
  template: TemplateId;
  engine: 'web' | 'mobile';
  title: string;
  /** DB `workspaces.kind`. See `dbKindFor`. */
  dbKind: 'template' | 'generated';
  brief: string | null;
}

/**
 * The wire `kind` and the column `kind` are not the same vocabulary and must
 * not be conflated.
 *
 * The column's CHECK is `('generated','imported','template','blank')` — it says
 * where the CODE in the workspace came from. The request's `kind` says how the
 * USER asked for it. A `'template'` request is a template workspace in both
 * senses. A `'brief'` request is not: its code will come out of the pipeline
 * exactly like every other generated workspace, and the template it starts from
 * is recorded in `template` where the pipeline's own choice is recorded. Calling
 * it `'template'` would make "did a model write this" unanswerable from the row.
 */
const dbKindFor = (kind: WorkspaceKind): 'template' | 'generated' =>
  kind === 'template' ? 'template' : 'generated';

export class WorkspaceService {
  constructor(private readonly deps: WorkspaceServiceDeps) {}

  /**
   * Validate the request and decide what would be built, without touching
   * Redis, the database or a container.
   *
   * Separate from `create` so the whole decision — which template, which
   * engine, which title, and every refusal — is testable without a stack
   * behind it, and so the rate-limit budget is only spent on a request that
   * would otherwise have succeeded.
   */
  plan(input: CreateWorkspaceInput): ResolvedPlan {
    const name = input.name?.trim() ?? '';
    if (name.length > 200) {
      throw new WorkspaceCreateError(400, 'invalid_name', '`name` is at most 200 characters.');
    }

    if (input.kind === 'import') {
      throw new WorkspaceCreateError(
        400,
        'import_not_supported',
        'Importing a repository is not wired yet. Create the workspace from a ' +
          'template or a brief; `kind: "import"` will arrive with the GitHub import path.',
      );
    }

    if (input.kind === 'template') {
      const template = input.template;
      if (!isTemplateId(template)) {
        throw new WorkspaceCreateError(
          400,
          'unknown_template',
          `\`template\` must be one of: ${Object.keys(TEMPLATES).join(', ')}.`,
        );
      }
      const spec = TEMPLATES[template];
      if (input.target && !spec.targets.includes(input.target)) {
        throw new WorkspaceCreateError(
          400,
          'unsupported_target',
          `The ${template} template targets ${spec.targets.join('/')}, not ${input.target}.` +
            (input.target === 'both'
              ? ' A web+mobile workspace is two staged trees in one container and no single template produces it.'
              : ''),
        );
      }
      return {
        template,
        engine: engineForTemplate(template),
        title: name || spec.label,
        dbKind: dbKindFor(input.kind),
        brief: null,
      };
    }

    if (input.kind === 'brief') {
      const brief = input.brief?.trim() ?? '';
      if (!brief) {
        throw new WorkspaceCreateError(
          400,
          'empty_brief',
          '`brief` is required when `kind` is "brief".',
        );
      }
      if (brief.length > MAX_BRIEF_CHARS) {
        throw new WorkspaceCreateError(
          400,
          'brief_too_long',
          `\`brief\` is at most ${MAX_BRIEF_CHARS} characters.`,
        );
      }
      // An explicit `template` alongside a brief is honoured — the picker and
      // the textarea are one dialog and a user may legitimately do both — but
      // an UNKNOWN one is still a 400 rather than being quietly replaced by the
      // heuristic's answer.
      let template: TemplateId;
      if (input.template !== undefined) {
        if (!isTemplateId(input.template)) {
          throw new WorkspaceCreateError(
            400,
            'unknown_template',
            `\`template\` must be one of: ${Object.keys(TEMPLATES).join(', ')}.`,
          );
        }
        template = input.template;
      } else {
        const routed = routeBrief(brief, input.target);
        this.deps.log.info(
          { reason: routed.reason, template: routed.template, target: input.target ?? null },
          'workspace_brief_routed',
        );
        template = routed.template;
      }
      return {
        template,
        engine: engineForTemplate(template),
        title: name || titleFromBrief(brief),
        dbKind: dbKindFor(input.kind),
        brief,
      };
    }

    throw new WorkspaceCreateError(
      400,
      'unknown_kind',
      '`kind` must be one of: template, brief, import.',
    );
  }

  /**
   * Create, stage, boot — and for a brief, start the first run.
   *
   * BLOCKING, deliberately, for the same reason a generation blocks: the whole
   * result of this call is a working preview, and a 201 sent before the dev
   * server answers is a 201 the client cannot act on. It runs for one to four
   * minutes (the measured provision times are in `.agent/memory.md`), which is
   * why the budget above is five an hour and not five a minute.
   */
  async create(input: CreateWorkspaceInput): Promise<CreateWorkspaceResult> {
    const startedAt = Date.now();
    const plan = this.plan(input);
    const spec = TEMPLATES[plan.template];

    const teamId = input.teamId?.trim() ? input.teamId.trim() : null;
    if (teamId) await this.assertTeamMembership(teamId, input.userId);

    const budget = await this.checkBudget(input.userId);
    if (!budget.allowed) {
      throw new WorkspaceCreateError(
        429,
        'workspace_create_rate_limited',
        `At most ${CREATE_LIMIT_MAX} workspaces an hour. Each one claims a ` +
          `container and holds it, so this budget is the warm pool's, not a ` +
          `politeness rule.`,
        undefined,
        budget.retryAfterSeconds,
      );
    }

    const row = await this.insertWorkspace({
      userId: input.userId,
      title: plan.title,
      engine: plan.engine,
      kind: plan.dbKind,
      template: plan.template,
      runConfig: spec.runConfig,
      teamId,
    });

    let provision: ProvisionResult;
    try {
      provision = await this.deps.pipeline.provisionDevWorkspace(row.workspace_id, input.userId, {
        template: plan.template,
        engine: plan.engine,
      });
    } catch (err) {
      // The row STAYS, marked. Deleting it would take the container reference
      // with it — `project_containers` is what stop/resume/delete and both
      // reapers read — and leave a claimed warm container nothing can find.
      // Marked rather than left `ready` so the dashboard does not offer a
      // workspace that has no dev server behind it.
      await this.markFailed(row.workspace_id);
      this.deps.log.error(
        { err, workspaceId: row.workspace_id, template: plan.template },
        'workspace_create_provision_failed',
      );
      throw new WorkspaceCreateError(
        500,
        'provision_failed',
        err instanceof Error ? err.message : String(err),
        row.workspace_id,
      );
    }

    // `dbProvisioned` is only meaningful for a template that ships a schema.
    // Every other template reports `false` from `provisionAppDatabase` simply
    // because there was nothing to provision, and repeating that as
    // "unprovisioned" would read as a failure on a workspace that never wanted
    // a database.
    const database: CreateWorkspaceResult['database'] = !spec.needsDatabase
      ? 'none'
      : provision.dbProvisioned === true
        ? 'provisioned'
        : 'unprovisioned';
    if (database === 'unprovisioned') {
      this.deps.log.warn(
        { workspaceId: row.workspace_id, template: plan.template },
        'workspace_create_database_unprovisioned',
      );
    }

    let run: { id: string } | null = null;
    let firstRun: CreateWorkspaceResult['firstRun'] = 'not_applicable';
    if (plan.brief && input.startFirstRun) {
      const outcome = await input.startFirstRun({
        threadId: row.thread_id,
        workspaceId: row.workspace_id,
        prompt: plan.brief,
      });
      firstRun = outcome.status;
      if (outcome.status === 'started') run = { id: outcome.runId };
      else {
        this.deps.log.warn(
          {
            workspaceId: row.workspace_id,
            threadId: row.thread_id,
            status: outcome.status,
            detail: outcome.detail ?? null,
          },
          'workspace_create_first_run_not_started',
        );
      }
    } else if (plan.brief) {
      firstRun = 'deferred';
    }

    this.deps.log.info(
      {
        workspaceId: row.workspace_id,
        threadId: row.thread_id,
        template: plan.template,
        engine: plan.engine,
        kind: plan.dbKind,
        database,
        firstRun,
        claimMs: provision.claimMs,
        stageMs: provision.stageMs,
        bootMs: provision.bootMs,
        totalMs: Date.now() - startedAt,
      },
      'workspace_created',
    );

    return {
      workspace: {
        id: row.workspace_id,
        title: row.title,
        status: row.status,
        kind: row.kind,
        template: row.template,
        engine: row.engine,
        teamId: row.team_id,
        rootPath: row.root_path,
        runConfig: row.run_config,
        createdAt: toIso(row.created_at),
      },
      containerId: provision.containerId,
      containerIp: provision.containerIp,
      previewPort: provision.previewPort,
      thread: { id: row.thread_id },
      run,
      firstRun,
      database,
      timings: {
        claimMs: provision.claimMs,
        stageMs: provision.stageMs,
        bootMs: provision.bootMs,
        totalMs: Date.now() - startedAt,
      },
    };
  }

  private async checkBudget(
    userId: string,
  ): Promise<{ allowed: boolean; remaining: number; retryAfterSeconds: number }> {
    try {
      return await checkCreateBudget(this.deps.redis, userId);
    } catch (err) {
      // FAIL OPEN, and say so. Redis being down must not make the product
      // unusable, and the counter is a cost guard rather than a security
      // control — the membership gates above are the security control.
      this.deps.log.warn({ err, userId }, 'workspace_create_budget_check_failed');
      return { allowed: true, remaining: CREATE_LIMIT_MAX, retryAfterSeconds: 0 };
    }
  }

  /**
   * A team the caller is IN, or a 404.
   *
   * Not 403: whether a team exists is not something a non-member learns by
   * posting ids at this route, which is the same rule every workspace gate in
   * this service follows (services/team/membership.ts).
   */
  private async assertTeamMembership(teamId: string, userId: string): Promise<void> {
    const { rows } = await this.deps.db.query<{ one: number }>(
      `SELECT 1 AS one FROM team_members WHERE team_id = $1 AND user_id = $2`,
      [teamId, userId],
    );
    if (rows.length === 0) {
      throw new WorkspaceCreateError(404, 'team_not_found', 'No such team.');
    }
  }

  /**
   * The workspace and its first thread, in ONE statement.
   *
   * Two statements would let a crash between them leave a workspace with no
   * thread, which is a workspace the agent panel cannot open — and
   * `ThreadsRepository.ensureDefault` exists precisely because that state has
   * been reachable before. A data-modifying CTE is atomic without needing a
   * transaction on a Pool a test can stub.
   */
  private async insertWorkspace(args: {
    userId: string;
    title: string;
    engine: 'web' | 'mobile';
    kind: 'template' | 'generated';
    template: TemplateId;
    runConfig: RunConfig;
    teamId: string | null;
  }): Promise<CreatedRow> {
    const { rows } = await this.deps.db.query<CreatedRow>(
      `WITH w AS (
           INSERT INTO workspaces
                  (user_id, title, status, engine, kind, template, run_config, team_id, root_path)
           VALUES ($1, $2, 'ready', $3, $4, $5, $6::jsonb, $7, '/app')
           RETURNING id, user_id, title, status, engine, kind, template,
                     run_config, team_id, root_path, created_at
       ), t AS (
           INSERT INTO threads (workspace_id, title, created_by)
           SELECT w.id, w.title, w.user_id FROM w
           RETURNING id
       )
       SELECT w.id AS workspace_id, w.title, w.status, w.engine, w.kind, w.template,
              w.run_config, w.team_id, w.root_path, w.created_at, t.id AS thread_id
         FROM w CROSS JOIN t`,
      [
        args.userId,
        args.title,
        args.engine,
        args.kind,
        args.template,
        JSON.stringify(args.runConfig),
        args.teamId,
      ],
    );
    const row = rows[0];
    if (!row) {
      throw new WorkspaceCreateError(
        500,
        'workspace_insert_failed',
        'INSERT ... RETURNING produced no row.',
      );
    }
    return row;
  }

  /**
   * `status` is denormalised from the latest run and 0008 drops it, so this is
   * a transitional write — but until then it is what the dashboard's status dot
   * reads, and a workspace whose container never booted must not render green.
   * `workspace_not_bootable_generation_failed` is the reason the CHECK already
   * carries for exactly this state.
   */
  private async markFailed(workspaceId: string): Promise<void> {
    await this.deps.db
      .query(
        `UPDATE workspaces
            SET status = 'failed',
                termination_reason = 'workspace_not_bootable_generation_failed'
          WHERE id = $1`,
        [workspaceId],
      )
      .catch((err: unknown) => {
        this.deps.log.warn({ err, workspaceId }, 'workspace_mark_failed_failed');
        return undefined;
      });
  }
}
