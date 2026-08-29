// Container-backed RepoFileSystem — reads a cloned repo's files out of /app
// inside a sandbox container via the output-capturing exec primitive. The
// production counterpart to the in-memory FS used in analyzer tests.
//
// TWO IMPLEMENTATIONS, AND THE SECOND ONE IS THE ANSWER TO A COUNT.
//
// `createContainerFileSystem` reads one file per `exec`, and `analyzeRepository`
// asks for every file it listed inside a single unbounded `Promise.all`
// (analyzer.ts:67). Both caps are three thousand. So analysing a repository of
// any size fires up to three thousand CONCURRENT `docker exec` calls at one
// gVisor container — three thousand process creations, three thousand Docker
// API round trips, three thousand attach/demux streams — to move a few
// megabytes of text that were sitting in one directory the whole time.
//
// `readRepoInventory` is the same answer in ONE execution: a `find` for the
// names, a second `find` piped into `tar` for the bodies, and base64 so the
// bytes survive Docker's stream demux as text. `fileSystemFromInventory` then
// serves the identical `RepoFileSystem` interface out of memory, so
// `analyzeRepository` is unchanged and its `Promise.all` fans out over a Map.
//
// The per-file implementation is KEPT, unchanged, and still used by the partial
// generation path (`run/prepare.ts`). It is also what the before/after timing
// is measured against, which is a second reason not to delete it.


import type { RepoFileSystem } from './types.js';
import type { ContainerExec } from './repo-clone.util.js';

const DEFAULT_APP_DIR = '/app';
const MAX_FILES = 3000;
const MAX_FILE_BYTES = 256 * 1024;

// POSIX find excluding heavy/uninteresting dirs, capped. `-print` paths come back
// as "./pkg/file" — we strip the leading "./".
function buildFindCommand(appDir: string): string {
    const prune = ['node_modules', '.git', 'dist', '.next', '.turbo', '.cache', 'build', 'venv', '.venv', '__pycache__'];
    const pruneExpr = prune.map((d) => `-name ${d}`).join(' -o ');
    return (
        `cd ${appDir} 2>/dev/null && ` +
        `find . \\( ${pruneExpr} \\) -prune -o -type f -print 2>/dev/null | head -n ${MAX_FILES}`
    );
}

/** Only allow safe relative paths through to `cat` (these are interpolated). */
const SAFE_REL_PATH = /^[\w./-]+$/;

/**
 * Build a RepoFileSystem backed by `containerId`'s /app, reading via `exec`
 * (wire ContainerService.execCapture). Degraded-safe: returns [] / null rather
 * than throwing so the analyzer's own degraded handling applies.
 */
export function createContainerFileSystem(
    containerId: string,
    exec: ContainerExec,
    appDir: string = DEFAULT_APP_DIR,
): RepoFileSystem {
    return {
        async listFiles(): Promise<string[]> {
            try {
                const r = await exec(containerId, buildFindCommand(appDir));
                if (r.exitCode !== 0) return [];
                return r.stdout
                    .split('\n')
                    .map((line) => line.trim())
                    .filter(Boolean)
                    .map((p) => (p.startsWith('./') ? p.slice(2) : p))
                    .filter((p) => p.length > 0);
            } catch {
                return [];
            }
        },
        async readFile(relPath: string): Promise<string | null> {
            if (!SAFE_REL_PATH.test(relPath) || relPath.includes('..')) return null;
            try {
                // Skip likely-binary files cheaply (grep -Iq returns non-zero on binary),
                // then read a capped prefix.
                const r = await exec(
                    containerId,
                    `f="${appDir}/${relPath}"; if [ -f "$f" ] && grep -Iq . "$f" 2>/dev/null; then head -c ${MAX_FILE_BYTES} "$f"; else exit 1; fi`,
                );
                if (r.exitCode !== 0) return null;
                return r.stdout;
            } catch {
                return null;
            }
        },
    };
}

// ─── the single-read inventory (T108) ────────────────────────────────────────

/** Everything one execution brings back. */
export interface RepoInventory {
    /** Every file the tree walk saw, workspace-relative, capped at MAX_FILES. */
    files: string[];
    /** Bodies of the readable, non-binary, under-cap subset of `files`. */
    contents: Map<string, string>;
    /** How many container executions this cost. One, which is the entire point. */
    execCount: number;
    /** The archive hit the byte ceiling, so `contents` is a prefix of `files`. */
    truncated: boolean;
}

