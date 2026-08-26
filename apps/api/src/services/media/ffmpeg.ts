// Host-side ffmpeg/ffprobe helpers for the scroll-video hero.
//
// The generated site scrubs a canvas through a folder of WebP stills, so the
// clip fal.ai returns has to be downloaded and decoded HERE, on the host, into
// plain files that are staged into the project. The sandbox has no network and
// no ffmpeg, so none of this can happen container-side.
//
// Every export is DEGRADED-SAFE: `false` / `null` / `0` on any failure
// (missing binary, non-2xx download, ffmpeg non-zero exit, timeout, bad
// output, oversized body). Nothing here throws — including for a malformed
// argument from a non-TypeScript caller.
//
// The download is bounded in BOTH dimensions — time (`timeoutMs`) and bytes
// (MAX_DOWNLOAD_BYTES) — and deletes its partial file on every failure path.
//
// Processes are spawned with execFile (argv array), never a shell string — the
// video URL, prompt-derived paths and width all originate from model output, so
// a shell would be a command-injection surface.
//
// BINARY RESOLUTION, in order: an explicit override (config.media.ffmpegPath ←
// FFMPEG_PATH) → the process env (FFMPEG_PATH / FFPROBE_PATH) → the bundled
// static binary.
// > [!warning] This repo's .npmrc sets `ignore-scripts=true`, so
// > `ffmpeg-static`'s postinstall download does NOT run and its binary is
// > absent from node_modules. ffprobe-static ships its binaries inside the
// > tarball (no script) and works as-is. In practice FFMPEG_PATH must point at
// > a real ffmpeg (image-provided, or a manually fetched static build);
// > without it frame extraction degrades to "no video" instead of crashing.

import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { finished, pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { path as ffprobeStaticPath } from 'ffprobe-static';
import type { MediaLogger } from './fal.client.js';

const execFileAsync = promisify(execFile);

/**
 * ffmpeg-static is CJS (`module.exports = <path>`) but ships an ES-style
 * `.d.ts`, so under Node16 resolution TS types the default import as the module
 * NAMESPACE while Node/vite hand us the bare string. Normalise both shapes once
 * here instead of casting at every use. `null` = binary unavailable on this
 * platform (or never downloaded — see the .npmrc note above).
 */
const FFMPEG_STATIC_PATH: string | null =
  typeof ffmpegStatic === 'string'
    ? ffmpegStatic
    : ((ffmpegStatic as unknown as { default?: string | null }).default ?? null);

/** Frames written by extractFrames — `frame-0001.webp`, `frame-0002.webp`, … */
const FRAME_PATTERN = 'frame-%04d.webp';
const FRAME_FILE_RE = /^frame-\d+\.webp$/i;

/**
 * Default per-process ceilings. Frame extraction is the only slow one.
 * EXPORTED so the orchestrator can clamp them against its own overall deadline
 * rather than re-declaring (and silently drifting from) the same numbers.
 */
export const PROBE_TIMEOUT_MS = 30_000;
export const POSTER_TIMEOUT_MS = 60_000;
export const FRAMES_TIMEOUT_MS = 300_000;
/** ffmpeg/ffprobe are quiet here; 4 MiB of captured output is ample. */
const MAX_BUFFER = 4 * 1024 * 1024;

/**
 * Hard ceiling on a downloaded clip. The URL comes from a third party (fal's
 * CDN) and a time bound alone does NOT bound bytes — a fast host can stream
 * gigabytes inside the timeout and fill the disk out from under every concurrent
 * generation. Enforced twice: on `content-length` when the server declares one
 * (cheap, before a single byte lands) and by counting through the stream (the
 * only check that survives a missing/lying header or a chunked response).
 * 200 MB is ~20x the largest plausible 5s 1080p clip.
 */
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

/**
 * WebP quality for both the poster and the frame sequence (0-100).
 *
 * 72, not 80. The whole sequence is downloaded before the scrub can start, so
 * this number is the page's largest single cost:
 *
 * | quality | 120 frames @ 1280px | vs 3 MB target |
 * | --- | --- | --- |
 * | 80 | ~3.7 MB (~31 kB/frame) | over |
 * | 72 | ~2.8 MB (~23 kB/frame) | under |
 *
 * ~25% off the payload. The frames are motion footage painted at viewport size
 * and advanced several per second of scroll, which is close to the worst case
 * for spotting WebP artefacts by eye — the poster is the only one that is ever
 * held still.
 *
 * 82, not lower: displayed hero footage is the product's showpiece and the
 * user set quality above payload ("videos on the website should be very high
 * quality"). Real photographic footage shows banding/blocking below ~80 in a
 * way synthetic test content never did.
 */
const WEBP_QUALITY = '82';

function trimmed(value: string | undefined | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Coerce an untrusted numeric option to a positive integer, or 0 when it is not
 * one. `<= 0` alone does NOT reject NaN (every comparison with NaN is false), so
 * a NaN width would reach ffmpeg as `scale=NaN:-2` and a NaN frameCount would
 * make `fps=NaN`. Both spawn a doomed process instead of degrading cleanly.
 */
function positiveIntOrZero(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : 0;
}

/** Best-effort removal of a partial/abandoned file. Never throws. */
async function removeQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    /* already gone, never created, or not ours to delete */
  }
}

