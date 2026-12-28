// Snapshot audit (docs/astra-rebuild/24 5.4.2): permission rules do not govern shell writes, so the tree is copied before the workers start
// and compared after they finish. A changed path outside every worker's ownership is a violation: reported and restored.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { listFiles } from '../workplan/files.js';
import { ownedBy } from '../workplan/validate.js';

/** Bigger files are not source; they are neither tracked nor restored. */
const MAX_TRACKED_BYTES = 2 * 1024 * 1024;

const sha = (file: string): string => createHash('sha1').update(new Uint8Array(readFileSync(file))).digest('hex');
const tracked = (file: string): boolean => {
  try {
    return statSync(file).size <= MAX_TRACKED_BYTES;
  } catch {
    return false;
  }
};

type Manifest = Record<string, string>;
const manifestFile = (snapshotDir: string): string => path.join(snapshotDir, 'manifest.json');

export function takeSnapshot(directory: string, snapshotDir: string): number {
  rmSync(snapshotDir, { recursive: true, force: true });
  const manifest: Manifest = {};
  for (const rel of listFiles(directory)) {
    const file = path.join(directory, rel);
    if (!tracked(file)) continue;
    manifest[rel] = sha(file);
    const copy = path.join(snapshotDir, 'files', rel);
    mkdirSync(path.dirname(copy), { recursive: true });
    cpSync(file, copy);
  }
  mkdirSync(snapshotDir, { recursive: true });
  writeFileSync(manifestFile(snapshotDir), JSON.stringify(manifest));
  return Object.keys(manifest).length;
}

export interface Violation {
  path: string;
  change: 'modified' | 'added' | 'removed';
}

/** Changed paths outside `allowed` (globs and exact paths), restored from the snapshot. A missing snapshot reports nothing. */
export function auditAndRestore(directory: string, snapshotDir: string, allowed: readonly string[]): Violation[] {
  if (!existsSync(manifestFile(snapshotDir))) return [];
  const before = JSON.parse(readFileSync(manifestFile(snapshotDir), 'utf8')) as Manifest;
  const now = new Set(listFiles(directory));
  const violations: Violation[] = [];
  for (const rel of [...new Set([...Object.keys(before), ...now])].sort()) {
    if (ownedBy(rel, allowed)) continue;
    const file = path.join(directory, rel);
    const was = before[rel];
    if (was === undefined) {
      if (tracked(file)) violations.push({ path: rel, change: 'added' });
    } else if (!now.has(rel)) violations.push({ path: rel, change: 'removed' });
    else if (tracked(file) && sha(file) !== was) violations.push({ path: rel, change: 'modified' });
  }
  for (const v of violations) {
    const file = path.join(directory, v.path);
    if (v.change === 'added') rmSync(file, { force: true });
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      cpSync(path.join(snapshotDir, 'files', v.path), file);
    }
  }
  return violations;
}

export const dropSnapshot = (snapshotDir: string): void => rmSync(snapshotDir, { recursive: true, force: true });