/**
 * Ceiling on the archive, NOT on the repo.
 *
 * A cap is needed because the bytes come back through a `docker exec` as a
 * single JavaScript string and base64 inflates them by a third: an uncapped read
 * of a large monorepo would be an out-of-memory in the API process rather than a
 * slow analysis. 4 MiB of tar is ~5.5 MiB of base64 and comfortably more source
 * text than any of the detectors can use — they stop at 300 routes, 300 client
 * calls and 200 tables.
 *
 * Truncation is REPORTED rather than hidden. `files` is complete either way, so
 * a truncated read still knows the shape of the repository; it is only the
 * bodies that stop.
 */
const STREAM_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

const NAMES_MARKER = '===VESSEL-NAMES===';
const TAR_MARKER = '===VESSEL-TAR===';
const END_MARKER = '===VESSEL-END===';

/**
 * One shell script, one execution.
 *
 * Two `find` passes, not one, and the difference between them is load-bearing.
 * The NAMES pass has no size filter, because half the detectors read the file
 * list alone — languages come from extensions, the package manager comes from
 * which lockfile exists — and a repository whose only large file is a checked-in
 * bundle should not be described as having no bundle. The BODIES pass excludes
 * anything at or above the per-file cap, exactly as the per-file reader's
 * `head -c` did, so nothing downstream sees a file it could not have seen
 * before.
 *
 * `head -c` on the tar, not on the file list, so the ceiling is on BYTES
 * returned rather than on file count: an archive cut mid-member simply ends the
 * parse at the last complete one.
 */
function buildInventoryCommand(appDir: string): string {
    const prune = ['node_modules', '.git', 'dist', '.next', '.turbo', '.cache', 'build', 'venv', '.venv', '__pycache__'];
    const pruneExpr = prune.map((d) => `-name ${d}`).join(' -o ');
    const walk = `find . \\( ${pruneExpr} \\) -prune -o -type f`;
    return (
        `cd ${appDir} 2>/dev/null || exit 0; ` +
        `echo '${NAMES_MARKER}'; ` +
        `${walk} -print 2>/dev/null | head -n ${MAX_FILES}; ` +
        `echo '${TAR_MARKER}'; ` +
        `${walk} -size -${MAX_FILE_BYTES / 1024}k -print0 2>/dev/null ` +
        `| head -z -n ${MAX_FILES} ` +
        `| tar -cf - --null --no-recursion -T - 2>/dev/null ` +
        `| head -c ${STREAM_MAX_TOTAL_BYTES} ` +
        `| base64 -w 0; ` +
        `echo; echo '${END_MARKER}'`
    );
}

const stripDot = (p: string): string => (p.startsWith('./') ? p.slice(2) : p);

/** A NUL-terminated field out of a tar header. */
function tarField(header: Buffer, offset: number, length: number): string {
    const raw = header.subarray(offset, offset + length);
    const nul = raw.indexOf(0);
    return raw.subarray(0, nul === -1 ? raw.length : nul).toString('utf8');
}

/**
 * Enough POSIX tar to read what GNU tar just wrote, and no more.
 *
 * Exported for its own test. A hand-rolled parser is the part of this change
 * that can be subtly wrong — an off-by-one in the padding walks the offset into
 * the middle of the next header and every file after it disappears — and it
 * fails by returning FEWER files, which downstream reads as "a repository with
 * nothing in it" rather than as an error.
 *
 * Three cases beyond the plain one:
 *  - `L` — GNU's long-name extension, used for any path over 100 bytes. Its body
 *    IS the name of the entry that follows. Without this, every deep path in a
 *    monorepo would be read under a truncated name and never match a lookup.
 *  - a header of all zeroes, or a short read: end of archive, or the byte
 *    ceiling cut it. Stop; what has been parsed is complete and correct.
 *  - a body containing NUL: binary. Dropped, matching the per-file reader's
 *    `grep -Iq` test, because the detectors are regexes over source text.
 */
