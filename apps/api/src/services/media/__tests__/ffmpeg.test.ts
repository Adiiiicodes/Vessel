// Unit tests for the host-side ffmpeg/ffprobe helpers.
//
// `node:child_process` is mocked so NO real binary is ever spawned: the mock
// exposes an execFile carrying the `nodejs.util.promisify.custom` symbol, which
// is exactly what `promisify(execFile)` returns — so the module under test
// awaits our stub and we can assert on the argv it built. The stub also writes
// the files a real ffmpeg would, against a temp dir under os.tmpdir(), so the
// frame-counting path is exercised for real.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** True when `p` exists on disk. */
async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

const { execFileImpl } = vi.hoisted(() => ({ execFileImpl: vi.fn() }));

vi.mock('node:child_process', () => {
  const execFile = (): never => {
    throw new Error('callback-style execFile is not used by this module');
  };
  (execFile as unknown as Record<symbol, unknown>)[
    Symbol.for('nodejs.util.promisify.custom')
  ] = execFileImpl;
  return { execFile };
});

import {
  downloadToFile,
  probeDurationSeconds,
  extractFrames,
  extractPoster,
  resolveFfmpegPath,
  resolveFfprobePath,
  formatFps,
  MAX_DOWNLOAD_BYTES,
} from '../ffmpeg.js';

const FFMPEG = '/usr/bin/ffmpeg';
const FFPROBE = '/usr/bin/ffprobe';

/** argv of the Nth mocked spawn: [binary, args]. */
function callArgs(index: number): { bin: string; args: string[] } {
  const call = execFileImpl.mock.calls[index] as [string, string[]] | undefined;
  if (!call) throw new Error(`no execFile call at index ${index}`);
  return { bin: call[0], args: call[1] };
}

/** Is this spawn the ffprobe duration probe? */
function isProbe(args: string[]): boolean {
  return args.includes('-show_entries');
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'md-media-ffmpeg-'));
  vi.stubEnv('FFMPEG_PATH', '');
  vi.stubEnv('FFPROBE_PATH', '');
  execFileImpl.mockReset();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  await rm(tmpDir, { recursive: true, force: true });
});

describe('formatFps()', () => {
  it('renders a whole fps without trailing zeros', () => {
    expect(formatFps(120 / 5)).toBe('24');
  });
  it('keeps fractional precision bounded to 6dp', () => {
    expect(formatFps(120 / 5.005)).toBe('23.976024');
  });
});

describe('binary resolution', () => {
  it('prefers an explicit override over FFMPEG_PATH and the static binary', () => {
    vi.stubEnv('FFMPEG_PATH', '/env/ffmpeg');
    expect(resolveFfmpegPath('/explicit/ffmpeg')).toBe('/explicit/ffmpeg');
  });

  it('falls back to FFMPEG_PATH when no override is given', () => {
    vi.stubEnv('FFMPEG_PATH', '/env/ffmpeg');
    expect(resolveFfmpegPath()).toBe('/env/ffmpeg');
    expect(resolveFfmpegPath('   ')).toBe('/env/ffmpeg');
  });

  it('falls back to the bundled ffprobe-static binary', () => {
    const resolved = resolveFfprobePath();
    expect(resolved).toBeTruthy();
    expect(String(resolved)).toContain('ffprobe');
  });

  it('honours an FFPROBE_PATH escape hatch', () => {
    vi.stubEnv('FFPROBE_PATH', '/env/ffprobe');
    expect(resolveFfprobePath()).toBe('/env/ffprobe');
    expect(resolveFfprobePath('/explicit/ffprobe')).toBe('/explicit/ffprobe');
  });
});

describe('probeDurationSeconds()', () => {
  it('builds the csv duration argv and parses the result', async () => {
    execFileImpl.mockResolvedValue({ stdout: '5.041667\n', stderr: '' });
    const out = await probeDurationSeconds('/tmp/video.mp4', { ffprobePath: FFPROBE });
    expect(out).toBeCloseTo(5.041667, 5);

    const { bin, args } = callArgs(0);
    expect(bin).toBe(FFPROBE);
    expect(args).toEqual([
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'csv=p=0',
      '/tmp/video.mp4',
    ]);
  });

  it('returns null for a non-numeric duration ("N/A")', async () => {
    execFileImpl.mockResolvedValue({ stdout: 'N/A\n', stderr: '' });
    expect(await probeDurationSeconds('/tmp/video.mp4', { ffprobePath: FFPROBE })).toBeNull();
  });

  it('returns null when ffprobe exits non-zero (never throws)', async () => {
    execFileImpl.mockRejectedValue(new Error('ffprobe: Invalid data found'));
    await expect(
      probeDurationSeconds('/tmp/video.mp4', { ffprobePath: FFPROBE }),
    ).resolves.toBeNull();
  });
});