/**
 * Delete a partial download only once its write stream has let go of the file.
 *
 * `createWriteStream` opens the descriptor ASYNCHRONOUSLY, so a body that errors
 * on its first chunk makes `pipeline` reject while that `open()` is still in
 * flight. Unlinking at that instant throws ENOENT — the file really is not there
 * yet — which `removeQuietly` correctly swallows; the open then completes and
 * CREATES the file, leaving the partial download on disk with nothing left to
 * clean it up. Measured on a tight loop of immediately-erroring streams, 78% of
 * partial files survived the cleanup that was supposed to remove them.
 *
 * Awaiting the stream instead settles after any late open has resolved and the
 * descriptor is closed, so the unlink acts on the file that actually exists.
 * `finished` rejects with the stream's own error (which the caller has already
 * reported), so it is deliberately swallowed here.
 */
async function removeWhenClosed(
  sink: NodeJS.WritableStream | null,
  filePath: string,
): Promise<void> {
  // Null when the failure landed before the stream was ever constructed, in
  // which case there is no descriptor to wait on.
  if (sink !== null) await finished(sink).catch(() => {});
  await removeQuietly(filePath);
}

/**
 * Resolve the ffmpeg binary: explicit override → FFMPEG_PATH → ffmpeg-static.
 * Returns null when none is available (unsupported platform / binary never
 * downloaded), which callers surface as a degraded no-op.
 */
export function resolveFfmpegPath(override?: string | undefined): string | null {
  const explicit = trimmed(override);
  if (explicit.length > 0) return explicit;
  const fromEnv = trimmed(process.env.FFMPEG_PATH);
  if (fromEnv.length > 0) return fromEnv;
  return FFMPEG_STATIC_PATH;
}

/**
 * Resolve the ffprobe binary: explicit override → FFPROBE_PATH → ffprobe-static.
 * FFPROBE_PATH is an undocumented escape hatch read straight from the process
 * env (same pattern as openrouter.client.ts's OPENROUTER_BASE_URL) — the
 * validated schema only carries FFMPEG_PATH, because the bundled ffprobe
 * actually ships and rarely needs replacing.
 */
export function resolveFfprobePath(override?: string | undefined): string | null {
  const explicit = trimmed(override);
  if (explicit.length > 0) return explicit;
  const fromEnv = trimmed(process.env.FFPROBE_PATH);
  if (fromEnv.length > 0) return fromEnv;
  return trimmed(ffprobeStaticPath) || null;
}

