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
// IT IMPORTS A REPOSITORY NOW (T108). `kind: 'import'` was accepted by the
// schema and refused by the handler with a code and a sentence naming the path
// that would carry it; this is that path. An imported workspace is the same
// workspace in every respect that matters — same container, same volume, same
// preview lane, same thread — and differs in exactly one step: `/app` is filled
// by a clone instead of by a template copy, and the tree is then READ ONCE and
// described, so the boot knows what to start and the agent knows it is
// extending rather than scaffolding. See services/ingestion/import-analysis.ts.
//
// PUBLIC REPOSITORIES ONLY. The clone goes through `cloneUserRepository`, which
// already knows how to authenticate a private one with a GitHub App
// installation token and scrub it afterwards — this deployment holds no such
// credential, so `isPublic: true` is passed unconditionally and the seam is
// recorded in `stageImportedRepository` rather than stubbed.
//
// WHAT IT STILL DOES NOT DO: stage a DUAL web+mobile tree, which is why no
// template declares `target: 'both'` — see template-catalog.ts.
//
// IT DOES NOT BLOCK ANY MORE. `create` is `begin` followed by `provision`, and
// the route calls them separately: `begin` validates, spends the budget and
// writes the row, the 202 goes out with the id on it, and `provision` claims a
// container, stages and boots afterwards with nobody waiting. `create` is kept
// whole for `POST /dev/workspaces`, whose entire answer IS the substrate and
// which therefore has to wait for it. See `begin` for why the split exists.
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

import { buildExistingCodeSummary } from '../generation/partial/existing-context.js';
import {
  parseRepoUrl,
  type WorkspaceImportAnalysis,
} from '../ingestion/import-analysis.js';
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

/**
 * What an imported workspace declares before anything has read it.
 *
 * `devCommand: null` is the honest answer at insert time: nobody has looked at
 * the repository yet, and the migration's `workspace_run_config_is_valid`
 * predicate allows a null command precisely for a workspace whose command is not
 * known. `provision` replaces it with the detected one the moment the analysis
 * lands, so the row is briefly incomplete and never wrong.
 *
 * The PORT is not a guess. Nothing in the sandbox is published to the host
 * (ADR-0001) and the preview proxy reaches container :3000, so an imported dev
 * server is pinned onto it by `pinDevServerToInternalPort` whatever its own
 * config says — which is the same treatment every template gets.
 */
const IMPORT_RUN_CONFIG: RunConfig = {
  devCommand: null,
  ports: [{ name: 'web', port: 3000, visibility: 'private' }],
};

/** A git branch name, as `cloneUserRepository` will re-validate it. */
const BRANCH_RE = /^[\w./-]+$/;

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
  /** Present only for an import: one read of the cloned tree, described. */
  importAnalysis?: WorkspaceImportAnalysis | null;
  analysisMs?: number;
}

