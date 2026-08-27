// Change-set collection for partial-gen delivery (B-M1-29). Collects ONLY the
// files Anton changed in the still-warm container (relative to the analysed base
// commit) into a FileMap of additions/modifications + a list of deletions — so
// the PR (B-M1-27/28) contains the diff, not the whole tree.
//
// Tracked changes come from `git diff --name-status <base>` (working tree vs the
// base commit — robust whether or not Anton committed); new files come from
// `git ls-files --others --exclude-standard`. Content is read by reusing the
// snapshotArtifact zip + the /push-project caps/excludes/binary-sniff, filtered
// to only the changed paths.
//
// ── LAYOUT MAPPING ────────────────────────────────────────────────────────────
// A run that goes dual RESTRUCTURES the workspace into named siblings
// (/app/website, /app/backend, /app/mobile-app) and records what it moved in
// /app/.vessel-layout.json. Two things follow, and both used to be wrong:
//
//   1. `.git` is no longer necessarily at /app. Every read here hardcoded
//      `-C /app`, so after a restructure git had no repo to look at, each command
//      ended in `|| true`, and delivery produced a SILENTLY EMPTY change-set.
//      The marker names the real git root.
//   2. The PR must carry the USER'S paths. A file the user keeps at
//      `frontend/src/a.ts` lives at `website/src/a.ts` in the container, and a PR
//      full of `website/…` would be nonsense against their repo. Every
//      current-tree path is therefore mapped back through the marker.
//
// Base-commit-side paths (a `D`, or the old half of an `R`) are ALREADY the
// user's paths — they name what the base commit contained — so they are never
// mapped. Only current-tree paths are.

import AdmZip from 'adm-zip';
import type { FileMap } from '../../github/types/github.types.js';
import { sandboxGit } from '../../../utils/sandbox-git.util.js';
import { MAX_LOGGED_EXCLUSIONS, partitionPlatformArtifacts } from './platform-artifacts.js';
import {
    APP_ROOT,
    LAYOUT_MARKER_FILE,
    appPathToRepoPath,
    buildExtraRootsScanScript,
    buildLayoutGitdirProbeScript,
    buildLayoutMarkerReadScript,
    extraChangeSetRoots,
    gitPathToAppPath,
    inferLayoutMarkerFromProbe,
    parseLayoutMarker,
    type WorkspaceLayoutMarker,
} from '../../sandbox/workspace-layout.js';

const FILE_SIZE_CAP_BYTES = 1_048_576; // 1 MiB — GitHub blob practical ceiling
const TOTAL_FILE_CAP = 2000;
// Mirrors the /push-project excludes (git already drops .git + .gitignore'd paths,
// but keep these as a belt-and-braces guard against accidentally-tracked outputs).
const EXCLUDE_PREFIXES = ['.git/', 'node_modules/', '.next/', '.next-verify/', 'dist/', 'build/'];
// Platform internals that live in the workspace but are never the user's code.
const EXCLUDE_EXACT = [LAYOUT_MARKER_FILE];

// Platform-INJECTED files that must reach the PR even when the repo's .gitignore
// would drop them. `--exclude-standard` respects .gitignore, and practically every
// JS/Expo/Next repo ignores `.env*` — so the API base URL we inject for D4 ("the
// PR ships the wiring") was silently filtered out and the PR arrived unwired.
// Kept to an explicit allowlist: everything else stays gitignore-respecting.
const FORCE_INCLUDE_PATHSPECS = ['.env.example'];

export interface ChangeSet {
    /** Additions + modifications, content-loaded (binary → base64). */
    files: FileMap;
    /** Paths removed relative to the base commit. */
    deletions: string[];
    filesNew: number;
    filesModified: number;
    filesDeleted: number;
}

export interface ChangeSetDeps {
    /** Run a shell command in the still-warm container; only stdout is used. */
    exec: (cmd: string) => Promise<{ stdout: string }>;
    /** Snapshot /app as a zip (snapshotArtifact) — already excludes .git/node_modules. */
    snapshot: () => Promise<Buffer>;
    log?:
        | {
              warn: (obj: Record<string, unknown>, msg: string) => void;
              /** Optional so existing callers/tests that only wired `warn` still typecheck. */
              info?: (obj: Record<string, unknown>, msg: string) => void;
          }
        | undefined;
}

function isExcluded(path: string): boolean {
    return EXCLUDE_PREFIXES.some((p) => path.startsWith(p)) || EXCLUDE_EXACT.includes(path);
}

/**
 * Read the restructure's mapping. Absent ⇒ ask the filesystem where the gitdir
 * is, because a workspace restructured BEFORE the marker existed is still warm
 * and still deliverable (production session 3aa012d6 delivered a 422 for exactly
 * that shape). Nothing found ⇒ the plain `/app` layout.
 */
