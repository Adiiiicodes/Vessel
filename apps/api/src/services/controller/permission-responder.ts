// permission-responder.ts — who answers the agent's permission asks, and how.
//
// WHY THIS FILE EXISTS. The harness's permission model (inherited from opencode,
// which assumed a human at a TUI) evaluates the ruleset, and on `ask` it parks
// the tool call on a promise that ONLY `POST /permission/:id/reply` can settle
// (packages/astra/src/permission/ask.ts). An unanswered ask is not a
// prompt — it is an unbounded wait with no log line, no event, and no timeout of
// its own.
//
// It happened. Generation 70db5940 (2026-08-03) entered the `drizzle-neon` skill,
// asked to read `app/.env.local`, and emitted nothing at all for the next 12m06s;
// the run ended only because its container was destroyed underneath it, having
// spent $0.65 and produced no app.
//
// T098 SPLITS THAT INTO TWO CASES, because until now there was only one and it
// was the wrong one to generalise from.
//
//   `user`  — a thread turn driven from the IDE. Somebody IS watching. The ask
//             becomes a `permission_asked` frame, the answer comes back on
//             `POST /runs/:id/permissions/:permissionId`, and the driver's only
//             job is to keep the turn bounded while the human thinks.
//   `auto`  — a headless run: the generation pipeline, `intent:'build'` off the
//             old `/generate/*` path, anything flagged `headless`. Nobody is
//             watching, so the alternatives are refuse and wait forever, and
//             waiting forever is not one. This module answers in milliseconds.
//
// The AUTO path below is unchanged in behaviour and stays as the net under the
// policy: whatever asks, for whatever reason, gets an answer. It is deliberately
// independent of the config ruleset, because the failure mode is silent and the
// next reachable `ask` will not announce itself — a harness upgrade that adds
// one, or a rule set we did not enumerate, must degrade into a visible error
// rather than into 12 minutes of nothing.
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

/**
 * Who answers this turn's permission asks.
 *
 * Defaults to `auto` everywhere it is not stated, which is the whole point: the
 * generation pipeline and every pre-existing call site keep the behaviour they
 * were verified with, and only a caller that knows a human is watching opts in.
 */
export type PermissionMode = 'auto' | 'user';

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
  /**
   * The tool call this ask is blocking, when opencode named one.
   *
   * opencode injects `tool: { messageID, callID }` into the request server-side
   * (session/tools.ts), and `callID` is the SAME id `stream-map.ts` puts on
   * `tool_call`. Carrying it through is what lets a panel attach the dialog to
   * the step it is about instead of floating it beside the transcript.
   */
  callId?: string;
  /**
   * Tool-specific detail, verbatim. opencode types it `Record<string, unknown>`
   * and every tool fills it differently — `edit` gives `{ filepath, diff }`,
   * `bash` gives `{ command }`, `external_directory` gives
   * `{ command, directories }`, `webfetch` gives `{ url }`, `read` gives `{}`.
   * `describePermissionAsk` is the one place that knows those shapes.
   */
  metadata?: Record<string, unknown>;
  /**
   * The patterns a `reply: 'always'` would approve for the rest of the session.
   *
   * Surfaced so a dialog can say what "always" actually commits to. Answering
   * `always` on `{ patterns: ['app/.env.local'], always: ['*'] }` approves every
   * read for the session, not that one file, and a user cannot consent to that
   * without being shown it.
   */
  always?: string[];
}

/** The human-readable shape of one ask, for the `permission_asked` frame. */
export interface PermissionAskDetail {
  path?: string;
  command?: string;
  url?: string;
  /** The proposed change, when the ask is about an edit. Bounded. */
  diff?: string;
  summary: string;
}

/**
 * Actions the HEADLESS responder answers YES to.
 *
 * `read` — the workspace belongs to the engine. /app is a scratch checkout the
 * platform staged and provisioned, including the credentials in `.env.local`
 * that the engine is explicitly told to use. This is what keeps a headless
 * generation working now that `opencode-config.ts` no longer blanket-allows
 * dotenv reads: the RULE went back to opencode's default `ask`, and on a run
 * with nobody watching this net answers it.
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

/** How much of an edit's diff a `permission_asked` frame carries. */
export const MAX_ASK_DIFF_CHARS = 8_000;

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

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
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
 *
 * The optional fields are added only when the event carried them, so an ask
 * from a leaner payload is the same object it always was.
 */
