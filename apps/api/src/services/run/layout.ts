// WHERE EACH LANE WRITES — single `/app`, or the two named subfolders of a dual.
//
// The layout is decided from the union of what the project ALREADY has and what
// this run targets, which is the only version of the question that survives a
// project growing a second lane. A single-lane project that adds the other one
// has to have its root content MOVED into its named subfolder before the new
// lane writes its own, and that incremental restructure is the one case that
// touches files rather than just deciding a path.
//
// The mover's identity has to match the entries' owner: `/app` is sticky and
// nothing in the sandbox can chown, so a restructure run as the wrong user fails
// on the first move with a permission error and half a workspace moved.

import {
  buildLayoutMarkerReadScript,
  buildLayoutMarkerWriteScript,
  buildLayoutReindexScript,
  buildPlanScript,
  classifyRestructureOutcome as classifyOutcome,
  parseLayoutMarker,
  type RestructurePlan,
} from '../sandbox/workspace-layout.js';
import type { ProjectEngine } from '../project/types/project.types.js';
import type { Lane, SandboxPipelineService } from '../sandbox/pipeline.service.js';

/** Classify the EXISTING half of a cloned repo from a /app marker probe: an
 *  Expo / React-Native repo (`expo` in the probe) ⇒ Dax (mobile); else Anton. */
export function existingEngineFromWorkspaceProbe(probeStdout: string): ProjectEngine {
  return /\bexpo\b/i.test(probeStdout) ? 'mobile' : 'web';
}

/** The two named subfolders a DUAL (web+mobile) ENGINE layout uses — the dirs an
 *  engine writes to. `/app/backend` is a third sibling the restructure can create
 *  for a cloned monorepo's own backend, but no engine targets it; the full list
 *  lives in workspace-layout's APP_LAYOUT_DIRS. */
export const DUAL_LAYOUT_SUBDIRS = ['website', 'mobile-app'] as const;

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type LayoutDeps = Pick<
  SandboxPipelineService,
  | 'container'
  | 'detectWorkspaceUser'
  | 'log'
  | 'makeExec'
>;

/** Expand a stored `ProjectEngine` into the set of concrete engines it owns. */
export function expandEngine(engine: ProjectEngine | null | undefined): Set<Lane> {
  if (engine === 'both') return new Set<Lane>(['web', 'mobile']);
  if (engine === 'web' || engine === 'mobile') return new Set<Lane>([engine]);
  return new Set<Lane>();
}

/**
 * Decide the per-engine output-dir layout for this run.
 *
 * `finalSet` is the union of the project's EXISTING engine(s) and the engine(s)
 * this run targets ('both' expands to {anton,dax}). When the final set holds
 * BOTH web (anton) and mobile (dax) the project is DUAL and each engine writes
 * its named subfolder (anton→/app/website, dax→/app/mobile-app); otherwise it
 * is single and writes /app.
 *
 * `restructureFrom` is set ONLY for the incremental SINGLE→DUAL transition: a
 * project that previously generated exactly one engine at the /app root and is
 * now adding the other. The existing root content must be moved into its named
 * subfolder ('website' if the prior lane was web, else 'mobile-app')
 * BEFORE the new engine writes its own subfolder. Null when no move is needed
 * (already dual, staying single, or no prior engine).
 */
export function decideOutputLayout(
  existingEngine: ProjectEngine | null,
  targetEngines: Lane[],
): {
  finalEngine: ProjectEngine;
  isDual: boolean;
  outputDirFor: (engine: Lane) => string;
  restructureFrom: 'website' | 'mobile-app' | null;
} {
  const existing = expandEngine(existingEngine);
  const finalSet = new Set<Lane>([...existing, ...targetEngines]);
  const isDual = finalSet.has('web') && finalSet.has('mobile');
  const finalEngine: ProjectEngine = isDual
    ? 'both'
    : finalSet.has('mobile')
      ? 'mobile'
      : 'web';
  const outputDirFor = (engine: Lane): string =>
    isDual ? (engine === 'web' ? '/app/website' : '/app/mobile-app') : '/app';

  // Incremental restructure only when the project WAS single (exactly one
  // prior engine, its content at /app root) and this run makes it dual. If it
  // was already dual, or stays single, the /app root is already in the right
  // shape.
  let restructureFrom: 'website' | 'mobile-app' | null = null;
  const wasSingle = existing.size === 1;
  if (isDual && wasSingle) {
    restructureFrom = existing.has('web') ? 'website' : 'mobile-app';
  }

  return { finalEngine, isDual, outputDirFor, restructureFrom };
}

/**
 * B-M3-05 — detect the EXISTING half of a partial-gen's cloned /app so
 * decideOutputLayout can pick web+mobile DUAL when the gap adds the other half.
 * An Expo/React-Native repo (app.json present, or an `expo`/`react-native` dep)
 * ⇒ Dax (mobile); anything else ⇒ Anton (web/backend). Never throws.
 */
export async function detectExistingEngineFromWorkspace(deps: LayoutDeps, containerId: string): Promise<ProjectEngine> {
  try {
    const r = await deps.container.execCapture(
      containerId,
      'if [ -f /app/app.json ] || grep -qE \'"(expo|react-native)"[[:space:]]*:\' /app/package.json 2>/dev/null; ' +
        'then echo expo; else echo web; fi',
    );
    return existingEngineFromWorkspaceProbe(r.stdout);
  } catch (err) {
    deps.log.warn({ err, containerId }, 'detect_existing_engine_failed');
    return 'web';
  }
}

