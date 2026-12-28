// Directory walking shared by plan validation (glob expansion against the template) and the fork snapshot.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Never part of the source: dependencies, build output, VCS, the harness's own scratch and its live state. `.astra-engine` holds the session database, its
 * WAL and shared-memory files, the logs and telemetry: the fork's snapshot audit restored them at the join (2026-11-02, Figma lanes run 1: the engine log was
 * rewound to the fork and the 32 KB SQLite `-shm` file put back under a live database).
 */
export const SKIP_DIRS = new Set(['node_modules', '.next', '.next-verify', '.expo', '.git', 'dist', 'build', 'web-build', '.astra', '.astra-engine', '.turbo', '.cache']);

/** Relative POSIX paths of every file under `root`, sorted, at most `limit` (a runaway tree must not stall the harness). */
export function listFiles(root: string, limit = 5000): string[] {
  const out: string[] = [];
  const walk = (base: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(path.join(root, base)).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (out.length >= limit) return;
      if (SKIP_DIRS.has(name)) continue;
      const rel = base ? `${base}/${name}` : name;
      let dir = false;
      try {
        dir = statSync(path.join(root, rel)).isDirectory();
      } catch {
        continue;
      }
      if (dir) walk(rel);
      else out.push(rel);
    }
  };
  walk('');
  return out;
}

export const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
export const hasWildcard = (p: string): boolean => /[*?]/.test(p);