export function parsePermissionAsk(ev: AstraEvent): PermissionAsk | null {
  if (ev.type !== 'permission.asked' && ev.type !== 'permission.v2.asked') return null;
  const p = ev.properties;
  const id = p['id'];
  if (typeof id !== 'string' || id.length === 0) return null;
  const action = p['permission'] ?? p['action'];
  const sessionId = p['sessionID'];
  const metadata = record(p['metadata']);
  const callId = str(record(p['tool'])?.['callID']);
  const always = stringList(p['always']);
  return {
    id,
    sessionId: typeof sessionId === 'string' ? sessionId : null,
    action: typeof action === 'string' ? action : 'unknown',
    resources: [...stringList(p['patterns']), ...stringList(p['resources'])],
    ...(callId ? { callId } : {}),
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(always.length > 0 ? { always } : {}),
  };
}

/** Decode a `permission.replied` event's request id, or null. */
export function parsePermissionReply(ev: AstraEvent): string | null {
  if (ev.type !== 'permission.replied' && ev.type !== 'permission.v2.replied') return null;
  const id = ev.properties['requestID'] ?? ev.properties['id'];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * Decode WHAT was replied, when the event says. Null ⇒ it did not.
 *
 * `permission.replied` carries `{ sessionID, requestID, reply }`, and the reply
 * is the only place the decision exists for an ask somebody else answered — the
 * route replies to opencode directly rather than routing back through the
 * driver, so this event is how the driver learns the outcome it reports.
 */
export function parsePermissionReplyDecision(ev: AstraEvent): PermissionReply | null {
  if (ev.type !== 'permission.replied' && ev.type !== 'permission.v2.replied') return null;
  const reply = ev.properties['reply'] ?? ev.properties['response'];
  return reply === 'once' || reply === 'always' || reply === 'reject' ? reply : null;
}

/**
 * What the AUTOMATIC responder answers. Headless runs only.
 *
 * `once`, never `always`: `always` pushes an approval into the session's
 * ruleset, which outlives the tool call and would silently widen the policy of
 * everything after it in the same turn. A machine has no business making that
 * choice; a user answering the dialog does, which is why `always` IS on the
 * route's accepted vocabulary and is not on this one.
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
 * Turn one ask into something a person can answer without knowing opencode.
 *
 * Every branch reads `metadata`, which is where opencode puts the only detail
 * that distinguishes "the agent wants to run a command" from "the agent wants to
 * run `rm -rf /`". `patterns` alone is not enough: a `bash` ask's patterns are
 * the matched globs, not the command line.
 */
export function describePermissionAsk(ask: PermissionAsk): PermissionAskDetail {
  const meta = ask.metadata ?? {};
  const command = str(meta['command']);
  const url = str(meta['url']);
  const path = str(meta['filepath']) ?? str(meta['filePath']) ?? str(meta['path']);
  const rawDiff = str(meta['diff']);
  const diff =
    rawDiff && rawDiff.length > MAX_ASK_DIFF_CHARS
      ? `${rawDiff.slice(0, MAX_ASK_DIFF_CHARS)}\n… diff truncated`
      : rawDiff;

  // The first resource is the one a one-line summary can show; `read` and `edit`
  // asks carry exactly one, and a multi-pattern ask says how many more there are
  // rather than pretending the first is the whole of it.
  const first = path ?? command ?? url ?? ask.resources[0];
  const extra = ask.resources.length > 1 ? ` (+${ask.resources.length - 1} more)` : '';
  const summary = first ? `${ask.action}: ${first}${extra}` : ask.action;

  return {
    ...(path ? { path } : {}),
    ...(command ? { command } : {}),
    ...(url ? { url } : {}),
    ...(diff ? { diff } : {}),
    summary,
  };
}

/**
 * The message sent back with an AUTOMATIC rejection, so the model is told WHY
 * and what to do instead rather than just being refused. Without it the model's
 * only signal is "the user said no" from a user who does not exist, and the
 * usual response to that is to try the same call again.
 */
export function rejectionFeedback(ask: PermissionAsk): string {
  const what = ask.resources.length > 0 ? ` (${ask.resources.slice(0, 3).join(', ')})` : '';
  return (
    `This is an automated build with no interactive operator, so "${ask.action}"${what} ` +
    `cannot be approved. Do not retry it — take a different approach that stays inside ` +
    `the workspace, and if there is no such approach, say so in your final message.`
  );
}

/**
 * The message sent with a rejection a PERSON chose.
 *
 * Different words for a different fact, and the difference matters to the model.
 * The automatic text says "nobody can approve this, stop asking"; a user's
 * refusal is a decision about this project that the model should adapt to and
 * report back on, not treat as a broken environment.
 */
export function userRejectionFeedback(ask: PermissionAsk): string {
  const what = ask.resources.length > 0 ? ` (${ask.resources.slice(0, 3).join(', ')})` : '';
  return (
    `The user declined "${ask.action}"${what}. Do not retry it. Continue the task another ` +
    `way if you can, and tell the user plainly what you could not do and why it mattered.`
  );
}
