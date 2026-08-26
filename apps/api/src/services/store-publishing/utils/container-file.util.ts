// Pull a single file out of a container as raw bytes.
//
// `container.getArchive` always returns a tar stream, even for one file, so the
// 512-byte POSIX header has to be stripped to recover the payload. This is the
// same strip ApkBuildService.extractApk and ContainerService.extractWorkspace do;
// it lives here because the store-publishing lane needs it twice (the generated
// keystore, and the .aab) and a third hand-rolled copy is one too many.

import type { Container } from 'dockerode';

/** Bound a docker await so a wedged daemon call fails fast instead of hanging. */
export async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`store step "${label}" timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * getArchive a single path and return its contents.
 *
 * Reads the tar entry's own size header rather than assuming the rest of the
 * buffer is payload — a tar archive is null-padded to a 512-byte boundary and
 * carries two zero blocks at the end, so a naive `subarray(512)` silently appends
 * garbage. For a .jks or .aab that means a corrupt artifact that only fails much
 * later, at signing or upload.
 */
export async function extractFileFromContainer(
  container: Container,
  path: string,
  timeoutMs = 120_000,
): Promise<Buffer> {
  const tarStream = (await withTimeout(
    container.getArchive({ path }),
    timeoutMs,
    `getArchive ${path}`,
  )) as unknown as NodeJS.ReadableStream;

  const chunks: Uint8Array[] = [];
  await new Promise<void>((resolve, reject) => {
    tarStream.on('data', (c: Uint8Array) => chunks.push(c));
    tarStream.on('end', resolve);
    tarStream.on('error', reject);
  });
  const tar = Buffer.concat(chunks);

  if (tar.length < 512) {
    throw new Error(`archive for ${path} is truncated (no tar header)`);
  }
  // POSIX tar: size at offset 124, 12-byte null-padded octal; content at 512.
  const sizeOctal = tar.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim();
  const size = parseInt(sizeOctal, 8);
  if (!Number.isFinite(size) || size <= 0 || 512 + size > tar.length) {
    throw new Error(`archive for ${path} has an invalid size header (${sizeOctal || 'empty'})`);
  }
  return tar.subarray(512, 512 + size);
}