export interface DownloadToFileOptions {
  /** Abort the download after this many ms. */
  timeoutMs: number;
  /** Byte ceiling; defaults to MAX_DOWNLOAD_BYTES. */
  maxBytes?: number | undefined;
  log?: MediaLogger | undefined;
}

/**
 * Read `content-length` defensively. Not every Response-alike carries a
 * `headers` object (test doubles, and a few polyfills), and a lying/absent
 * header must degrade to "unknown" rather than throw — the streaming counter
 * below is the check that actually enforces the cap.
 */
function declaredContentLength(response: Response): number | null {
  try {
    const raw = (response.headers as Headers | undefined)?.get('content-length');
    if (raw === null || raw === undefined) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Thrown internally to unwind `pipeline` when the byte cap trips. */
class DownloadTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`download exceeded ${bytes} bytes`);
    this.name = 'DownloadTooLargeError';
  }
}

/**
 * Stream a remote file to disk. Streams rather than buffering — a 5s 1080p clip
 * is tens of MB and several generations can run at once. Returns false on a
 * non-2xx, an empty body, a network error/abort, a write failure, or a body that
 * exceeds the byte cap.
 *
 * BOUNDED IN BOTH DIMENSIONS: `timeoutMs` bounds wall-clock, `maxBytes` bounds
 * disk. On ANY failure the partial file is deleted, so a half-written clip never
 * survives to be probed (ffprobe on a truncated mp4 is a slow, confusing failure)
 * nor leaks tens of MB per generation.
 */
export async function downloadToFile(
  url: string,
  destPath: string,
  opts: DownloadToFileOptions,
): Promise<boolean> {
  // Defensive: these arrive from model-derived plumbing, and a non-string here
  // must degrade like every other failure rather than throw past the caller.
  const sourceUrl = trimmed(url);
  const target = trimmed(destPath);
  if (sourceUrl.length === 0 || target.length === 0) return false;

  const maxBytes = positiveIntOrZero(opts.maxBytes ?? MAX_DOWNLOAD_BYTES) || MAX_DOWNLOAD_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  let started = false;
  // Held so the failure path can wait for it to close before deleting the
  // partial file — see `removeWhenClosed`.
  let sink: ReturnType<typeof createWriteStream> | null = null;
  try {
    const response = await fetch(sourceUrl, { method: 'GET', signal: controller.signal });
    if (!response.ok || response.body === null) {
      opts.log?.warn({ caller: 'media_download', status: response.status }, 'media_download_non_ok');
      return false;
    }

    // Cheap pre-flight: refuse an oversized body before a byte touches the disk.
    const declared = declaredContentLength(response);
    if (declared !== null && declared > maxBytes) {
      opts.log?.warn(
        { caller: 'media_download', content_length: declared, max_bytes: maxBytes },
        'media_download_too_large',
      );
      return false;
    }

    await mkdir(path.dirname(target), { recursive: true });
    started = true;
    let received = 0;
    sink = createWriteStream(target);
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
      // Counting pass-through: the ONLY cap that holds when the server omits or
      // understates content-length. Throwing here makes `pipeline` destroy both
      // the source and the write stream, so nothing keeps draining the socket.
      async function* cap(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
        for await (const chunk of source) {
          received += chunk.byteLength;
          if (received > maxBytes) throw new DownloadTooLargeError(maxBytes);
          yield chunk;
        }
      },
      sink,
    );
    return true;
  } catch (err) {
    if (err instanceof DownloadTooLargeError) {
      opts.log?.warn(
        { caller: 'media_download', max_bytes: maxBytes },
        'media_download_too_large',
      );
    } else {
      opts.log?.warn(
        { caller: 'media_download', err: (err as Error).message },
        'media_download_failed',
      );
    }
    if (started) await removeWhenClosed(sink, target);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface ProbeOptions {
  ffprobePath?: string | undefined;
  timeoutMs?: number | undefined;
  log?: MediaLogger | undefined;
}

/**
 * Container duration in seconds via
 * `ffprobe -v error -show_entries format=duration -of csv=p=0`.
 * Returns null when the binary is missing, the probe fails, or the value is
 * not a positive finite number (e.g. "N/A" for a malformed download).
 */
export async function probeDurationSeconds(
  videoPath: string,
  opts: ProbeOptions = {},
): Promise<number | null> {
  const bin = resolveFfprobePath(opts.ffprobePath);
  if (bin === null) {
    opts.log?.warn({ caller: 'media_probe' }, 'ffprobe_binary_unavailable');
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      bin,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoPath],
      { timeout: opts.timeoutMs ?? PROBE_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true },
    );
    const seconds = Number.parseFloat(String(stdout).trim());
    if (!Number.isFinite(seconds) || seconds <= 0) {
      opts.log?.warn({ caller: 'media_probe', stdout: String(stdout).trim() }, 'ffprobe_bad_duration');
      return null;
    }
    return seconds;
  } catch (err) {
    opts.log?.warn({ caller: 'media_probe', err: (err as Error).message }, 'ffprobe_failed');
    return null;
  }
}