export interface WorkspaceProvisioner {
  provisionDevWorkspace(
    workspaceId: string,
    userId: string,
    opts?: {
      template?: string;
      engine?: 'web' | 'mobile';
      importSource?: { url: string; repoFullName: string; branch?: string | undefined };
    },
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
  /** False when Neon is not configured, so a brief is not routed to a template that needs a database. Absent ⇒ true. */
  databaseAvailable?: boolean | undefined;
}

export interface CreateWorkspaceInput {
  userId: string;
  kind: WorkspaceKind;
  name?: string | undefined;
  template?: string | undefined;
  brief?: string | undefined;
  target?: WorkspaceTarget | undefined;
  teamId?: string | null | undefined;
  /** Required for `kind: 'import'`, refused for every other kind. */
  source?: { url: string; branch?: string | undefined } | undefined;
  /**
   * The brief for `kind: 'brief'`, and the OPTIONAL first instruction for
   * `kind: 'import'`. Absent ⇒ no run is attempted.
   */
  startFirstRun?: FirstRunStarter | undefined;
}

/** The repository an import resolved to, once its URL has been proven usable. */
export interface PlannedImportSource {
  /** Canonical https URL. */
  url: string;
  /** `owner/repo`. */
  repoFullName: string;
  /** Absent means "the remote's HEAD", resolved in the container. */
  branch?: string | undefined;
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
  /** Present only for an import. Also served by `GET /workspaces/:id/analysis`. */
  analysis: WorkspaceImportAnalysis | null;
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
 * What the first agent turn in a new workspace should say, or null when it gets
 * no turn at all.
 *
 * A BRIEF is the paragraph, verbatim. The user typed a message and it is the
 * first message of the thread; dressing it up would put words in their mouth.
 *
 * AN IMPORT is the paragraph PREFIXED by the existing-code summary, and that
 * prefix is the whole reason this function exists. The agent's default reading
 * of an instruction in a workspace it has not looked at is "build me this", and
 * this workspace is not empty — it is somebody's working repository, already
 * running. The summary is the same block the extend pipeline puts in front of a
 * partial generation (`generation/partial/existing-context.ts`) and its opening
 * line is the load-bearing one: *"Existing Codebase (analysed — extend it, do
 * NOT rebuild it)"*. Built from the analysis rather than left to the model to
 * infer from the file tree, because a model that infers wrong here overwrites
 * work.
 *
 * `typescriptOnly: false`, unlike the generation path. That rule exists so the
 * TS-only GATE can hold on code this platform generates; an imported repository
 * is the user's, its language is theirs, and telling an agent inside somebody's
 * Django project that every new file must be `.ts` would be an instruction with
 * no gate behind it and a wrong answer in front of it.
 *
 * An import with NO brief gets no turn and spends nothing. The analysis is on
 * the row either way, and the user's first message in the panel is the natural
 * place for the first instruction — it just does not carry this block, which is
 * recorded as the honest limitation it is.
 */
export function firstTurnPrompt(
  plan: ResolvedPlan,
  analysis: WorkspaceImportAnalysis | null,
): string | null {
  if (!plan.brief) return null;
  if (!plan.source || !analysis) return plan.brief;
  return [
    buildExistingCodeSummary(analysis.analysis, { typescriptOnly: false }),
    '',
    `This repository is ${analysis.repo.fullName}@${analysis.repo.branch}. It is checked out ` +
      `at /app, it is what you are working in, and it is already running ` +
      `(${analysis.devServer.label}). Read the files you are about to change before you ` +
      `change them, and change as little as the request needs.`,
    '',
    '# What you have been asked to do',
    plan.brief,
  ].join('\n');
}

/**
 * The inserted row, as the wire reports it. Extracted because `begin` and the
 * blocking `create` now answer from two different places, and a second copy of
 * this mapping would be a second place for a field to be forgotten — the exact
 * failure `CreateWorkspaceResponseSchema`'s own header warns about, since
 * fast-json-stringify silently drops whatever a schema does not name.
 */
export const toCreatedWorkspace = (row: CreatedRow): CreatedWorkspace => ({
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
});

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
  /** NULL for an import: the code came out of a repository, not a template. */
  template: TemplateId | null;
  engine: 'web' | 'mobile';
  title: string;
  /** DB `workspaces.kind`. See `dbKindFor`. */
  dbKind: 'template' | 'generated' | 'imported';
  /**
   * Carried on the plan rather than looked up from `template` at every use,
   * because an import has neither a template to look them up from nor a
   * sensible default to pretend one.
   */
  runConfig: RunConfig;
  needsDatabase: boolean;
  brief: string | null;
  source: PlannedImportSource | null;
}

/**
 * A workspace that EXISTS and has not been built yet — everything `begin`
 * knows, which is everything a 202 can honestly say.
 *
 * `plan` rides along so `provision` never re-derives a decision the caller has
 * already been told: re-running `plan` in the background would let the brief
 * heuristic answer differently from the answer that went out on the wire.
 * `startedAt` rides along so the finished create still reports a `totalMs`
 * measured from when the person asked, not from when the background work
 * happened to start.
 */
