// Container-backed RepoFileSystem — reads a cloned repo's files out of /app
// inside a sandbox container via the output-capturing exec primitive. The
// production counterpart to the in-memory FS used in analyzer tests.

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
