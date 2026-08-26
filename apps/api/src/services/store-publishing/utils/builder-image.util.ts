// Ensure the Android builder image is present before launching a container.
//
// The store lane runs THREE container operations against this image — keystore
// generation, the source audit scan, and the AAB build — and the image is built
// on the host (`bash apk-build-worker/build.sh`), not pulled from a registry. So
// a missing image is a realistic deployment state, and without this check it
// surfaces as an opaque Dockerode 404 with no hint about what to do.
//
// Mirrors ApkBuildService.ensureBuilderImage, but shared and cached per (docker,
// image) pair so a burst of operations inspects at most once.

import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import { withTimeout } from './container-file.util.js';

/** Images already proven present in this process. */
const verified = new Set<string>();

export async function ensureBuilderImage(
  docker: Dockerode,
  image: string,
  log: FastifyBaseLogger,
): Promise<void> {
  if (verified.has(image)) return;

  try {
    await docker.getImage(image).inspect();
    verified.add(image);
    return;
  } catch {
    // Not present locally — fall through and try a pull.
  }

  try {
    const stream = await docker.pull(image);
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        docker.modem.followProgress(stream, (e: Error | null) => (e ? reject(e) : resolve()));
      }),
      600_000,
      'pull builder image',
    );
    verified.add(image);
    log.info({ image }, 'store_builder_image_pulled');
  } catch (err) {
    throw new AppError(
      `The Android build image "${image}" is missing and could not be pulled ` +
        `(${err instanceof Error ? err.message : String(err)}). ` +
        `Build it on the host: \`bash apk-build-worker/build.sh\`.`,
      { code: 'STORE_BUILDER_IMAGE_MISSING', statusCode: 503 },
    );
  }
}

/** Test seam — lets a unit test start from a clean cache. */
export function resetBuilderImageCache(): void {
  verified.clear();
}
