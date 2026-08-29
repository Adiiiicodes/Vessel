// TypeBox schemas for the /workspaces routes.
//
// "Workspace" is the WIRE name for a `projects` row. The table was deliberately
// not renamed (see .agent/memory.md) — the DB keeps its names, the new route
// paths and JSON use the product's word.

import { Type, type Static } from '@sinclair/typebox';

import { TEMPLATE_IDS } from '../template-catalog.js';

/** A workspace as GET /workspaces reports it. */
export const WorkspaceSummarySchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  // Type.String(), not the status union from project.dto.ts. fast-json-stringify
  // rejects an enum value it does not know and 500s the WHOLE list; this route's
  // job is to list workspaces, not to police the status vocabulary.
  status: Type.String(),
  teamId: Type.Union([Type.String(), Type.Null()]),
  // WHY the caller can see it. 'owner' = `projects.user_id` is them; 'team' =
  // they reach it through `projects.team_id`. A client needs the distinction
  // because the destructive affordances (delete, rename, stop) are owner-only.
  access: Type.Union([Type.Literal('owner'), Type.Literal('team')]),
  lastActivityAt: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.Union([Type.String(), Type.Null()]),
});
export type WorkspaceSummary = Static<typeof WorkspaceSummarySchema>;

/**
 * A BARE ARRAY, not `{ workspaces: [...] }`. The list is the whole response;
 * there is no cursor or total to carry alongside it (see the LIST_CAP comment
 * in workspace.repository.ts), so a wrapper would be a level of nesting that
 * exists only to be unwrapped.
 */
export const WorkspaceListResponseSchema = Type.Array(WorkspaceSummarySchema);

// ── POST /workspaces (T105) ──────────────────────────────────────────────────

/**
 * The template vocabulary is generated from the catalogue rather than written
 * out again, so a seventh template is one entry in one file. The DATABASE
 * deliberately does not CHECK `workspaces.template`
 * (docs/specs/workspaces-threads-runs.md §1.1) — which makes this schema, plus
 * `isTemplateId` in the service, the only place a bad name is stopped.
 */
export const TemplateIdSchema = Type.Union(
  TEMPLATE_IDS.map((id) => Type.Literal(id)),
);

export const CreateWorkspaceBodySchema = Type.Object(
  {
    /** Optional. Falls back to the template's label, or the brief's first clause. */
    name: Type.Optional(Type.String({ maxLength: 200 })),
    kind: Type.Union([
      Type.Literal('template'),
      Type.Literal('brief'),
      // T105 accepted this in the schema and refused it in the handler, with a
      // sentence naming the path that would carry it. T108 is that path.
      Type.Literal('import'),
    ]),
    template: Type.Optional(TemplateIdSchema),
    /**
     * The brief for `kind: 'brief'`, and the OPTIONAL first instruction for
     * `kind: 'import'` — where it is prefixed with the existing-code context so
     * the agent extends the repository instead of scaffolding over it. An import
     * with no brief starts no run and spends nothing.
     */
    brief: Type.Optional(Type.String({ maxLength: 100_000 })),
    /**
     * Required for `kind: 'import'`.
     *
     * The URL is validated in the HANDLER rather than by a `format` here, so the
     * refusal is one sentence naming what is accepted ("only public GitHub
     * repositories") instead of ajv's report on a pattern. `additionalProperties:
     * false` matches the outer body: a typo'd `ref` should be a 400, not a
     * silently ignored field that clones the wrong branch.
     */
    source: Type.Optional(
      Type.Object(
        {
          url: Type.String({ minLength: 1, maxLength: 500 }),
          /** Absent means the remote's default branch, resolved at clone time. */
          branch: Type.Optional(Type.String({ minLength: 1, maxLength: 250 })),
        },
        { additionalProperties: false },
      ),
    ),
    target: Type.Optional(
      Type.Union([Type.Literal('web'), Type.Literal('mobile'), Type.Literal('both')]),
    ),
    /** A team the caller belongs to. Anything else is a 404, never a 403. */
    teamId: Type.Optional(Type.Union([Type.String({ format: 'uuid' }), Type.Null()])),
  },
  { additionalProperties: false },
);
export type CreateWorkspaceBody = Static<typeof CreateWorkspaceBodySchema>;

const RunConfigPortSchema = Type.Object({
  name: Type.String(),
  port: Type.Integer(),
  visibility: Type.Union([
    Type.Literal('private'),
    Type.Literal('team'),
    Type.Literal('public'),
  ]),
});

export const RunConfigSchema = Type.Object({
  devCommand: Type.Union([Type.String(), Type.Null()]),
  ports: Type.Array(RunConfigPortSchema),
});

export const CreatedWorkspaceSchema = Type.Object({
  id: Type.String(),
  title: Type.String(),
  status: Type.String(),
  kind: Type.String(),
  template: Type.Union([Type.String(), Type.Null()]),
  engine: Type.Union([Type.String(), Type.Null()]),
  teamId: Type.Union([Type.String(), Type.Null()]),
  rootPath: Type.String(),
  runConfig: RunConfigSchema,
  createdAt: Type.Union([Type.String(), Type.Null()]),
});

// ── GET /workspaces/:id/analysis (T108) ──────────────────────────────────────

const ImportGapSchema = Type.Object({
  code: Type.String(),
  detail: Type.String(),
});