describe('extractFrames()', () => {
  /** Behave like ffmpeg: answer the probe, then write `written` frame files. */
  function installFfmpeg(written: number): void {
    execFileImpl.mockImplementation(async (_bin: string, args: string[]) => {
      if (isProbe(args)) return { stdout: '5.0\n', stderr: '' };
      const pattern = args[args.length - 1]!;
      const outDir = path.dirname(pattern);
      await mkdir(outDir, { recursive: true });
      for (let i = 1; i <= written; i += 1) {
        await writeFile(path.join(outDir, `frame-${String(i).padStart(4, '0')}.webp`), 'x');
      }
      return { stdout: '', stderr: '' };
    });
  }

  it('derives fps from the probed duration and builds the libwebp argv', async () => {
    installFfmpeg(120);
    const outDir = path.join(tmpDir, 'frames');
    const count = await extractFrames(path.join(tmpDir, 'video.mp4'), outDir, {
      frameCount: 120,
      width: 1280,
      ffmpegPath: FFMPEG,
      ffprobePath: FFPROBE,
    });
    expect(count).toBe(120);

    // call 0 = probe, call 1 = the extraction
    expect(callArgs(0).bin).toBe(FFPROBE);
    const { bin, args } = callArgs(1);
    expect(bin).toBe(FFMPEG);
    expect(args).toEqual([
      '-y',
      '-i',
      path.join(tmpDir, 'video.mp4'),
      '-vf',
      "fps=24,scale='min(iw,1280)':-2",
      '-c:v',
      'libwebp',
      // 72, not 80: the whole sequence is downloaded before the scrub can
      // start, and 80 put a 120-frame 1280px hero at ~3.7 MB — over the 3 MB
      // payload target. See WEBP_QUALITY in ffmpeg.ts for the size table.
      '-quality',
      '82',
      path.join(outDir, 'frame-%04d.webp'),
    ]);
  });

  it('skips the probe when the duration is supplied', async () => {
    installFfmpeg(60);
    await extractFrames(path.join(tmpDir, 'video.mp4'), path.join(tmpDir, 'frames'), {
      frameCount: 120,
      width: 640,
      durationSeconds: 10,
      ffmpegPath: FFMPEG,
    });
    expect(execFileImpl).toHaveBeenCalledTimes(1);
    expect(callArgs(0).args).toContain("fps=12,scale='min(iw,640)':-2");
  });

  it('reports the ACTUAL frame count on disk, not the requested one', async () => {
    installFfmpeg(118);
    const count = await extractFrames(path.join(tmpDir, 'video.mp4'), path.join(tmpDir, 'frames'), {
      frameCount: 120,
      width: 1280,
      durationSeconds: 5,
      ffmpegPath: FFMPEG,
    });
    expect(count).toBe(118);
  });

  it('respects FFMPEG_PATH when no explicit override is passed', async () => {
    vi.stubEnv('FFMPEG_PATH', '/opt/custom/ffmpeg');
    installFfmpeg(10);
    await extractFrames(path.join(tmpDir, 'video.mp4'), path.join(tmpDir, 'frames'), {
      frameCount: 10,
      width: 320,
      durationSeconds: 5,
      ffprobePath: FFPROBE,
    });
    expect(callArgs(0).bin).toBe('/opt/custom/ffmpeg');
  });

  it('returns 0 when the duration cannot be probed', async () => {
    execFileImpl.mockResolvedValue({ stdout: 'N/A\n', stderr: '' });
    const count = await extractFrames(path.join(tmpDir, 'video.mp4'), path.join(tmpDir, 'frames'), {
      frameCount: 120,
      width: 1280,
      ffmpegPath: FFMPEG,
      ffprobePath: FFPROBE,
    });
    expect(count).toBe(0);
  });

  it('returns 0 when ffmpeg fails (never throws)', async () => {
    execFileImpl.mockImplementation(async (_bin: string, args: string[]) => {
      if (isProbe(args)) return { stdout: '5.0\n', stderr: '' };
      throw new Error('ffmpeg exited 1');
    });
    await expect(
      extractFrames(path.join(tmpDir, 'video.mp4'), path.join(tmpDir, 'frames'), {
        frameCount: 120,
        width: 1280,
        ffmpegPath: FFMPEG,
        ffprobePath: FFPROBE,
      }),
    ).resolves.toBe(0);
  });

  it('returns 0 for a non-positive frame count or width without spawning', async () => {
    expect(
      await extractFrames(path.join(tmpDir, 'v.mp4'), tmpDir, {
        frameCount: 0,
        width: 1280,
        ffmpegPath: FFMPEG,
      }),
    ).toBe(0);
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  // NaN passes every `<= 0` check (all NaN comparisons are false), so the old
  // guard would have built `fps=NaN,scale=NaN:-2` and spawned a doomed ffmpeg.
  it('returns 0 for a NaN frame count or width without spawning', async () => {
    expect(
      await extractFrames(path.join(tmpDir, 'v.mp4'), tmpDir, {
        frameCount: NaN,
        width: 1280,
        ffmpegPath: FFMPEG,
      }),
    ).toBe(0);
    expect(
      await extractFrames(path.join(tmpDir, 'v.mp4'), tmpDir, {
        frameCount: 120,
        width: NaN,
        ffmpegPath: FFMPEG,
      }),
    ).toBe(0);
    expect(
      await extractFrames(path.join(tmpDir, 'v.mp4'), tmpDir, {
        frameCount: Infinity,
        width: 1280,
        ffmpegPath: FFMPEG,
      }),
    ).toBe(0);
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('truncates a fractional width/frameCount into the argv', async () => {
    installFfmpeg(5);
    await extractFrames(path.join(tmpDir, 'video.mp4'), path.join(tmpDir, 'frames'), {
      frameCount: 10.9,
      width: 640.7,
      durationSeconds: 5,
      ffmpegPath: FFMPEG,
    });
    expect(callArgs(0).args).toContain("fps=2,scale='min(iw,640)':-2");
  });

  // A REUSED outDir is the real-world case (a retry into the same work dir).
  // ffmpeg overwrites frame-0001…N but never deletes the tail of a longer
  // previous run, so stale frames would inflate the count, be promised by the
  // manifest, and make the scrub jump between two different clips mid-scroll.
  it('removes stale frames from a reused outDir so the count is not inflated', async () => {
    const outDir = path.join(tmpDir, 'frames');
    await mkdir(outDir, { recursive: true });
    // Pre-seed a LONGER previous run: 12 frames, plus a non-frame sibling.
    for (let i = 1; i <= 12; i += 1) {
      await writeFile(path.join(outDir, `frame-${String(i).padStart(4, '0')}.webp`), 'stale');
    }
    await writeFile(path.join(outDir, 'poster.webp'), 'keep-me');

    installFfmpeg(5); // the new run writes only 5
    const count = await extractFrames(path.join(tmpDir, 'video.mp4'), outDir, {
      frameCount: 5,
      width: 320,
      durationSeconds: 5,
      ffmpegPath: FFMPEG,
    });

    expect(count).toBe(5);
    const entries = await readdir(outDir);
    expect(entries.filter((f) => /^frame-/.test(f))).toHaveLength(5);
    expect(entries).not.toContain('frame-0012.webp');
    // The prune is TARGETED: under the flat layout outDir also holds video.mp4
    // (the INPUT to this very call) and poster.webp, so a recursive wipe here
    // would delete the clip being decoded. Non-frame siblings must survive.
    expect(entries).toContain('poster.webp');
    expect(await readFile(path.join(outDir, 'poster.webp'), 'utf-8')).toBe('keep-me');
  });
});

describe('extractPoster()', () => {
  it('builds a single-frame scaled webp argv', async () => {
    execFileImpl.mockResolvedValue({ stdout: '', stderr: '' });
    const posterPath = path.join(tmpDir, 'poster.webp');
    const ok = await extractPoster(path.join(tmpDir, 'video.mp4'), posterPath, {
      width: 1280,
      ffmpegPath: FFMPEG,
    });
    expect(ok).toBe(true);

    const { bin, args } = callArgs(0);
    expect(bin).toBe(FFMPEG);
    expect(args).toEqual([
      '-y',
      '-i',
      path.join(tmpDir, 'video.mp4'),
      '-frames:v',
      '1',
      '-vf',
      "scale='min(iw,1280)':-2",
      '-c:v',
      'libwebp',
      // Same encoder setting as the frames — one knob, both outputs.
      '-quality',
      '82',
      // Single-image output: newer ffmpeg refuses the image muxer without it.
      '-update',
      '1',
      posterPath,
    ]);
  });

  it('returns false when ffmpeg fails (never throws)', async () => {
    execFileImpl.mockRejectedValue(new Error('ffmpeg exited 1'));
    await expect(
      extractPoster(path.join(tmpDir, 'video.mp4'), path.join(tmpDir, 'poster.webp'), {
        width: 1280,
        ffmpegPath: FFMPEG,
      }),
    ).resolves.toBe(false);
  });

  it('returns false for a NaN width without spawning', async () => {
    expect(
      await extractPoster(path.join(tmpDir, 'video.mp4'), path.join(tmpDir, 'poster.webp'), {
        width: NaN,
        ffmpegPath: FFMPEG,
      }),
    ).toBe(false);
    expect(execFileImpl).not.toHaveBeenCalled();
  });
});

describe('downloadToFile()', () => {
  function streamResponse(text: string, headers?: Record<string, string>): Response {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      body,
      ...(headers === undefined ? {} : { headers: new Headers(headers) }),
    } as unknown as Response;
  }

  /** A body that keeps producing `chunkBytes` until cancelled — the "lying or
   *  absent content-length" case the streaming counter has to catch. */
  function endlessResponse(chunkBytes: number, headers?: Record<string, string>): Response {
    const chunk = new Uint8Array(chunkBytes).fill(65);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    return {
      ok: true,
      status: 200,
      body,
      ...(headers === undefined ? {} : { headers: new Headers(headers) }),
    } as unknown as Response;
  }

  it('streams a 2xx body to disk', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamResponse('fake-mp4-bytes')));
    const dest = path.join(tmpDir, 'nested', 'video.mp4');
    expect(await downloadToFile('https://cdn.fal.media/x.mp4', dest, { timeoutMs: 1000 })).toBe(
      true,
    );
    expect(await readFile(dest, 'utf-8')).toBe('fake-mp4-bytes');
  });

  it('returns false on a non-2xx', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 404, body: null } as unknown as Response),
    );
    expect(
      await downloadToFile('https://cdn.fal.media/x.mp4', path.join(tmpDir, 'v.mp4'), {
        timeoutMs: 1000,
      }),
    ).toBe(false);
  });

  it('returns false on a network error / abort (never throws)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('socket hang up')));
    await expect(
      downloadToFile('https://cdn.fal.media/x.mp4', path.join(tmpDir, 'v.mp4'), {
        timeoutMs: 1000,
      }),
    ).resolves.toBe(false);
  });

  it('returns false for an empty url or dest without fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await downloadToFile('  ', path.join(tmpDir, 'v.mp4'), { timeoutMs: 1000 })).toBe(false);
    expect(await downloadToFile('https://x/y.mp4', '', { timeoutMs: 1000 })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // NEVER-THROWS: the url/dest trims used to sit outside any guard.
  it('returns false for a non-string url or dest (never throws)', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      downloadToFile(undefined as unknown as string, path.join(tmpDir, 'v.mp4'), {
        timeoutMs: 1000,
      }),
    ).resolves.toBe(false);
    await expect(
      downloadToFile('https://x/y.mp4', 42 as unknown as string, { timeoutMs: 1000 }),
    ).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // BYTE CAP. A time bound alone does not bound bytes: a fast CDN can push
  // gigabytes inside the timeout and fill the disk under every concurrent
  // generation. Checked twice — declared content-length, and counted bytes.
  it('refuses an oversized body declared by content-length, before writing anything', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      streamResponse('irrelevant', { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const dest = path.join(tmpDir, 'huge.mp4');
    const log = { info: vi.fn(), warn: vi.fn() };

    expect(await downloadToFile('https://cdn.fal.media/huge.mp4', dest, { timeoutMs: 1000, log })).toBe(
      false,
    );
    expect(await exists(dest)).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ caller: 'media_download' }),
      'media_download_too_large',
    );
  });

  it('aborts and deletes the partial file when the STREAM exceeds the cap', async () => {
    // No content-length at all — only the counting pass-through can catch this.
    const fetchMock = vi.fn().mockResolvedValue(endlessResponse(64 * 1024));
    vi.stubGlobal('fetch', fetchMock);
    const dest = path.join(tmpDir, 'endless.mp4');
    const log = { info: vi.fn(), warn: vi.fn() };

    expect(
      await downloadToFile('https://cdn.fal.media/endless.mp4', dest, {
        timeoutMs: 10_000,
        maxBytes: 256 * 1024,
        log,
      }),
    ).toBe(false);
    // The partial write is gone — a truncated mp4 must never reach ffprobe.
    expect(await exists(dest)).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ caller: 'media_download', max_bytes: 256 * 1024 }),
      'media_download_too_large',
    );
  });

  it('accepts a body that sits exactly at the cap', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(streamResponse('0123456789', { 'content-length': '10' }));
    vi.stubGlobal('fetch', fetchMock);
    const dest = path.join(tmpDir, 'exact.mp4');
    expect(
      await downloadToFile('https://cdn.fal.media/x.mp4', dest, { timeoutMs: 1000, maxBytes: 10 }),
    ).toBe(true);
    expect(await readFile(dest, 'utf-8')).toBe('0123456789');
  });

  it('deletes the partial file when the stream errors mid-body', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('half-a-clip'));
        controller.error(new Error('connection reset'));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, body } as unknown as Response),
    );
    const dest = path.join(tmpDir, 'partial.mp4');
    expect(await downloadToFile('https://cdn.fal.media/x.mp4', dest, { timeoutMs: 1000 })).toBe(
      false,
    );
    expect(await exists(dest)).toBe(false);
  });
});
