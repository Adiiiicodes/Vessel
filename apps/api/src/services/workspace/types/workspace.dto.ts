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
      // Accepted by the SCHEMA and refused by the HANDLER, on purpose. A 400
      // from the schema says "kind must be one of template, brief" and reads as
      // "import will never exist"; the handler's `import_not_supported` says
      // which path is missing and what to do instead.
      Type.Literal('import'),
    ]),
    template: Type.Optional(TemplateIdSchema),
    brief: Type.Optional(Type.String({ maxLength: 100_000 })),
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