async function readLayoutMarker(deps: ChangeSetDeps): Promise<WorkspaceLayoutMarker | null> {
    try {
        const r = await deps.exec(buildLayoutMarkerReadScript());
        const marker = parseLayoutMarker(r.stdout);
        if (marker) return marker;
        const probe = await deps.exec(buildLayoutGitdirProbeScript());
        return inferLayoutMarkerFromProbe(probe.stdout);
    } catch {
        return null;
    }
}

/**
 * Collect the change-set (additions/modifications + deletions) Anton produced in
 * the container, relative to `baseSha`.
 */
export async function collectChangeSet(baseSha: string, deps: ChangeSetDeps): Promise<ChangeSet> {
    // `baseSha` is recorded from our own `git rev-parse` at clone time, but it is
    // interpolated into a shell command — defensively require a bare hex SHA so a
    // malformed/poisoned value can never inject. Anything else: refuse the diff.
    if (!/^[0-9a-f]{7,64}$/i.test(baseSha)) {
        throw new Error('collectChangeSet: refusing a non-hex base commit sha');
    }

    const marker = await readLayoutMarker(deps);
    const gitRoot = marker?.gitRoot ?? APP_ROOT;
    /** A path as git reported it (git-root-relative) → the path under /app. */
    const toApp = (p: string): string => gitPathToAppPath(marker, p);
    /** A path under /app → the path it has in the USER'S repo. */
    const toRepo = (p: string): string => appPathToRepoPath(marker, p);

    // 1. Tracked changes (working tree vs base) + 2. untracked new files.
    //
    // Every read goes through `sandboxGit`. These run as ROOT (the delivery route
    // wires ContainerService.execCapture, which sets no exec User) over a workspace
    // whose .git belongs to astra — git rejects that as "dubious ownership"
    // unless the safe.directory exception reaches THIS uid, and each command ends
    // in `|| true`, so an unguarded rejection would come back as a silently EMPTY
    // PR rather than an error. The guard travels with the command, so it also holds
    // when delivery runs against a resumed container that never ran the clone.
    const diff = await deps.exec(
        sandboxGit(`-C ${gitRoot} diff --name-status ${baseSha}`) + ' 2>/dev/null || true',
    );
    const others = await deps.exec(
        sandboxGit(`-C ${gitRoot} ls-files --others --exclude-standard`) + ' 2>/dev/null || true',
    );
    // 2b. Untracked-AND-ignored files from the injected allowlist (see above).
    const forced = await deps.exec(
        sandboxGit(
            `-C ${gitRoot} ls-files --others --ignored --exclude-standard -- ` +
                FORCE_INCLUDE_PATHSPECS.join(' '),
        ) + ' 2>/dev/null || true',
    );

    /** Repo path → its `/app`-relative path (needed to find content in the zip). */
    const appPathFor = new Map<string, string>();
    const added = new Set<string>();
    const modified = new Set<string>();
    const deletions = new Set<string>();
    /** Register a CURRENT-tree path (git-root-relative) as added/modified. */
    const current = (p: string, into: Set<string>): string => {
        const appPath = toApp(p);
        const repoPath = toRepo(appPath);
        appPathFor.set(repoPath, appPath);
        into.add(repoPath);
        return repoPath;
    };

    for (const line of diff.stdout.split('\n')) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        const status = parts[0] ?? '';
        if (status.startsWith('A') && parts[1]) current(parts[1], added);
        else if (status.startsWith('M') && parts[1]) current(parts[1], modified);
        else if (status.startsWith('D') && parts[1]) deletions.add(parts[1]);
        else if (status.startsWith('R')) {
            // rename old → new. After the reverse mapping a rename whose endpoints
            // COINCIDE is the restructure's own footprint, not the model's work:
            // git sees `frontend/a.ts → website/a.ts` purely because we moved the
            // workspace. An identical (R100) pair is dropped outright; a changed
            // one is just a modification of the user's own file.
            const oldPath = parts[1];
            const newPath = parts[2];
            if (!oldPath || !newPath) continue;
            const repoNew = toRepo(toApp(newPath));
            if (repoNew === oldPath) {
                if (status === 'R100') continue;
                current(newPath, modified);
                continue;
            }
            deletions.add(oldPath);
            current(newPath, added);
        } else if (status.startsWith('C') && parts[2]) {
            current(parts[2], added); // copy → a new file
        }
    }
    for (const line of others.stdout.split('\n')) {
        const p = line.trim();
        if (p) current(p, added);
    }
    for (const line of forced.stdout.split('\n')) {
        const p = line.trim();
        // Only the allowlisted paths — a repo whose .gitignore is broad must not
        // pull anything else in through this lane.
        if (p && FORCE_INCLUDE_PATHSPECS.includes(p)) current(p, added);
    }

    // 2c. App dirs OUTSIDE the git worktree. The whole-repo restructure moves the
    // gitdir into /app/website, which leaves the engine's brand-new /app/mobile-app
    // invisible to `git status` — i.e. the PR would contain everything EXCEPT the
    // app it was asked to build. Scan those roots directly.
    const extraRoots = extraChangeSetRoots(marker);
    if (extraRoots.length > 0) {
        try {
            const extra = await deps.exec(buildExtraRootsScanScript(extraRoots, TOTAL_FILE_CAP));
            for (const line of extra.stdout.split('\n')) {
                const appPath = line.trim();
                if (!appPath) continue;
                const repoPath = toRepo(appPath);
                appPathFor.set(repoPath, appPath);
                added.add(repoPath);
            }
        } catch (err) {
            deps.log?.warn({ err, extraRoots }, 'change_set_extra_root_scan_failed');
        }
    }

    // Paths whose CONTENT we must load (additions + modifications), minus excludes.
    //
    // Precedence between a delete and a same-path add flips once a mapping is in
    // play. Without one, git can only report both for a path it genuinely removed,
    // so the delete wins (unchanged behaviour). WITH one, a delete+add pair is the
    // ordinary shape of a moved workspace whose rename detection did not fire, and
    // honouring the delete would mean opening a PR that removes files still sitting
    // in the tree. A path present in the final tree is never a deletion.
    //
    // PLATFORM ARTIFACTS are dropped here too. `git ls-files --others` and the
    // extra-root `find` both report every dotfile the pipeline provisioned into
    // the workspace (see platform-artifacts.ts for the ten that reached a real
    // PR), and neither the export zip's root-anchored excludes nor the code-tab
    // list runs on this path. The drop is LOGGED, never silent — a delivery that
    // quietly loses files reads to the user as a broken generation.
    const addWins = marker !== null;
    const include = new Map<string, string>(); // /app-relative path → repo path
    const candidates: string[] = [];
    for (const p of [...added, ...modified]) {
        if (isExcluded(p)) continue;
        if (!addWins && deletions.has(p)) continue;
        candidates.push(p);
    }
    const platform = partitionPlatformArtifacts(candidates);
    for (const p of platform.kept) include.set(appPathFor.get(p) ?? p, p);
    if (platform.dropped.length > 0) {
        deps.log?.info?.(
            {
                count: platform.dropped.length,
                byRule: platform.droppedByRule,
                paths: platform.dropped.slice(0, MAX_LOGGED_EXCLUSIONS).sort(),
                truncated: platform.dropped.length > MAX_LOGGED_EXCLUSIONS,
            },
            'delivery_excluded_platform_files',
        );
    }
    if (addWins) {
        for (const p of include.values()) deletions.delete(p);
        // A platform artifact we refuse to DELIVER must never become a DELETION.
        // Under `addWins` a delete+add pair is the ordinary shape of a moved
        // workspace, and the add is what cancels the delete — so dropping the add
        // without dropping the delete would open a PR that REMOVES a file (e.g. an
        // `AGENTS.md` the user already had) still sitting in the tree.
        for (const p of platform.dropped) deletions.delete(p);
    }

    // 3. Snapshot /app once, then pick out only the changed paths' content.
    const files: FileMap = new Map();
    if (include.size > 0) {
        const zip = new AdmZip(await deps.snapshot());
        for (const entry of zip.getEntries()) {
            if (entry.isDirectory) continue;
            const path = entry.entryName.replace(/^\.\//, '');
            const repoPath = include.get(path);
            if (!repoPath) continue;
            if (entry.header.size > FILE_SIZE_CAP_BYTES) {
                deps.log?.warn({ path, size: entry.header.size }, 'change_set_skip_large_file');
                continue;
            }
            if (files.size >= TOTAL_FILE_CAP) {
                deps.log?.warn({ count: files.size }, 'change_set_file_cap_hit');
                break;
            }
            const raw = entry.getData();
            // Null byte in the first 8 KiB ⇒ binary ⇒ base64 for GitHub.
            const isBinary = raw.subarray(0, Math.min(raw.length, 8192)).includes(0);
            files.set(
                repoPath,
                isBinary
                    ? { content: raw.toString('base64'), encoding: 'base64' }
                    : { content: raw.toString('utf-8'), encoding: 'utf-8' },
            );
        }
    }

    // Deletions are NOT run through the platform-artifact filter. A platform
    // artifact can only appear here if it was in the BASE COMMIT — i.e. an earlier
    // delivery already leaked it into the user's repo — and in that case removing
    // it is the cleanup, not the leak. What we never do is invent a deletion for
    // one we merely declined to ship (guarded above).
    return {
        files,
        deletions: [...deletions].filter((p) => !isExcluded(p)),
        filesNew: [...added].filter((p) => files.has(p)).length,
        filesModified: [...modified].filter((p) => files.has(p)).length,
        filesDeleted: [...deletions].filter((p) => !isExcluded(p)).length,
    };
}
