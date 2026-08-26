// REAL ffmpeg/ffprobe integration test — the one place the argv this module
// builds is proven against an actual binary.
//
// Everything else in this directory mocks `node:child_process`, which pins the
// argv we INTEND to send but cannot catch the failures that only a real ffmpeg
// produces: a filter graph it rejects, an encoder the build lacks (libwebp is
// not in every ffmpeg), a muxer that now demands `-update 1` for single-image
// output, or an off-by-one in the frame count the `fps=` filter actually emits.
// Those are exactly the bugs that turn into "the hero silently never appears".
//
// SKIPPED unless FFMPEG_PATH (and, where a probe is needed, FFPROBE_PATH) point
// at real binaries, so CI without ffmpeg stays green. Run it locally with the
// values from `.env`:
//
//   FFMPEG_PATH=... FFPROBE_PATH=... pnpm vitest run src/services/media
//
// The fixture is generated on the fly from ffmpeg's own `lavfi` testsrc — no
// binary checked into the repo, and no network.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  probeDurationSeconds,
  extractFrames,
  extractPoster,
  resolveFfmpegPath,
  resolveFfprobePath,
} from '../ffmpeg.js';

const execFileAsync = promisify(execFile);

const FFMPEG = process.env.FFMPEG_PATH ?? '';
const FFPROBE = process.env.FFPROBE_PATH ?? '';
const HAS_FFMPEG = FFMPEG.trim().length > 0;

/** Keep it small and short — this suite must stay a couple of seconds. */
const CLIP_SECONDS = 1;
const FRAME_COUNT = 8;
const FRAME_WIDTH = 320;

describe.skipIf(!HAS_FFMPEG)('ffmpeg integration (real binaries)', () => {
  let tmpDir: string;
  let clipPath: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'md-media-integration-'));
    clipPath = path.join(tmpDir, 'clip.mp4');
    // A synthetic 1s clip straight from ffmpeg's test source generator.
    await execFileAsync(
      FFMPEG,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `testsrc=duration=${CLIP_SECONDS}:size=640x480:rate=30`,
        '-pix_fmt',
        'yuv420p',
        clipPath,
      ],
      { timeout: 60_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
    );
  }, 90_000);

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('resolves the configured binaries', () => {
    expect(resolveFfmpegPath()).toBe(FFMPEG);
    if (FFPROBE.trim().length > 0) expect(resolveFfprobePath()).toBe(FFPROBE);
  });

  it('probeDurationSeconds reads the real container duration', async () => {
    const duration = await probeDurationSeconds(clipPath, {
      ...(FFPROBE.trim().length > 0 ? { ffprobePath: FFPROBE } : {}),
    });
    expect(duration).not.toBeNull();
    expect(duration!).toBeGreaterThan(CLIP_SECONDS - 0.2);
    expect(duration!).toBeLessThan(CLIP_SECONDS + 0.2);
  }, 60_000);

  it('extractFrames writes exactly the requested sequence with the expected names', async () => {
    const outDir = path.join(tmpDir, 'frames');
    const count = await extractFrames(clipPath, outDir, {
      frameCount: FRAME_COUNT,
      width: FRAME_WIDTH,
      ffmpegPath: FFMPEG,
      ...(FFPROBE.trim().length > 0 ? { ffprobePath: FFPROBE } : {}),
    });

    // fps = 8 / 1s ⇒ 8 samples. The ±1-2 tolerance the API documents is for
    // awkward durations; on an exact 1.0s clip the count is deterministic.
    expect(count).toBe(FRAME_COUNT);

    const entries = (await readdir(outDir)).filter((f) => f.endsWith('.webp')).sort();
    expect(entries).toEqual([
      'frame-0001.webp',
      'frame-0002.webp',
      'frame-0003.webp',
      'frame-0004.webp',
      'frame-0005.webp',
      'frame-0006.webp',
      'frame-0007.webp',
      'frame-0008.webp',
    ]);
    // libwebp really encoded something.
    for (const name of entries) {
      expect((await stat(path.join(outDir, name))).size).toBeGreaterThan(0);
    }
  }, 120_000);

  // STALE-FRAME REGRESSION. ffmpeg overwrites frame-0001…N but never deletes the
  // tail of a longer previous run, so a reused directory used to report the OLD
  // total — a manifest promising frames from two different clips.
  it('a second run into the SAME dir yields exactly the new count (stale frames cleaned)', async () => {
    const outDir = path.join(tmpDir, 'reused');
    // Seed a longer previous run than the one we are about to do.
    const first = await extractFrames(clipPath, outDir, {
      frameCount: FRAME_COUNT * 2,
      width: FRAME_WIDTH,
      ffmpegPath: FFMPEG,
      ...(FFPROBE.trim().length > 0 ? { ffprobePath: FFPROBE } : {}),
    });
    expect(first).toBe(FRAME_COUNT * 2);
    // A non-frame sibling must survive the prune (under the flat layout this dir
    // also holds video.mp4 — the INPUT — and poster.webp).
    await writeFile(path.join(outDir, 'poster.webp'), 'keep-me');

    const second = await extractFrames(clipPath, outDir, {
      frameCount: FRAME_COUNT,
      width: FRAME_WIDTH,
      ffmpegPath: FFMPEG,
      ...(FFPROBE.trim().length > 0 ? { ffprobePath: FFPROBE } : {}),
    });
    expect(second).toBe(FRAME_COUNT);

    const entries = await readdir(outDir);
    expect(entries.filter((f) => /^frame-\d+\.webp$/.test(f))).toHaveLength(FRAME_COUNT);
    expect(entries).not.toContain(`frame-00${FRAME_COUNT * 2}.webp`);
    expect(entries).toContain('poster.webp');
  }, 120_000);

  it('extractPoster writes a non-empty single WebP still', async () => {
    const posterPath = path.join(tmpDir, 'poster-out.webp');
    const ok = await extractPoster(clipPath, posterPath, {
      width: FRAME_WIDTH,
      ffmpegPath: FFMPEG,
    });
    expect(ok).toBe(true);
    expect((await stat(posterPath)).size).toBeGreaterThan(0);
  }, 60_000);
});
