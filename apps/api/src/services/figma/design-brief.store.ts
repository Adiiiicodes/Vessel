// design-brief.store.ts — the one-shot handoff from an import to the next turn.
// (T107.)
//
// `POST /workspaces/:id/import/figma` puts the design INTO the workspace — the
// context JSON, the reference render, the exported assets, and `DESIGN.md` — and
// then has nothing to prompt with, because an import is not a turn. The user's
// next message is. So the import leaves the brief here and the next turn of that
// workspace claims it.
//
// WHY REDIS AND NOT A COLUMN. Three properties, and a column gives none of them
// cleanly. It is CLAIMED ONCE (a brief re-injected into every later turn spends
// its tokens forever and keeps telling a model that has already built the design
// to build it). It EXPIRES (a design imported and never used should not surface
// on a turn three weeks later). And it is CROSS-WORKER (the import may land on a
// different API worker from the turn). `GETDEL` — or the get/del pair below for
// a server that predates it — is exactly "claim once", atomically, without a
// migration or a nullable column that every other reader of `workspaces` then
// has to know to ignore.
//
// It is deliberately NOT the durable record of the import. That is the staged
// `/app/.figma/DESIGN.md`, which is in the workspace volume and survives
// everything: if the brief expires unclaimed, the design is still on disk and a
// user can tell the agent to read it. What is lost is only the automatic
// mention.

import type { Redis } from 'ioredis';

/** Namespaced with the rest of this deployment's keys. */
const KEY_PREFIX = 'vessel:design-brief:';

/**
 * A week. Long enough that "import the design, come back tomorrow, ask for the
 * homepage" works; short enough that a brief nobody used stops being a
 * surprise waiting inside an unrelated turn.
 */
export const DESIGN_BRIEF_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Ceiling on what gets stored, and therefore on what gets injected into a turn
 * prompt.
 *
 * `renderFigmaBuildSpecPrompt` is already bounded — it is written to be inlined
 * into the generation prompt — but that bound is the GENERATION's budget, and a
 * chat turn's prompt sits beside a warm session's whole history. 24 KB is the
 * same ceiling `file-patch.ts` puts on a diff, for the same reason: past it, the
 * thing being carried has stopped being context and started being the payload.
 */
export const DESIGN_BRIEF_MAX_CHARS = 24_000;

function keyFor(workspaceId: string): string {
  return `${KEY_PREFIX}${workspaceId}`;
}

/**
 * Leave a design brief for the next turn of this workspace. Overwrites: a
 * second import before the first was used means the second design is the one
 * the user is talking about.
 */
export async function putDesignBrief(
  redis: Redis,
  workspaceId: string,
  brief: string,
): Promise<void> {
  const trimmed = brief.trim();
  if (!trimmed) return;
  const bounded =
    trimmed.length > DESIGN_BRIEF_MAX_CHARS
      ? `${trimmed.slice(0, DESIGN_BRIEF_MAX_CHARS)}\n\n[design brief truncated — the full version is staged at /app/.figma/DESIGN.md]`
      : trimmed;
  await redis.setex(keyFor(workspaceId), DESIGN_BRIEF_TTL_SECONDS, bounded);
}

/**
 * Claim the brief, if there is one. Returns null when there is not.
 *
 * `getdel` when the server has it (Redis ≥ 6.2), a get + del otherwise. The
 * fallback is not atomic and does not need to be: the only race is two turns of
 * one workspace starting in the same millisecond, and the loser injecting a
 * brief twice is harmless where the loser injecting it forever would not be.
 */
export async function takeDesignBrief(redis: Redis, workspaceId: string): Promise<string | null> {
  const key = keyFor(workspaceId);
  const client = redis as Redis & { getdel?: (k: string) => Promise<string | null> };
  if (typeof client.getdel === 'function') {
    try {
      return await client.getdel(key);
    } catch {
      // An older server answers `ERR unknown command`; fall through.
    }
  }
  const value = await redis.get(key);
  if (value !== null) await redis.del(key);
  return value;
}

/** Is a brief waiting? A read that does NOT claim it — for a status surface. */
export async function peekDesignBrief(redis: Redis, workspaceId: string): Promise<boolean> {
  return (await redis.exists(keyFor(workspaceId))) === 1;
}
