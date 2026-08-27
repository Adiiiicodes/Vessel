// Sibling workspace layout for a CLONED repo that goes dual (web + mobile).
//
// ── THE PROBLEM ────────────────────────────────────────────────────────────────
// `restructureExistingEngineDir` used to move the ENTIRE cloned repo into
// `/app/website` whenever a previously-single project gained a second engine. For
// a MERN-style monorepo (`frontend/` + `backend/`) that produced
// `/app/website/{frontend,backend}` — the user's backend NESTED inside a directory
// called "website", which is wrong on its face and hides the backend from every
// consumer that reasons about named app dirs (dehydrate, resume boot, previews).
//
// The target is SIBLINGS:
//   /app/website     the frontend
//   /app/backend     the recognized backend workspace
//   /app/mobile-app  the engine's new Expo app
//
// ── THE SHAPE (and why the mapping has to be persisted) ────────────────────────
// Moving a workspace changes the path of every file in it, and delivery must open
// a PR against the USER'S paths — `frontend/src/a.ts`, not `website/src/a.ts`. So
// the restructure records what it did in `/app/.vessel-layout.json` and delivery
// applies it in REVERSE. Real directories, never symlinks: a symlinked view breaks
// Metro/webpack watch roots, `git status`, and every `find`-based consumer.
//
// Two plans, and the difference is entirely about where `.git` can honestly live:
//
//  • `whole` — a frontend-only / non-monorepo repo. Everything at the /app root
//    moves into `/app/<subdir>`, `.git` included. This is the pre-existing
//    behaviour, unchanged. From git's point of view NOTHING moved (the worktree
//    and the gitdir travelled together), so its index stays coherent and the diff
//    keeps reporting the user's own paths. gitRoot = `/app/<subdir>`.
//
//  • `split` — a monorepo with a recognized `backend` workspace. The frontend
//    workspace's CONTENTS become `/app/website`, the backend workspace becomes
//    `/app/backend`, and everything else (README, root manifests, `.git`) stays at
//    the /app root. `.git` deliberately does NOT follow the frontend: whichever
//    single directory it followed, the other half would fall outside its worktree
//    and show up as a wholesale deletion. Keeping it at /app keeps BOTH halves —
//    and the engine's new `/app/mobile-app` — inside one worktree. The index is
//    then re-synced (`git add -A`) so git reports the moves as RENAMES rather than
//    "the whole repo was deleted and an unrelated tree appeared"; delivery cancels
//    a rename whose reverse-mapped endpoints are equal, which is exactly the
//    restructure's own footprint. gitRoot = `/app`.

import { sandboxGit } from '../../utils/sandbox-git.util.js';
import type { Workspace } from '../generation/types/partial-gen.types.js';

export const APP_ROOT = '/app';

/** Marker recording the restructure's original-path → new-path mapping. */
export const LAYOUT_MARKER_FILE = '.vessel-layout.json';
export const LAYOUT_MARKER_PATH = `${APP_ROOT}/${LAYOUT_MARKER_FILE}`;

/**
 * Every named sibling app dir the workspace layout can hold. Consumers that
 * enumerate app roots (dehydrate excludes/sentinel, resume layout probe, the
 * restructure's own keep-list) derive from this so a new dir is added ONCE.
 */
export const APP_LAYOUT_DIRS = ['website', 'backend', 'mobile-app'] as const;
export type AppLayoutDir = (typeof APP_LAYOUT_DIRS)[number];

/** One moved workspace: where it was in the user's repo → where it is under /app. */
export interface LayoutMove {
  /** Repo-root-relative source path. `'.'` = the whole repo. */
  repo: string;
  /** `/app`-relative destination path (one of APP_LAYOUT_DIRS). */
  app: string;
}

/** Persisted at LAYOUT_MARKER_PATH; read by delivery to reverse the restructure. */
export interface WorkspaceLayoutMarker {
  version: 1;
  /** Container-absolute directory that holds `.git` after the restructure. */
  gitRoot: string;
  /** Longest-prefix-wins mapping, applied in reverse when building the PR. */
  moves: LayoutMove[];
}

export type RestructurePlan =
  | { kind: 'whole'; subdir: 'website' | 'mobile-app'; marker: WorkspaceLayoutMarker }
  | {
      kind: 'split';
      /** `'.'` ⇒ the frontend IS the repo root (everything but `.git` sweeps into website/). */
      frontendFrom: string;
      backendFrom: string;
      marker: WorkspaceLayoutMarker;
    };