/**
 * Format an fps value for the `fps=` filter: 6dp max, trailing zeros trimmed,
 * so 120/5 renders as "24" rather than "24.000000".
 */
export function formatFps(fps: number): string {
  return String(Math.round(fps * 1e6) / 1e6);
}

/** Count the frame files actually produced in `outDir`. 0 when unreadable. */
async function countFrames(outDir: string): Promise<number> {
  try {
    const entries = await readdir(outDir);
    return entries.filter((name) => FRAME_FILE_RE.test(name)).length;
  } catch {
    return 0;
  }
}

/**
 * Delete every pre-existing `frame-NNNN.webp` in `outDir` before a fresh
 * extraction.
 *
 * WHY: ffmpeg overwrites `frame-0001…N` but never removes the tail of a LONGER
 * previous run, so a reused directory keeps stale frames past the new count.
 * `countFrames` would then report the old total, the manifest would promise
 * frames from two different clips, and the scrub would jump mid-scroll.
 *
 * > [!important] Deliberately TARGETED, not `rm -rf outDir`. Under the flat
 * > output layout the orchestrator uses, `outDir` is the work directory itself —
 * > it also holds `video.mp4`, which is the INPUT to this very call, plus
 * > `poster.webp`. A recursive wipe here would delete the clip being decoded.
 * > Only frame files affect the count, so only frame files are removed.
 */
async function pruneStaleFrames(outDir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(outDir);
  } catch {
    return; // fresh directory — nothing to prune
  }
  await Promise.all(
    entries
      .filter((name) => FRAME_FILE_RE.test(name))
      .map((name) => removeQuietly(path.join(outDir, name))),
  );
}

export interface ExtractFramesOptions {
  /** Target number of frames across the whole clip. */
  frameCount: number;
  /** Output width in px; height is derived (`-2` keeps the aspect ratio even). */
  width: number;
  /** Skip the ffprobe round-trip when the duration is already known. */
  durationSeconds?: number | undefined;
  ffmpegPath?: string | undefined;
  ffprobePath?: string | undefined;
  timeoutMs?: number | undefined;
  log?: MediaLogger | undefined;
}

/**
 * Decode the clip into `outDir/frame-0001.webp …` at a constant fps chosen so
 * the whole clip yields ~`frameCount` frames (fps = frameCount / duration).
 *
 * Returns the ACTUAL number of frames on disk, which routinely differs from the
 * request by ±1-2 (the fps filter samples on presentation timestamps, so the
 * final partial interval may or may not land a frame). Callers should use the
 * returned count, never the requested one. Returns 0 on any failure.
 */