/**
 * What one read of an imported repository found.
 *
 * `analysis` IS DELIBERATELY UNTYPED HERE, and it is the one place in this file
 * that departs from "declare every field". It carries the static
 * `AnalysisResult` — routes, client calls, tables, auth, ranked gaps, six nested
 * shapes defined in `generation/types/partial-gen.types.ts` and capped at 300
 * entries each. Restating that here would be a second definition of a contract
 * that already has one, kept in sync by hand, whose only failure mode is
 * fast-json-stringify silently dropping whichever field was forgotten. An
 * unconstrained subtree is serialized with JSON.stringify, which is exactly what
 * is wanted for a document read whole by one client.
 *
 * Everything ABOVE it is the summary a panel actually renders, and every one of
 * those fields is declared.
 */
export const WorkspaceAnalysisResponseSchema = Type.Object({
  workspaceId: Type.String(),
  repo: Type.Object({
    url: Type.String(),
    fullName: Type.String(),
    branch: Type.String(),
    commit: Type.Union([Type.String(), Type.Null()]),
  }),
  fileCount: Type.Integer(),
  /** How many container executions the read cost. One. */
  execCount: Type.Integer(),
  readMs: Type.Integer(),
  analysisMs: Type.Integer(),
  stack: Type.Object({
    id: Type.String(),
    label: Type.String(),
    reason: Type.String(),
    languages: Type.Array(Type.String()),
    frameworks: Type.Array(Type.String()),
    packageManager: Type.Union([Type.String(), Type.Null()]),
    database: Type.Union([Type.String(), Type.Null()]),
    styling: Type.Union([Type.String(), Type.Null()]),
  }),
  projectType: Type.String(),
  scripts: Type.Object({
    dev: Type.Optional(Type.String()),
    build: Type.Optional(Type.String()),
    typecheck: Type.Optional(Type.String()),
    lint: Type.Optional(Type.String()),
    test: Type.Optional(Type.String()),
  }),
  devServer: Type.Object({
    command: Type.String(),
    cwd: Type.String(),
    expectedPort: Type.Integer(),
    label: Type.String(),
  }),
  present: Type.Object({
    routes: Type.Integer(),
    clientCalls: Type.Integer(),
    dbTables: Type.Integer(),
    auth: Type.Union([Type.String(), Type.Null()]),
    modules: Type.Array(Type.String()),
  }),
  gaps: Type.Array(ImportGapSchema),
  analysis: Type.Any(),
});

/**
 * WHAT `POST /workspaces` ACTUALLY ANSWERS, and it answers it in seconds.
 *
 * The create used to block until the dev server replied — one to twelve minutes
 * — and the honest observation from T105 is that a request that long is a
 * request a client can lose, after which the workspace exists, holds a
 * container, and has an id nobody knows. So the row is written, the id goes
 * out, and the boot happens behind it.
 *
 * `previewUrl` IS NULL HERE and it is declared rather than omitted, because the
 * field is what a client would reach for and its absence would read as a bug in
 * the response rather than as "there is no preview yet". There cannot be one: no
 * container has been claimed at the moment this is sent, so no port has been
 * assigned to build a URL out of. The same goes for `previewUrlWithToken` — a
 * preview token is signed against a lane that does not exist yet.
 *
 * `provisioning: true` is the word the wire uses for a state the DATABASE calls
 * `generating`. See `WorkspaceService.begin` for why no fifth status value was
 * added to `workspaces_status_check` to make those two agree.
 */
export const CreateWorkspaceAcceptedResponseSchema = Type.Object({
  workspace: CreatedWorkspaceSchema,
  previewUrl: Type.Null(),
  previewUrlWithToken: Type.Null(),
  /** Always present: a workspace is created with the thread its agent panel opens. */
  thread: Type.Object({ id: Type.String() }),
  provisioning: Type.Boolean(),
  /**
   * Where to watch it come up. Named rather than left for the client to
   * assemble, because the poll is now the only way anyone learns how the
   * create went — and the hub's `workspace:status` frames say the same thing
   * without a poll.
   */
  statusUrl: Type.String(),
});

/**
 * EVERY field the handler sends has to be declared here.
 * fast-json-stringify silently DROPS anything a response schema does not name
 * — which is the note at the top of `apps/web/src/app/dashboard/types.ts`, and
 * it is how a client comes to read `undefined` off a field the handler is
 * demonstrably sending.
 */
export const CreateWorkspaceResponseSchema = Type.Object({
  workspace: CreatedWorkspaceSchema,
  /**
   * The preview lane, or null when no `PREVIEW_HOST_SUFFIX` is configured.
   * The lane is PRIVATE, so this URL answers 401 on its own — see
   * `previewUrlWithToken`.
   */
  previewUrl: Type.Union([Type.String(), Type.Null()]),
  /**
   * The same URL carrying a signed preview token as a query parameter, which is
   * the path a real client takes when the preview cookie would be cross-site.
   * Null when `PREVIEW_TOKEN_SECRET` is unset.
   */
  previewUrlWithToken: Type.Union([Type.String(), Type.Null()]),
  previewPort: Type.Integer(),
  /** Always present: a workspace is created with the thread its agent panel opens. */
  thread: Type.Object({ id: Type.String() }),
  /** The first run of a brief workspace, when one started. */
  run: Type.Union([Type.Object({ id: Type.String() }), Type.Null()]),
  firstRun: Type.Union([
    Type.Literal('started'),
    Type.Literal('deferred'),
    Type.Literal('failed'),
    Type.Literal('not_applicable'),
  ]),
  database: Type.Union([
    Type.Literal('none'),
    Type.Literal('provisioned'),
    Type.Literal('unprovisioned'),
  ]),
  timings: Type.Object({
    claimMs: Type.Integer(),
    stageMs: Type.Integer(),
    bootMs: Type.Integer(),
    totalMs: Type.Integer(),
  }),
});
