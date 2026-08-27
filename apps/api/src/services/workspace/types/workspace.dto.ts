// TypeBox schemas for the /workspaces routes.
//
// "Workspace" is the WIRE name for a `projects` row. The table was deliberately
// not renamed (see .agent/memory.md) — the DB keeps its names, the new route
// paths and JSON use the product's word.

import { Type, type Static } from '@sinclair/typebox';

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