/**
 * Incremental SINGLE→DUAL restructure: lay the existing /app content out as
 * NAMED SIBLINGS so the new engine can write its own dir beside it.
 *
 *   plan 'whole' → /app/<subdir>                     (unchanged behaviour)
 *   plan 'split' → /app/website + /app/backend        (cloned monorepo)
 *
 * The split exists because a cloned MERN monorepo used to end up as
 * /app/website/{frontend,backend} — the user's backend NESTED inside a dir
 * called "website". See workspace-layout.ts for the full mapping rationale.
 *
 * Idempotent: the persisted marker short-circuits a re-run, and the move scripts
 * skip the sibling dirs so a partially-applied layout is never re-nested.
 *
 * FAILS THE GENERATION rather than continuing (P3). It used to log-and-continue,
 * which is how production shipped a half-restructured tree: the moves were all
 * EPERM (see buildRestructureScript for the sticky-bit/root analysis) yet the
 * run carried on and both engines built on a layout where the web app was still
 * at the root AND a `/app/website` existed. A corrupt layout produces a
 * plausible-looking but wrong build, which is strictly worse than a clear error.
 */
export async function restructureExistingEngineDir(
  deps: LayoutDeps,
  containerId: string,
  plan: RestructurePlan,
  log: { projectId: string; generationId: string },
): Promise<void> {
  const subdir = plan.kind === 'whole' ? plan.subdir : 'website';
  // ALREADY DONE? The marker is written only after a verified move, so its
  // presence is the one authoritative "this workspace is already laid out"
  // signal — stronger than the scripts' own skip-the-sibling-dirs guard, which
  // cannot tell a finished split from a half-finished one.
  const existing = parseLayoutMarker(
    await deps.makeExec(containerId)(buildLayoutMarkerReadScript()).catch(() => ''),
  );
  if (existing) {
    deps.log.info(
      { ...log, containerId, gitRoot: existing.gitRoot, moves: existing.moves },
      'incremental_restructure_already_applied',
    );
    return;
  }
  // T042: no ownership probe. /app is owned by ONE user and is not sticky, so
  // the workspace owner can rename anything in it.
  //
  // What this replaces: /app was root-owned mode 1777, and the sticky bit
  // permits a rename only to the entry's OWNER — with no capability exempting
  // root. So the mover had to BE the owner, and the owner differed by
  // provenance: greenfield was uid 1100, a clone by an older build was root.
  // `chooseRestructureUser` probed the entries and picked the majority uid,
  // warning when the tree was mixed and no single identity could move it all.
  // With one owner there is no majority to compute and no mixed case to warn
  // about.
  const user = await deps.detectWorkspaceUser(containerId);
  // An EMPTY sibling dir is the fingerprint of a PRIOR failed attempt: the
  // `mkdir` succeeded and every `mv` after it failed. One sweep as the owner
  // clears it — /app is no longer sticky, so this no longer needs a second
  // pass as root to cover whichever identity created it. `rmdir` refuses a
  // non-empty dir, so a real prior restructure is never touched. Best-effort.
  // A SPLIT additionally needs /app/website + /app/backend absent, because its
  // moves are plain renames: an existing destination would nest the source
  // inside it, which is the exact bug this layout removes.
  const targets = plan.kind === 'whole' ? [subdir] : ['website', 'backend'];
  const rmdir = targets.map((d) => `rmdir /app/${d} 2>/dev/null`).join('; ') + '; true';
  await deps.makeExec(containerId, user)(rmdir).catch(() => undefined);
  // Run the mkdir AND the moves as that one identity, in a single script — the
  // destination dir must be owned by whoever renames the entries into it.
  const out = await deps.makeExec(containerId, user)(buildPlanScript(plan)).catch(
    (err: unknown) => `exec_failed: ${String(err)}`,
  );
  const outcome = classifyOutcome(out);
  if (!outcome.ok) {
    deps.log.error(
      { ...log, containerId, plan: plan.kind, subdir, user, ...outcome, out: out.slice(-1200) },
      'incremental_restructure_failed',
    );
    throw new Error(
      `Failed to restructure /app into ${targets.map((d) => `/app/${d}`).join(' + ')} ` +
        `(exit=${String(outcome.exitCode)}, unmoved: ${outcome.leftover.join(', ') || 'unknown'}). ` +
        `The workspace layout would be corrupt, so the generation is aborted.`,
    );
  }
  // A SPLIT leaves .git at /app while its worktree content moved into sibling
  // dirs, so git would report the whole repo deleted and an unrelated tree
  // appeared. Re-syncing the index turns that into RENAMES, which delivery can
  // cancel out against the recorded mapping. Best-effort: without it the PR is
  // noisy, never wrong.
  if (plan.kind === 'split') {
    const reindex = await deps.makeExec(containerId, user)(
      buildLayoutReindexScript(plan.marker.gitRoot),
    ).catch((err: unknown) => `exec_failed: ${String(err)}`);
    if (!/__LAYOUT_REINDEX_EXIT=0/.test(reindex)) {
      deps.log.warn(
        { ...log, containerId, out: reindex.slice(-600) },
        'incremental_restructure_reindex_failed',
      );
    }
  }
  // Persist the mapping LAST: delivery reverses it to put the user's own repo
  // paths back on the PR, and every consumer treats its absence as "no
  // restructure happened", so it must only exist once the move truly succeeded.
  const marker = await deps.makeExec(containerId, user)(
    buildLayoutMarkerWriteScript(plan.marker),
  ).catch((err: unknown) => `exec_failed: ${String(err)}`);
  if (!/__LAYOUT_MARKER_EXIT=0/.test(marker)) {
    deps.log.warn(
      { ...log, containerId, out: marker.slice(-600) },
      'incremental_restructure_marker_write_failed',
    );
  }
  deps.log.info(
    { ...log, containerId, plan: plan.kind, user, moves: plan.marker.moves },
    'incremental_restructure_done',
  );
}