// Workspace paths are interpolated into shell scripts, so they are whitelisted
// rather than escaped — anything outside this alphabet is treated as "not a
// workspace we can move" and falls back to the whole-repo plan.
const SAFE_PATH_RE = /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*$/;

/** `./x/` → `x`. Leaves `.` and `''` alone. */
export function normalizeWorkspacePath(p: string): string {
  return p.replace(/^\.\//, '').replace(/\/+$/, '');
}

/** A shell-safe, non-root, relative workspace path — the only kind we will move. */
export function isNestedWorkspacePath(p: string | null | undefined): boolean {
  if (!p) return false;
  const t = normalizeWorkspacePath(p);
  if (t === '' || t === '.') return false;
  if (!SAFE_PATH_RE.test(t)) return false;
  return !t.split('/').includes('..');
}

/**
 * Decide how a cloned repo's existing half is laid out before the second engine
 * writes its sibling dir.
 *
 * Splits ONLY when the existing half is the WEB repo (`subdir === 'website'`) and
 * the analysis found a `backend` workspace in a subdirectory. `subdir ===
 * 'mobile-app'` means the clone is the Expo app itself — there is no backend
 * workspace of the user's to hoist, and the companion `server/` workspace this
 * platform generates is deliberately staged INSIDE the app dir. Anything we do
 * not positively recognize falls back to the pre-existing whole-repo move.
 */
export function planRestructure(
  subdir: 'website' | 'mobile-app',
  workspaces: readonly Workspace[] | undefined,
): RestructurePlan {
  const whole: RestructurePlan = {
    kind: 'whole',
    subdir,
    marker: { version: 1, gitRoot: `${APP_ROOT}/${subdir}`, moves: [{ repo: '.', app: subdir }] },
  };
  if (subdir !== 'website') return whole;

  const backend = (workspaces ?? []).find(
    (w) => w.kind === 'backend' && isNestedWorkspacePath(w.path),
  );
  if (!backend) return whole;
  const backendFrom = normalizeWorkspacePath(backend.path);

  // The frontend half. A monorepo names it explicitly; a repo whose app sits at
  // the root (Next.js at `/` beside an Express `server/`) has no frontend
  // workspace entry, and there `'.'` means "whatever is left at the root".
  const frontend = (workspaces ?? []).find(
    (w) =>
      (w.kind === 'frontend' || w.kind === 'fullstack') &&
      normalizeWorkspacePath(w.path) !== backendFrom,
  );
  const frontendFrom =
    frontend && isNestedWorkspacePath(frontend.path)
      ? normalizeWorkspacePath(frontend.path)
      : '.';
  if (frontendFrom === backendFrom) return whole;

  return {
    kind: 'split',
    frontendFrom,
    backendFrom,
    marker: {
      version: 1,
      gitRoot: APP_ROOT,
      moves: [
        { repo: frontendFrom, app: 'website' },
        { repo: backendFrom, app: 'backend' },
      ],
    },
  };
}

/** `! -name a ! -name b …` — entries a root-level `find` must never touch. */
function keepExpr(names: readonly string[]): string {
  return names.map((n) => `! -name ${n}`).join(' ');
}

/**
 * Root entries the SPLIT sweep leaves in place: the sibling app dirs (so the
 * sweep is idempotent), `.git` (it stays at /app — see the header) and the marker.
 */
const SPLIT_KEEP = [...APP_LAYOUT_DIRS, '.git', LAYOUT_MARKER_FILE];
/** Root entries the WHOLE move leaves in place. `.git` is NOT one of them: it
 *  travels with the repo so the moved tree stays a real git worktree. */
const WHOLE_KEEP = [...APP_LAYOUT_DIRS, LAYOUT_MARKER_FILE];

/**
 * Shell that reports the OWNER of every entry the restructure is about to move.
 * (Sticky /app + CapDrop:ALL ⇒ only an entry's owner may rename it, so the mover's
 * identity is chosen from the entries themselves.)
 */
export function buildRestructureOwnerProbeScript(): string {
  return (
    `find ${APP_ROOT} -maxdepth 1 -mindepth 1 ${keepExpr(SPLIT_KEEP)} ` +
    `-exec stat -c '__RESTRUCTURE_UID=%u' {} + 2>/dev/null; ` +
    `echo __RESTRUCTURE_OWNER_PROBE_DONE`
  );
}

/**
 * Shell for the WHOLE-repo move: everything at the /app root (including `.git`)
 * into `/app/<subdir>`, so the second engine can write its own sibling dir.
 *
 * WHY IT IS A NAMED SCRIPT WITH EXIT/LEFTOVER MARKERS: production logged
 * `incremental_restructure_done` while stderr carried four
 * `mv: cannot move '/app/lib' to '/app/website/lib': Permission denied` lines.
 * Two bugs stacked — the script ran as ROOT under a sticky /app it did not own,
 * and `makeExec` never inspects an exit code, so a script whose every `mv` failed
 * still resolved. Hence the two markers checked by `classifyRestructureOutcome`:
 * the find/mv exit status AND the authoritative post-state.
 */
export function buildRestructureScript(subdir: 'website' | 'mobile-app'): string {
  const keep = keepExpr(WHOLE_KEEP);
  const survivors = `find ${APP_ROOT} -maxdepth 1 -mindepth 1 ${keep} 2>/dev/null | tr '\\n' ' '`;
  return (
    `mkdir -p ${APP_ROOT}/${subdir} && ` +
    `find ${APP_ROOT} -maxdepth 1 -mindepth 1 ${keep} -exec mv -t ${APP_ROOT}/${subdir} {} +; ` +
    `echo "__RESTRUCTURE_EXIT=$?"; ` +
    `echo "__RESTRUCTURE_LEFT=$(${survivors})"`
  );
}

/**
 * Shell for the SPLIT move. Emits the SAME two markers as the whole-repo script so
 * `classifyRestructureOutcome` verifies both paths identically — except that here
 * "leftover" means *the sources that failed to move*, since a split deliberately
 * leaves the repo root populated (README, root manifests, `.git`).
 */
export function buildSplitRestructureScript(plan: Extract<RestructurePlan, { kind: 'split' }>): string {
  // IDENTITY MOVES. The clone root IS `/app`, so a monorepo whose workspace is
  // already named like its destination (`backend/` → `/app/backend`, `website/`
  // → `/app/website`) needs NO rename. Emitting one anyway produced
  //   mv: cannot move '/app/backend' to '/app/backend/backend':
  //       cannot move to a subdirectory of itself
  // which fail-loud aborted the whole run (prod, project 1fae63dd). Skip the mv —
  // and skip the matching leftover probe, because a source that never had to move
  // legitimately still exists and would otherwise read as "failed to move". The
  // MARKER still records the mapping (planRestructure is untouched) so delivery's
  // reverse mapping is unchanged.
  const feIdentity = plan.frontendFrom === 'website';
  const beIdentity = plan.backendFrom === 'backend';
  const be = `${APP_ROOT}/${plan.backendFrom}`;
  if (plan.frontendFrom === '.') {
    // Frontend IS the repo root: hoist the backend out FIRST, then sweep what is
    // left (minus `.git` and the sibling dirs) into website/.
    const keep = keepExpr(SPLIT_KEEP);
    const survivors = `find ${APP_ROOT} -maxdepth 1 -mindepth 1 ${keep} 2>/dev/null | tr '\\n' ' '`;
    const steps = [
      ...(beIdentity ? [] : [`mv ${be} ${APP_ROOT}/backend`]),
      `mkdir -p ${APP_ROOT}/website`,
      `find ${APP_ROOT} -maxdepth 1 -mindepth 1 ${keep} -exec mv -t ${APP_ROOT}/website {} +`,
      `[ -d ${APP_ROOT}/backend ]`,
    ];
    return (
      `${steps.join(' && ')}; ` +
      `echo "__RESTRUCTURE_EXIT=$?"; ` +
      `echo "__RESTRUCTURE_LEFT=$(${survivors})"`
    );
  }
  const fe = `${APP_ROOT}/${plan.frontendFrom}`;
  // Plain renames — the destinations must NOT pre-exist or `mv` would nest the
  // source inside them, which is the very bug this whole module removes.
  const steps = [
    ...(feIdentity ? [] : [`mv ${fe} ${APP_ROOT}/website`]),
    ...(beIdentity ? [] : [`mv ${be} ${APP_ROOT}/backend`]),
    `[ -d ${APP_ROOT}/website ]`,
    `[ -d ${APP_ROOT}/backend ]`,
  ];
  const probes = [...(feIdentity ? [] : [fe]), ...(beIdentity ? [] : [be])];
  const left = probes.length === 0 ? '' : `$(ls -d ${probes.join(' ')} 2>/dev/null | tr '\\n' ' ')`;
  return (
    `${steps.join(' && ')}; ` +
    `echo "__RESTRUCTURE_EXIT=$?"; ` +
    `echo "__RESTRUCTURE_LEFT=${left}"`
  );
}

/** The move script for either plan. */
export function buildPlanScript(plan: RestructurePlan): string {
  return plan.kind === 'whole'
    ? buildRestructureScript(plan.subdir)
    : buildSplitRestructureScript(plan);
}

/**
 * Read `buildRestructureScript`/`buildSplitRestructureScript`'s markers. `ok`
 * requires BOTH a zero exit and no leftovers — absent markers (the exec itself
 * died) are a failure, never a pass, because the whole point is that "no news"
 * used to be read as success.
 */
export function classifyRestructureOutcome(out: string): {
  ok: boolean;
  exitCode: number | null;
  leftover: string[];
} {
  const exitMatch = /__RESTRUCTURE_EXIT=(\d+)/.exec(out);
  const leftMatch = /__RESTRUCTURE_LEFT=([^\n]*)/.exec(out);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const leftover = (leftMatch?.[1] ?? '').trim().split(/\s+/).filter(Boolean);
  return { ok: exitCode === 0 && leftMatch !== null && leftover.length === 0, exitCode, leftover };
}

/**
 * Persist the mapping. Written AFTER a verified move so its presence is also the
 * "already restructured" signal, and read by delivery to reverse the mapping.
 * The JSON can never contain a single quote (every path is SAFE_PATH_RE-checked
 * and gitRoot is a compile-time constant), so single-quoting it is airtight.
 */
export function buildLayoutMarkerWriteScript(marker: WorkspaceLayoutMarker): string {
  return (
    `printf '%s' '${JSON.stringify(marker)}' > ${LAYOUT_MARKER_PATH} 2>/dev/null; ` +
    `echo "__LAYOUT_MARKER_EXIT=$?"`
  );
}

/** Read the marker (best-effort — a missing file is the single-layout default). */
export function buildLayoutMarkerReadScript(): string {
  return `cat ${LAYOUT_MARKER_PATH} 2>/dev/null || true`;
}

/**
 * Re-sync the index after a SPLIT so `git diff <base>` reports the moves as
 * renames instead of "the whole repo was deleted and an unrelated tree appeared".
 * Best-effort: without it the PR is merely noisy, never wrong (delivery's
 * add-wins rule still refuses to delete a path that exists in the final tree).
 */
export function buildLayoutReindexScript(gitRoot: string): string {
  return (
    `if [ -d ${gitRoot}/.git ]; then ` +
    `${sandboxGit(`-C ${gitRoot} add -A`)} >/dev/null 2>&1; ` +
    `echo "__LAYOUT_REINDEX_EXIT=$?"; else echo "__LAYOUT_REINDEX_EXIT=0"; fi`
  );
}

/** Parse a marker blob. Anything unrecognized ⇒ null ⇒ pre-existing behaviour. */
export function parseLayoutMarker(raw: string | null | undefined): WorkspaceLayoutMarker | null {
  if (!raw || !raw.trim()) return null;
  try {
    const v = JSON.parse(raw.trim()) as Partial<WorkspaceLayoutMarker>;
    if (v.version !== 1 || typeof v.gitRoot !== 'string' || !Array.isArray(v.moves)) return null;
    const moves = v.moves.filter(
      (m): m is LayoutMove =>
        !!m && typeof m.repo === 'string' && typeof m.app === 'string' && m.app.length > 0,
    );
    return { version: 1, gitRoot: v.gitRoot, moves };
  } catch {
    return null;
  }
}

/**
 * Where the gitdir actually is — the fallback for a workspace restructured
 * BEFORE the marker existed.
 *
 * Production session 3aa012d6 (a MERN monorepo + `mobile_app`) delivered a 422
 * `PARTIAL_GEN_EMPTY_CHANGESET`: the old restructure had moved the whole clone —
 * gitdir included — into `/app/website`, delivery still read `git -C /app`, every
 * command ended in `|| true`, and the empty result was indistinguishable from
 * "nothing changed". Those containers are still warm and still deliverable, so
 * when no marker is present we ask the filesystem instead of assuming `/app`.
 */
export function buildLayoutGitdirProbeScript(): string {
  return (
    APP_LAYOUT_DIRS.map((d) => `[ -d ${APP_ROOT}/${d}/.git ] && echo __LAYOUT_GITDIR=${d}`).join('; ') +
    `; echo __LAYOUT_GITDIR_PROBE_DONE`
  );
}

/**
 * Rebuild the marker a pre-marker restructure would have written. Only the
 * whole-repo move can put a gitdir inside a sibling app dir, so finding one there
 * identifies the layout unambiguously. No gitdir found ⇒ null ⇒ plain `/app`.
 */
export function inferLayoutMarkerFromProbe(out: string): WorkspaceLayoutMarker | null {
  const m = /__LAYOUT_GITDIR=([\w.-]+)/.exec(out ?? '');
  const dir = m?.[1];
  if (!dir || !(APP_LAYOUT_DIRS as readonly string[]).includes(dir)) return null;
  return { version: 1, gitRoot: `${APP_ROOT}/${dir}`, moves: [{ repo: '.', app: dir }] };
}

/** The marker's gitRoot as an `/app`-relative prefix (`''` when it IS `/app`). */
export function layoutAppPrefix(marker: WorkspaceLayoutMarker | null): string {
  if (!marker) return '';
  if (marker.gitRoot === APP_ROOT) return '';
  return marker.gitRoot.startsWith(`${APP_ROOT}/`) ? marker.gitRoot.slice(APP_ROOT.length + 1) : '';
}

/** A git-reported (gitRoot-relative) path → its `/app`-relative path. */
export function gitPathToAppPath(marker: WorkspaceLayoutMarker | null, p: string): string {
  const prefix = layoutAppPrefix(marker);
  return prefix ? `${prefix}/${p}` : p;
}

/**
 * REVERSE the restructure: an `/app`-relative path → the path it had in the
 * user's repo. Longest destination prefix wins, so `backend/x` maps through the
 * backend move even when a `.`→`website` move is also recorded. Unmapped paths
 * (root README, the engine's new `mobile-app/`) pass through unchanged.
 */
export function appPathToRepoPath(marker: WorkspaceLayoutMarker | null, appPath: string): string {
  if (!marker) return appPath;
  const moves = [...marker.moves].sort((a, b) => b.app.length - a.app.length);
  for (const m of moves) {
    if (appPath === m.app) return m.repo === '.' ? appPath : m.repo;
    if (appPath.startsWith(`${m.app}/`)) {
      const rest = appPath.slice(m.app.length + 1);
      return m.repo === '.' ? rest : `${m.repo}/${rest}`;
    }
  }
  return appPath;
}

/**
 * Sibling app dirs that lie OUTSIDE the git worktree, and whose files git can
 * therefore never report. For the `whole` plan the gitdir moved into
 * `/app/website`, so the engine's brand-new `/app/mobile-app` is invisible to
 * `git status` — without scanning it explicitly a dual delivery would open a PR
 * containing everything EXCEPT the app it was asked to build.
 */
export function extraChangeSetRoots(marker: WorkspaceLayoutMarker | null): string[] {
  const prefix = layoutAppPrefix(marker);
  if (!prefix) return [];
  return APP_LAYOUT_DIRS.filter((d) => d !== prefix);
}

/**
 * Heavy/regenerable trees the extra-root scan must never descend into.
 *
 * This scan bypasses git, so `.gitignore` does NOT protect it — anything missing
 * from this list lands in the PR verbatim. `.metro-cache` (which pipeline.service
 * creates by pointing Metro's `TMPDIR` at `<workDir>/.metro-cache`) was missing,
 * so a dual mobile delivery carried Metro's transform cache into the change-set;
 * 27 of its opaque blobs then tripped the pre-push secret scan and blocked the
 * push outright. Every other exclusion list for these trees already named it
 * (volume.service.ts SNAPSHOT_EXCLUDE_SUBPATHS / DEHYDRATE_EXCLUDE_SUBPATHS).
 */
const EXTRA_ROOT_PRUNE = [
  'node_modules', '.git', '.next', '.next-verify', '.expo', '.metro-cache', 'web-build', 'dist',
  'build', '.turbo', '.cache', '.opencode', '.figma', '.source', '__astra_dehydrate_snap__',
];

/** `find` over the app dirs git cannot see, emitting `/app`-relative file paths. */
export function buildExtraRootsScanScript(roots: readonly string[], cap: number): string {
  const prune = EXTRA_ROOT_PRUNE.map((d) => `-name ${d}`).join(' -o ');
  const dirs = roots.map((r) => `${APP_ROOT}/${r}`).join(' ');
  return (
    `find ${dirs} -mindepth 1 \\( ${prune} \\) -prune -o -type f -print 2>/dev/null ` +
    `| sed 's|^${APP_ROOT}/||' | head -n ${cap}; true`
  );
}