export function parseTarArchive(buf: Buffer): Map<string, string> {
    const files = new Map<string, string>();
    let offset = 0;
    let longName: string | null = null;

    while (offset + 512 <= buf.length) {
        const header = buf.subarray(offset, offset + 512);
        if (header.every((b) => b === 0)) break;

        // Consumed here whatever this member turns out to be: an `L` entry
        // names exactly the ONE member after it.
        const pendingLongName = longName;
        longName = null;

        const prefix = tarField(header, 345, 155);
        const shortName = tarField(header, 0, 100);
        const typeFlag = String.fromCharCode(header[156] ?? 0);
        const size = Number.parseInt(tarField(header, 124, 12).trim(), 8);
        offset += 512;
        if (!Number.isFinite(size) || size < 0) break;

        const end = offset + size;
        // Cut by the byte ceiling mid-member. Everything before it stands.
        if (end > buf.length) break;
        const body = buf.subarray(offset, end);

        if (typeFlag === 'L') {
            const nul = body.indexOf(0);
            longName = body.subarray(0, nul === -1 ? body.length : nul).toString('utf8');
        } else if (typeFlag === '0' || typeFlag === '\0') {
            // A long name is already whole; only the split short/prefix form is
            // rejoined. Getting that backwards produces `prefix/prefix/path`.
            const full = stripDot(
                pendingLongName ?? (prefix ? `${prefix}/${shortName}` : shortName),
            );
            if (full && !body.includes(0)) files.set(full, body.toString('utf8'));
        }
        // Members are padded to a 512-byte boundary.
        offset = end + ((512 - (size % 512)) % 512);
    }
    return files;
}

/** Split the one execution's stdout into its two sections. */
export function parseInventoryOutput(stdout: string): RepoInventory {
    const namesAt = stdout.indexOf(NAMES_MARKER);
    const tarAt = stdout.indexOf(TAR_MARKER);
    const endAt = stdout.indexOf(END_MARKER);
    if (namesAt === -1 || tarAt === -1 || tarAt < namesAt) {
        // Degraded-safe, like everything else on this path: an empty inventory
        // produces the analyzer's own degraded result rather than a throw.
        return { files: [], contents: new Map(), execCount: 1, truncated: false };
    }

    const files = stdout
        .slice(namesAt + NAMES_MARKER.length, tarAt)
        .split('\n')
        .map((line) => stripDot(line.trim()))
        .filter((p) => p.length > 0);

    const b64 = stdout
        .slice(tarAt + TAR_MARKER.length, endAt === -1 ? undefined : endAt)
        .replace(/\s+/g, '');
    const archive = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
    const contents = parseTarArchive(archive);

    return {
        files,
        contents,
        execCount: 1,
        truncated: archive.length >= STREAM_MAX_TOTAL_BYTES,
    };
}

/**
 * Read a container's `/app` in one execution.
 *
 * Degraded-safe throughout: an exec that fails, a container that is gone, a
 * `tar` that is not installed — every one of them ends in an empty inventory,
 * which `analyzeRepository` already turns into its documented degraded result.
 * An import whose analysis is thin is a workspace you can still work in; an
 * import that 500s is not.
 */
export async function readRepoInventory(
    containerId: string,
    exec: ContainerExec,
    appDir: string = DEFAULT_APP_DIR,
): Promise<RepoInventory> {
    try {
        const r = await exec(containerId, buildInventoryCommand(appDir));
        if (r.exitCode !== 0 && !r.stdout.includes(NAMES_MARKER)) {
            return { files: [], contents: new Map(), execCount: 1, truncated: false };
        }
        return parseInventoryOutput(r.stdout);
    } catch {
        return { files: [], contents: new Map(), execCount: 0, truncated: false };
    }
}

/**
 * The same `RepoFileSystem` the analyzer already reads through, served out of an
 * inventory that is already in memory.
 *
 * This is what makes the change invisible to `analyzer.ts`: its unbounded
 * `Promise.all` over three thousand `readFile` calls still runs, and every one
 * of them is now a Map lookup.
 */
export function fileSystemFromInventory(inventory: RepoInventory): RepoFileSystem {
    return {
        listFiles: (): Promise<string[]> => Promise.resolve(inventory.files),
        readFile: (relPath: string): Promise<string | null> =>
            Promise.resolve(inventory.contents.get(relPath) ?? null),
    };
}

/**
 * `createContainerFileSystem`'s replacement, for a caller that wants nothing but
 * the file system. Prefer `readRepoInventory` directly when the inventory itself
 * is useful — the import path feeds the very same file list to `stack-detector`
 * rather than walking the tree a second time to get it.
 */
export async function createStreamedContainerFileSystem(
    containerId: string,
    exec: ContainerExec,
    appDir: string = DEFAULT_APP_DIR,
): Promise<RepoFileSystem> {
    return fileSystemFromInventory(await readRepoInventory(containerId, exec, appDir));
}
