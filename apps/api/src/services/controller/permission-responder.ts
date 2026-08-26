// permission-responder.ts — the host-side answer to opencode's permission asks.
//
// WHY THIS FILE EXISTS. opencode's permission model assumes a human at a TUI:
// `Permission.ask` evaluates the ruleset, and on `ask` it parks the tool call on
// a Deferred that ONLY `POST /permission/:id/reply` can settle
// (Astra/packages/opencode/src/permission/index.ts). In this sandbox nobody is
// watching. An unanswered ask is therefore not a prompt — it is an unbounded
// wait with no log line, no event, and no timeout of its own.
//
// It happened. Generation 70db5940 (2026-08-03) entered the `drizzle-neon` skill,
// asked to read `app/.env.local`, and emitted nothing at all for the next 12m06s;
// the run ended only because its container was destroyed underneath it, having
// spent $0.65 and produced no app.
//
// `opencode-config.ts` removes the rule that caused THAT one. This module is the
// net under the policy: whatever asks, for whatever reason, gets an answer within
// milliseconds. It is deliberately independent of the policy, because the failure
// mode is silent and the next reachable `ask` will not announce itself — a
// harness upgrade that adds one, or a rule set we did not enumerate, must degrade
// into a visible error rather than into 12 minutes of nothing.
//
// > [!note] KNOWN LIMIT — asks from a not-yet-adopted CHILD session.
// > The driver answers asks that reach `handleEvent`, and `OpencodeClient.
// > subscribeEvents` only delivers events for our session and its adopted
// > descendants; a subagent's event that arrives before the `session.created`
// > announcing its parentID is buffered and replayed on adoption. So a subagent
// > ask is answered a beat late, and one from a session that is never adopted is
// > never answered here — deliberately, because on a dual (web+mobile) run two
// > drivers share one opencode server and the second replier would get a 404.
// > A parent blocked on such an ask is still bounded, but only by the tool
// > ceiling, not by the ask fuse. If that is ever observed, the fix is to
// > deliver permission events unscoped AND make a losing reply distinguishable
// > from a broken one — not to widen the scope filter.

import type { AstraEvent } from './types.js';

/** opencode's V1 reply vocabulary (`PermissionV1.Reply`). */
export type PermissionReply = 'once' | 'always' | 'reject';

/** A permission request, normalized across the V1 and V2 event shapes. */
export interface PermissionAsk {
  /** Request id — the path segment `POST /permission/:id/reply` needs. */
  id: string;
  /** Owning session, when the event carries one. */
  sessionId: string | null;
  /** The action being asked about: `read`, `edit`, `bash`, `doom_loop`, … */
  action: string;
  /** What it is being asked about (paths, globs, tool names). */
  resources: string[];
}

/**
 * Actions this sandbox answers YES to.
 *
 * `read` — the workspace belongs to the engine. /app is a scratch checkout the
 * platform staged and provisioned, including the credentials in `.env.local`
 * that the engine is explicitly told to use. Reads outside the worktree never
 * reach a `read` rule at all: `tool/read.ts` asserts `external_directory` first,
 * and the sealed config denies everything but `/opt/resources/*`. So "yes to
 * read" already means "yes to reading /app", not "yes to reading the host".
 *
 * `doom_loop` — opencode raises this after three identical consecutive tool
 * calls, from the STREAM PROCESSOR rather than from inside a tool, so a
 * rejection surfaces outside any tool error boundary and would likely take the
 * whole turn down. A human answers this one "yes, carry on" and the loop stays
 * bounded by our spend cap and stall arm, which is the behaviour we want and the
 * behaviour we can predict. Refusing it is a change of harness semantics, not a
 * safety improvement.
 *
 * Everything else is rejected — see `decidePermissionAsk`.
 */
export const AUTO_ALLOWED_ACTIONS: ReadonlySet<string> = new Set(['read', 'doom_loop']);

/**
 * Read a string array off an event payload, tolerating a bare string.
 * The V1 and V2 permission events spell the same field differently
 * (`patterns` vs `resources`), and neither shape is worth failing over.
 */
function stringList(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

/**
 * Decode a permission-ask event, or null when this is not one.
 *
 * Handles BOTH event vocabularies on purpose. V1 (`permission.asked`, what the
 * driven surface emits today) carries `{ id, sessionID, permission, patterns }`;
 * V2 (`permission.v2.asked`) carries `{ id, sessionID, action, resources }`. We
 * drive V1, but an ask we fail to recognise is an ask we fail to answer, and the
 * cost of that is measured in silent minutes — so both are parsed, and the
 * unknown-shape case still yields an id we can time out on.
 */
export function parsePermissionAsk(ev: AstraEvent): PermissionAsk | null {
  if (ev.type !== 'permission.asked' && ev.type !== 'permission.v2.asked') return null;
  const p = ev.properties;
  const id = p['id'];
  if (typeof id !== 'string' || id.length === 0) return null;
  const action = p['permission'] ?? p['action'];
  const sessionId = p['sessionID'];
  return {
    id,
    sessionId: typeof sessionId === 'string' ? sessionId : null,
    action: typeof action === 'string' ? action : 'unknown',
    resources: [...stringList(p['patterns']), ...stringList(p['resources'])],
  };
}

/** Decode a `permission.replied` event's request id, or null. */
export function parsePermissionReply(ev: AstraEvent): string | null {
  if (ev.type !== 'permission.replied' && ev.type !== 'permission.v2.replied') return null;
  const id = ev.properties['requestID'] ?? ev.properties['id'];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * What to answer.
 *
 * `once`, never `always`: `always` writes a saved approval into the project's
 * permission store, which outlives the turn and would silently widen the policy
 * of every later run against that project. The decision belongs in
 * `opencode-config.ts`, in version control, where it can be read — not in a
 * side-effect of whatever a model happened to ask for once.
 *
 * `reject` for everything else is the safe direction AND the loud one: opencode
 * turns it into `PermissionRejectedError`, whose message ("The user rejected
 * permission to use this specific tool call") reaches the model as a tool error.
 * The turn carries on and the caller gets a finding, instead of the run wedging.
 */
export function decidePermissionAsk(ask: PermissionAsk): PermissionReply {
  return AUTO_ALLOWED_ACTIONS.has(ask.action) ? 'once' : 'reject';
}

/**
 * The message sent back with a rejection, so the model is told WHY and what to
 * do instead rather than just being refused. Without it the model's only signal
 * is "the user said no" from a user who does not exist, and the usual response
 * to that is to try the same call again.
 */
export function rejectionFeedback(ask: PermissionAsk): string {
  const what = ask.resources.length > 0 ? ` (${ask.resources.slice(0, 3).join(', ')})` : '';
  return (
    `This is an automated build with no interactive operator, so "${ask.action}"${what} ` +
    `cannot be approved. Do not retry it — take a different approach that stays inside ` +
    `the workspace, and if there is no such approach, say so in your final message.`
  );
}