export async function extractFrames(
  videoPath: string,
  outDir: string,
  opts: ExtractFramesOptions,
): Promise<number> {
  const bin = resolveFfmpegPath(opts.ffmpegPath);
  if (bin === null) {
    opts.log?.warn({ caller: 'media_frames' }, 'ffmpeg_binary_unavailable');
    return 0;
  }
  // NaN-safe: `<= 0` lets NaN through (NaN comparisons are always false), which
  // would build `fps=NaN,scale=NaN:-2` and spawn a guaranteed-failing ffmpeg.
  const frameCount = positiveIntOrZero(opts.frameCount);
  const width = positiveIntOrZero(opts.width);
  if (frameCount === 0 || width === 0) return 0;

  const duration =
    opts.durationSeconds !== undefined && Number.isFinite(opts.durationSeconds) && opts.durationSeconds > 0
      ? opts.durationSeconds
      : await probeDurationSeconds(videoPath, {
          ffprobePath: opts.ffprobePath,
          log: opts.log,
        });
  if (duration === null) return 0;

  const fps = formatFps(frameCount / duration);
  try {
    await mkdir(outDir, { recursive: true });
    // Clear the previous run's frames FIRST — see pruneStaleFrames.
    await pruneStaleFrames(outDir);
    await execFileAsync(
      bin,
      [
        // -y: never prompt to overwrite. stdin is not attached, so a prompt
        // would hang the process until the timeout fires.
        '-y',
        '-i',
        videoPath,
        '-vf',
        // min(iw,…) so a 720p source is never UPSCALED to the target width —
        // upscaling adds bytes and softness, never quality. The cap still
        // bounds a 4K source to the configured width.
        `fps=${fps},scale='min(iw,${width})':-2`,
        '-c:v',
        'libwebp',
        '-quality',
        WEBP_QUALITY,
        path.join(outDir, FRAME_PATTERN),
      ],
      { timeout: opts.timeoutMs ?? FRAMES_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true },
    );
  } catch (err) {
    opts.log?.warn({ caller: 'media_frames', err: (err as Error).message }, 'ffmpeg_frames_failed');
    return 0;
  }

  const actual = await countFrames(outDir);
  opts.log?.info(
    { caller: 'media_frames', requested: frameCount, actual, fps, width },
    'media_frames_extracted',
  );
  return actual;
}

export interface ExtractPosterOptions {
  /** Output width in px; height is derived (`-2` keeps the aspect ratio even). */
  width: number;
  ffmpegPath?: string | undefined;
  timeoutMs?: number | undefined;
  log?: MediaLogger | undefined;
}

/**
 * Write the clip's first frame to `posterPath` as WebP — what the generated
 * component paints before (or instead of) the frame sequence. Returns false on
 * any failure.
 */
export async function extractPoster(
  videoPath: string,
  posterPath: string,
  opts: ExtractPosterOptions,
): Promise<boolean> {
  const bin = resolveFfmpegPath(opts.ffmpegPath);
  if (bin === null) {
    opts.log?.warn({ caller: 'media_poster' }, 'ffmpeg_binary_unavailable');
    return false;
  }
  // NaN-safe (see extractFrames): `<= 0` alone would let NaN reach `scale=NaN`.
  const width = positiveIntOrZero(opts.width);
  if (width === 0) return false;

  try {
    await mkdir(path.dirname(posterPath), { recursive: true });
    await execFileAsync(
      bin,
      [
        '-y',
        '-i',
        videoPath,
        '-frames:v',
        '1',
        '-vf',
        // Same no-upscale rule as extractFrames: the poster is the still the
        // viewer holds on, so a softened upscale is worse than a smaller sharp one.
        `scale='min(iw,${width})':-2`,
        '-c:v',
        'libwebp',
        '-quality',
        WEBP_QUALITY,
        // Single-image output: newer ffmpeg refuses a non-sequence image muxer
        // target without it ("Could not write header … specify -update true").
        // A no-op on builds that do not require it.
        '-update',
        '1',
        posterPath,
      ],
      { timeout: opts.timeoutMs ?? POSTER_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true },
    );
    return true;
  } catch (err) {
    opts.log?.warn({ caller: 'media_poster', err: (err as Error).message }, 'ffmpeg_poster_failed');
    return false;
  }
}