export interface BegunWorkspace {
  /** `status` is `generating`, and stays so until the boot lands. */
  workspace: CreatedWorkspace;
  thread: { id: string };
  plan: ResolvedPlan;
  startedAt: number;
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
const dbKindFor = (kind: WorkspaceKind): 'template' | 'generated' | 'imported' =>
  kind === 'template' ? 'template' : kind === 'import' ? 'imported' : 'generated';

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
      const url = input.source?.url?.trim() ?? '';
      if (!url) {
        throw new WorkspaceCreateError(
          400,
          'missing_source',
          '`source.url` is required when `kind` is "import".',
        );
      }
      // A URL this platform cannot clone is a 400 the user can read and fix, not
      // a provision that dies three minutes in with a git error. `parseRepoUrl`
      // accepts the three shapes people paste and nothing else — and "nothing
      // else" includes every host but github.com, which is the only one the
      // sandbox's egress allowlist would have let through anyway.
      const parsed = parseRepoUrl(url);
      if (!parsed) {
        throw new WorkspaceCreateError(
          400,
          'invalid_source_url',
          'Only public GitHub repositories can be imported. Give a URL like ' +
            'https://github.com/owner/repo (private repositories need a GitHub App ' +
            'installation this deployment does not have).',
        );
      }
      const branch = input.source?.branch?.trim() ?? '';
      if (branch && !BRANCH_RE.test(branch)) {
        throw new WorkspaceCreateError(
          400,
          'invalid_source_branch',
          '`source.branch` may contain letters, digits, dots, slashes, dashes and underscores.',
        );
      }
      const brief = input.brief?.trim() ?? '';
      if (brief.length > MAX_BRIEF_CHARS) {
        throw new WorkspaceCreateError(
          400,
          'brief_too_long',
          `\`brief\` is at most ${MAX_BRIEF_CHARS} characters.`,
        );
      }
      return {
        template: null,
        // The staging LANE, and an import does not stage: the repository decides
        // what it is, and `stack-detector` reads that off the clone. `web` is
        // what the one published preview lane is called, which is the only thing
        // this field controls for a workspace nothing staged.
        engine: 'web',
        // The repository's own name, because that is what the person will look
        // for on the dashboard. Not the URL: a card titled with a URL is a card
        // nobody can scan.
        title: input.name?.trim() || (parsed.fullName.split('/')[1] ?? parsed.fullName),
        dbKind: dbKindFor(input.kind),
        runConfig: IMPORT_RUN_CONFIG,
        // An imported repository brings its own database or has none. Reaching
        // for Neon on its behalf would provision a branch nothing is wired to.
        needsDatabase: false,
        brief: brief || null,
        source: { url: parsed.url, repoFullName: parsed.fullName, ...(branch ? { branch } : {}) },
      };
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
        runConfig: spec.runConfig,
        needsDatabase: spec.needsDatabase,
        brief: null,
        source: null,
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
        const routed = routeBrief(brief, input.target, { databaseAvailable: this.deps.databaseAvailable !== false });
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
        runConfig: TEMPLATES[template].runConfig,
        needsDatabase: TEMPLATES[template].needsDatabase,
        brief,
        source: null,
      };
    }

    throw new WorkspaceCreateError(
      400,
      'unknown_kind',
      '`kind` must be one of: template, brief, import.',
    );
  }

  /**
   * VALIDATE, SPEND THE BUDGET, WRITE THE ROW — and stop there.
   *
   * The row IS the answer, and handing it back before any container work starts
   * is the whole of this change. `POST /workspaces` used to block for a claim, a
   * stage and a first `next dev` compile: two and a half minutes at the median
   * and twelve at the worst measured (T105). Every second of that is a request a
   * client can lose — a lid closing, a wifi handover, a proxy timeout — and when
   * it is lost the workspace is still built. It has a container, it costs
   * memory, and the person who asked for it never learns its id.
   *
   * That is not a thought experiment. T105 watched Chromium cancel three creates
   * four seconds in with `ERR_NETWORK_CHANGED` and leave three orphans behind,
   * because claiming a container attaches a veth pair to the Docker bridge and
   * the browser's network-change notifier fires on the RTNETLINK event. Two more
   * died as a bare 502 when another agent replaced the API container underneath
   * them. In every one of those cases the id existed already and was simply
   * never told to anybody.
   *
   * `POST /threads/:id/turns` had the same problem and answered it the same way:
   * hand back an addressable id at once and let the client watch. Nothing new
   * was needed here — the row has ALWAYS been written before the container is
   * claimed.
   *
   * THE ROW GOES IN AS `generating`, NOT `provisioning`, and that is a
   * deliberate refusal to add a word. `workspaces_status_check` is
   * `('generating','ready','ready_with_warnings','failed')` and `generating`
   * already means precisely this state: the platform is building this workspace
   * and it must not be offered as usable. A fifth value would have to be added
   * to that CHECK, to `ProjectStatusSchema` — a fast-json-stringify enum which
   * 500s the WHOLE project list on a value it does not know — and to every
   * switch over the four, in order to say something the vocabulary already says.
   * The WIRE says `provisioning: true`, which is the word a client wants, and it
   * costs nothing to say it there.
   */
  async begin(input: CreateWorkspaceInput): Promise<BegunWorkspace> {
    const startedAt = Date.now();
    const plan = this.plan(input);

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
      runConfig: plan.runConfig,
      teamId,
      sourceRepo: plan.source?.repoFullName ?? null,
      // NULL until the clone resolves it. Writing "default" here would put a
      // word that is not a branch name into a column that holds branch names.
      sourceBranch: plan.source?.branch ?? null,
    });

    this.deps.log.info(
      {
        workspaceId: row.workspace_id,
        threadId: row.thread_id,
        template: plan.template,
        engine: plan.engine,
        kind: plan.dbKind,
        source: plan.source?.repoFullName ?? null,
      },
      'workspace_row_created',
    );

    return {
      workspace: toCreatedWorkspace(row),
      thread: { id: row.thread_id },
      plan,
      startedAt,
    };
  }

  /**
   * Claim, stage, boot — and for a brief, start the first run.
   *
   * RUNS WITH NOBODY WAITING when the route drives it, which changes one thing
   * about how it must behave: it may not leave the row in a state no reader can
   * interpret. Every exit here is terminal — `ready` on success, `failed` with
   * a reason on a provision failure — because the only way anyone learns how
   * this went is by reading the row back through `GET /workspaces/:id/status`
   * or by watching the hub's `workspace:status` frames.
   *
   * The failure handling is unchanged from T105 and the reason it takes that
   * shape is worth keeping in view: the row STAYS, marked. Deleting it would
   * take the container reference with it — `project_containers` is what
   * stop/resume/delete and both reapers read — and leave a claimed warm
   * container that nothing can find.
   */
  async provision(
    begun: BegunWorkspace,
    input: Pick<CreateWorkspaceInput, 'userId' | 'startFirstRun'>,
  ): Promise<CreateWorkspaceResult> {
    const { plan, startedAt } = begun;
    const workspaceId = begun.workspace.id;

    let provision: ProvisionResult;
    try {
      provision = await this.deps.pipeline.provisionDevWorkspace(workspaceId, input.userId, {
        ...(plan.template ? { template: plan.template } : {}),
        engine: plan.engine,
        ...(plan.source ? { importSource: plan.source } : {}),
      });
    } catch (err) {
      await this.markFailed(workspaceId);
      this.deps.log.error(
        { err, workspaceId, template: plan.template, source: plan.source?.repoFullName ?? null },
        'workspace_create_provision_failed',
      );
      throw new WorkspaceCreateError(
        500,
        'provision_failed',
        err instanceof Error ? err.message : String(err),
        workspaceId,
      );
    }

    // `dbProvisioned` is only meaningful for a template that ships a schema.
    // Every other template reports `false` from `provisionAppDatabase` simply
    // because there was nothing to provision, and repeating that as
    // "unprovisioned" would read as a failure on a workspace that never wanted
    // a database.
    const database: CreateWorkspaceResult['database'] = !plan.needsDatabase
      ? 'none'
      : provision.dbProvisioned === true
        ? 'provisioned'
        : 'unprovisioned';
    if (database === 'unprovisioned') {
      this.deps.log.warn(
        { workspaceId, template: plan.template },
        'workspace_create_database_unprovisioned',
      );
    }

    // WRITTEN BEFORE THE FIRST TURN, because the first turn is its first reader:
    // the prompt below is built from this object, and `GET /workspaces/:id/analysis`
    // has to be able to answer the moment the workspace goes ready.
    const analysis = provision.importAnalysis ?? null;
    if (analysis) await this.persistImportAnalysis(workspaceId, analysis);

    let run: { id: string } | null = null;
    let firstRun: CreateWorkspaceResult['firstRun'] = 'not_applicable';
    const prompt = firstTurnPrompt(plan, analysis);
    if (prompt && input.startFirstRun) {
      const outcome = await input.startFirstRun({
        threadId: begun.thread.id,
        workspaceId,
        prompt,
      });
      firstRun = outcome.status;
      if (outcome.status === 'started') run = { id: outcome.runId };
      else {
        this.deps.log.warn(
          {
            workspaceId,
            threadId: begun.thread.id,
            status: outcome.status,
            detail: outcome.detail ?? null,
          },
          'workspace_create_first_run_not_started',
        );
      }
    } else if (prompt) {
      firstRun = 'deferred';
    }

    // READY only once the preview answers, which is the thing this call waited
    // for. Conditional on `generating` inside `markReady` so a workspace some
    // other writer has already made terminal — a cancel, the stuck-generating
    // janitor — is not quietly walked back to healthy by a boot that landed
    // afterwards.
    await this.markReady(workspaceId);

    this.deps.log.info(
      {
        workspaceId,
        threadId: begun.thread.id,
        template: plan.template,
        engine: plan.engine,
        kind: plan.dbKind,
        database,
        firstRun,
        source: analysis?.repo.fullName ?? null,
        branch: analysis?.repo.branch ?? null,
        stack: analysis?.stack.id ?? null,
        analysisMs: provision.analysisMs ?? null,
        claimMs: provision.claimMs,
        stageMs: provision.stageMs,
        bootMs: provision.bootMs,
        totalMs: Date.now() - startedAt,
      },
      'workspace_created',
    );

    return {
      workspace: { ...begun.workspace, status: 'ready' },
      containerId: provision.containerId,
      containerIp: provision.containerIp,
      previewPort: provision.previewPort,
      thread: begun.thread,
      run,
      firstRun,
      database,
      analysis,
      timings: {
        claimMs: provision.claimMs,
        stageMs: provision.stageMs,
        bootMs: provision.bootMs,
        totalMs: Date.now() - startedAt,
      },
    };
  }

  /**
   * BLOCKING create, kept whole for `POST /dev/workspaces`.
   *
   * That route is a substrate probe and its entire answer IS the substrate — a
   * container id, a bridge IP and a preview port — so it has nothing to return
   * early WITH, and the end-to-end scripts that drive it parse a body that only
   * exists once the dev server is answering.
   */
  async create(input: CreateWorkspaceInput): Promise<CreateWorkspaceResult> {
    const begun = await this.begin(input);
    return await this.provision(begun, input);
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
   * `status` is `generating` from the first byte (see `begin`): the row exists
   * before anything has been claimed for it, and a row that said `ready` in that
   * window would put a workspace with no dev server behind it on the dashboard
   * with a green dot.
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
    kind: 'template' | 'generated' | 'imported';
    template: TemplateId | null;
    runConfig: RunConfig;
    teamId: string | null;
    sourceRepo: string | null;
    sourceBranch: string | null;
  }): Promise<CreatedRow> {
    const { rows } = await this.deps.db.query<CreatedRow>(
      `WITH w AS (
           INSERT INTO workspaces
                  (user_id, title, status, engine, kind, template, run_config, team_id, root_path,
                   source_repo, source_branch)
           VALUES ($1, $2, 'generating', $3, $4, $5, $6::jsonb, $7, '/app', $8, $9)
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
        args.sourceRepo,
        args.sourceBranch,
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
   * The analysis, onto the row it describes — and the dev command with it.
   *
   * TWO COLUMNS IN ONE STATEMENT, because they are one fact. `import_analysis`
   * is the whole description, for `GET /workspaces/:id/analysis` and for
   * anything later that wants to reason about the repository. `run_config`'s
   * `devCommand` is the one field of it the REST OF THE PLATFORM already reads:
   * the row went in with `devCommand: null` because nothing had looked at the
   * repository yet, and leaving it null would leave every reader of
   * `workspaces.run_config` — the resume path included — believing this
   * workspace has no dev server.
   *
   * `jsonb_set` rather than a rewritten object so the ports written at insert
   * survive, and the write is guarded by the migration's own
   * `workspace_run_config_is_valid` CHECK either way.
   *
   * Best-effort, and it says so when it fails. The workspace is cloned, booted
   * and usable without it; what is lost is the analysis panel and a resume's
   * knowledge of how to restart the server, and both of those are better
   * reported than they are worth failing a provision over.
   */
  private async persistImportAnalysis(
    workspaceId: string,
    analysis: WorkspaceImportAnalysis,
  ): Promise<void> {
    await this.deps.db
      .query(
        `UPDATE workspaces
            SET import_analysis = $2::jsonb,
                source_branch   = $3,
                run_config      = jsonb_set(run_config, '{devCommand}', $4::jsonb, true)
          WHERE id = $1`,
        [
          workspaceId,
          JSON.stringify(analysis),
          analysis.repo.branch,
          JSON.stringify(analysis.devServer.command || null),
        ],
      )
      .catch((err: unknown) => {
        this.deps.log.warn({ err, workspaceId }, 'workspace_import_analysis_persist_failed');
        return undefined;
      });
  }

  /**
   * `generating` → `ready`, once the preview answers.
   *
   * GUARDED ON `generating`, which is the whole reason it is a statement of its
   * own rather than a field on the insert. The boot runs unattended for minutes;
   * in that window a cancel or the stuck-generating janitor may legitimately
   * have made this row terminal, and an unconditional `SET status = 'ready'`
   * landing afterwards would erase their decision and offer the user a
   * workspace whose container had already been reaped.
   *
   * Best-effort, like its sibling: the boot has succeeded either way, and
   * failing the provision because a status write did not land would be a lie
   * about the container.
   */
  private async markReady(workspaceId: string): Promise<void> {
    await this.deps.db
      .query(
        `UPDATE workspaces
            SET status = 'ready'
          WHERE id = $1 AND status = 'generating'`,
        [workspaceId],
      )
      .catch((err: unknown) => {
        this.deps.log.warn({ err, workspaceId }, 'workspace_mark_ready_failed');
        return undefined;
      });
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
