// Zip-slip regression guard for archive.util.
//
// The extractors are currently unreferenced in src/, so these tests are the only
// thing standing between the next caller and an arbitrary-file-write bug: they
// pin the behaviour BEFORE a feature wires user-supplied zips into them.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import AdmZip from 'adm-zip';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractZipBuffer, extractZipFile } from './archive.util.js';

let work: string;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'archive-util-test-'));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true }).catch(() => {});
});

/** A zip containing exactly the given entries. */
function zipWith(entries: Array<[string, string]>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of entries) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer();
}

/**
 * A zip whose stored entry name is `hostileName`, verbatim.
 *
 * adm-zip's `addFile` SANITIZES traversal out of a name as it writes, so a
 * hostile archive cannot be produced with its own API — but its read path
 * preserves whatever bytes are in the file, which is exactly the attack. We
 * therefore write the entry under an equal-length placeholder and patch the
 * name bytes in place (they appear in both the local header and the central
 * directory), yielding the real-world archive a hostile client would upload.
 */
function hostileZip(hostileName: string, content = 'pwned'): Buffer {
  const placeholder = 'Z'.repeat(Buffer.byteLength(hostileName));
  const zip = new AdmZip();
  zip.addFile(placeholder, Buffer.from(content));
  const buf = zip.toBuffer();

  const from = Buffer.from(placeholder);
  const to = Buffer.from(hostileName);
  let at = buf.indexOf(from);
  let patched = 0;
  while (at !== -1) {
    to.copy(buf, at);
    patched += 1;
    at = buf.indexOf(from, at + 1);
  }
  if (patched === 0) throw new Error('fixture failed: placeholder not found in zip bytes');
  return buf;
}

describe('extractZipBuffer', () => {
  it('extracts a well-formed archive', async () => {
    const dest = join(work, 'out');
    await extractZipBuffer(zipWith([['a.txt', 'hello'], ['nested/b.txt', 'world']]), dest);
    expect(await readFile(join(dest, 'a.txt'), 'utf8')).toBe('hello');
    expect(await readFile(join(dest, 'nested', 'b.txt'), 'utf8')).toBe('world');
  });

  it('rejects an entry that escapes the destination via ../', async () => {
    const dest = join(work, 'out');
    await expect(
      extractZipBuffer(hostileZip('../escaped.txt'), dest),
    ).rejects.toThrow(/unsafe zip entry/i);
    // The whole archive is refused — nothing is written anywhere.
    expect(existsSync(join(work, 'escaped.txt'))).toBe(false);
  });

  it('rejects a deep traversal that would reach outside the temp tree', async () => {
    const dest = join(work, 'out');
    await expect(
      extractZipBuffer(hostileZip('../../../../../../tmp/evil.txt'), dest),
    ).rejects.toThrow(/unsafe zip entry/i);
  });

  it('rejects a backslash-separated traversal (zip written on Windows)', async () => {
    const dest = join(work, 'out');
    await expect(
      extractZipBuffer(hostileZip('..\\escaped.txt'), dest),
    ).rejects.toThrow(/unsafe zip entry/i);
  });

  it('does not mistake a sibling directory with a shared prefix for the destination', async () => {
    // `<work>/out-evil/x` must not pass a naive startsWith('<work>/out') test.
    const dest = join(work, 'out');
    await expect(
      extractZipBuffer(hostileZip('../out-evil/x.txt'), dest),
    ).rejects.toThrow(/unsafe zip entry/i);
  });
});

describe('extractZipFile', () => {
  it('extracts a well-formed archive from disk', async () => {
    const zipPath = join(work, 'src.zip');
    await writeFile(zipPath, zipWith([['a.txt', 'hello']]));
    const dest = join(work, 'out');
    await extractZipFile(zipPath, dest);
    expect(await readFile(join(dest, 'a.txt'), 'utf8')).toBe('hello');
  });

  it('rejects a traversing archive from disk', async () => {
    const zipPath = join(work, 'evil.zip');
    await writeFile(zipPath, hostileZip('../escaped.txt'));
    await expect(extractZipFile(zipPath, join(work, 'out'))).rejects.toThrow(/unsafe zip entry/i);
    expect(existsSync(join(work, 'escaped.txt'))).toBe(false);
  });
});
