// Archive utilities for zip extraction and filesystem traversal
// Used by the sandbox pipeline to unpack generated project zips

import AdmZip from 'adm-zip';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Zip-slip guard: refuse an archive whose entries would land outside destDir.
 *
 * `extractAllTo` resolves each entry name against the destination, so an entry
 * named `../../etc/cron.d/x` (or an absolute path) writes wherever the archive
 * author chose — arbitrary file write on the core-services HOST, with whatever
 * privileges the API process holds. adm-zip does not reject these for us, so
 * every entry is validated BEFORE a single byte is written: an archive is either
 * wholly safe or wholly rejected, never half-extracted.
 *
 * Throws (rather than skipping the bad entry) because a traversing entry means
 * the archive is hostile or corrupt; silently extracting the rest would hand the
 * caller a partial tree it believes is complete.
 */
function assertNoTraversal(zip: AdmZip, destDir: string): void {
  const root = path.resolve(destDir);
  // A trailing separator stops `/tmp/out-evil` from passing a prefix test for `/tmp/out`.
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;

  for (const entry of zip.getEntries()) {
    const name = entry.entryName;
    // Normalise both separators: a zip written on Windows can carry backslashes.
    const target = path.resolve(root, name.replace(/\\/g, '/'));
    if (target !== root && !target.startsWith(rootPrefix)) {
      throw new Error(`unsafe zip entry escapes destination: ${name}`);
    }
  }
}

/**
 * Extract a zip Buffer to destDir using AdmZip, rejecting traversal entries.
 */
export async function extractZipBuffer(buffer: Buffer, destDir: string): Promise<void> {
  const zip = new AdmZip(buffer);
  assertNoTraversal(zip, destDir);
  zip.extractAllTo(destDir, /* overwrite */ true);
}

/**
 * Extract a zip file (by path) to destDir using AdmZip, rejecting traversal entries.
 * Preferred over extractZipBuffer — avoids loading the entire zip into RAM.
 */
export async function extractZipFile(filePath: string, destDir: string): Promise<void> {
  const zip = new AdmZip(filePath);
  assertNoTraversal(zip, destDir);
  zip.extractAllTo(destDir, /* overwrite */ true);
}

/**
 * Recursively search dir for a file named `Dockerfile`.
 * Returns the absolute path to the first match, or null if not found.
 */
export async function findDockerfilePath(dir: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry);
    let stat;
    try {
      stat = await fs.stat(fullPath);
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      const found = await findDockerfilePath(fullPath);
      if (found !== null) return found;
    } else if (entry === 'Dockerfile') {
      return fullPath;
    }
  }

  return null;
}

/**
 * Recursively list all file paths relative to dir (for dockerode build context).
 */
export async function collectFilePaths(dir: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(current: string): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.readdir(current);
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(current, entry);
      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        await walk(fullPath);
      } else {
        results.push(path.relative(dir, fullPath));
      }
    }
  }

  await walk(dir);
  return results;
}
