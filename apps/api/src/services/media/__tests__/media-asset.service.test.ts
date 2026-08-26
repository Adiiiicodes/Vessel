// Unit tests for the scroll-video orchestrator: fal generate → download →
// poster → frames → manifest, and the prompt-block renderer.
//
// A single fetch mock routes by URL across the fal queue endpoints and the CDN
// video download, and `node:child_process` is mocked (promisify.custom) so the
// ffmpeg/ffprobe steps write real files into a temp dir without spawning
// anything. That exercises the whole pipeline end-to-end with no module-level
// stubbing of our own code.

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
  resolveScrollVideo,
  renderScrollVideoPrompt,
  type ResolveScrollVideoConfig,
} from '../index.js';

const STATUS_URL = 'https://queue.fal.run/fal-ai/model/requests/req-1/status';
const RESPONSE_URL = 'https://queue.fal.run/fal-ai/model/requests/req-1';
const VIDEO_URL = 'https://cdn.fal.media/files/out.mp4';

function okJson(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function videoResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('fake-mp4-bytes'));
      controller.close();
    },
  });
  return { ok: true, status: 200, body } as unknown as Response;
}

let tmpDir: string;
let fetchMock: ReturnType<typeof vi.fn>;

// timeoutMs is a real budget, not a formality: the happy path writes ~119
// fixture files through the mocked ffmpeg, and a loaded CI box can take well
// past half a second to do that. 500ms here made the suite flaky-by-design —
// the run would abort on its own deadline and the assertion would blame the
// code. 5s is far more than the work needs and still bounds a hung test.
const baseCfg: ResolveScrollVideoConfig & { ffmpegPath: string } = {
  enabled: true,
  apiKey: 'fal-key',
  model: 'fal-ai/model/image-to-video',
  timeoutMs: 5_000,
  pollIntervalMs: 2,
  durationSeconds: 5,
  frameCount: 120,
  frameWidth: 1280,
  ffmpegPath: '/usr/bin/ffmpeg',
  ffprobePath: '/usr/bin/ffprobe',
};

/** Happy-path fal queue + CDN routing. */
function installFetchRouter(overrides: { videoOk?: boolean } = {}): void {
  fetchMock.mockImplementation(async (input: unknown) => {
    const url = String(input);
    if (url === VIDEO_URL) {
      return overrides.videoOk === false
        ? ({ ok: false, status: 502, body: null } as unknown as Response)
        : videoResponse();
    }
    if (url.endsWith('/status')) return okJson({ status: 'COMPLETED', response_url: RESPONSE_URL });
    if (url === RESPONSE_URL) return okJson({ video: { url: VIDEO_URL } });
    if (url.startsWith('https://queue.fal.run/')) {
      return okJson({ request_id: 'req-1', status_url: STATUS_URL, response_url: RESPONSE_URL });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

/** Behave like ffprobe/ffmpeg: report a duration, write a poster and frames. */
function installFfmpeg(framesWritten = 119): void {
  execFileImpl.mockImplementation(async (_bin: string, args: string[]) => {
    if (args.includes('-show_entries')) return { stdout: '5.0\n', stderr: '' };
    const target = args[args.length - 1]!;
    if (target.includes('%04d')) {
      const outDir = path.dirname(target);
      await mkdir(outDir, { recursive: true });
      for (let i = 1; i <= framesWritten; i += 1) {
        await writeFile(path.join(outDir, `frame-${String(i).padStart(4, '0')}.webp`), 'x');
      }
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, 'poster');
    }
    return { stdout: '', stderr: '' };
  });
}

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'md-media-asset-'));
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  execFileImpl.mockReset();

  // A REAL file standing in for the ffmpeg binary.
  //
  // `child_process` is mocked, so nothing is ever spawned and the old fixture
  // used the fictional '/usr/bin/ffmpeg'. That stopped being harmless once
  // resolveScrollVideo gained its preflight: the production rule is "do not buy
  // a clip we cannot decode", and a path that does not exist is exactly what
  // that rule refuses. Pointing at a real file keeps every other test exercising
  // the happy path while leaving the preflight genuinely strict.
  baseCfg.ffmpegPath = path.join(tmpDir, 'ffmpeg');
  await writeFile(baseCfg.ffmpegPath, 'fake-binary');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await rm(tmpDir, { recursive: true, force: true });
});

describe('resolveScrollVideo()', () => {
  const input = {
    imageUrl: 'https://images.unsplash.com/photo-x?w=1080',
    motionPrompt: 'slow dolly-in, one continuous shot, no cuts',
    workDir: '',
  };

  function withWorkDir(): typeof input {
    return { ...input, workDir: path.join(tmpDir, 'hero') };
  }

  it('returns null and calls nothing when the feature is disabled', async () => {
    const out = await resolveScrollVideo(withWorkDir(), { ...baseCfg, enabled: false });
    expect(out).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('returns null and calls nothing when the fal key is missing', async () => {
    const out = await resolveScrollVideo(withWorkDir(), { ...baseCfg, apiKey: '' });
    expect(out).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('returns null for an empty image url or work dir', async () => {
    expect(await resolveScrollVideo({ ...withWorkDir(), imageUrl: '  ' }, baseCfg)).toBeNull();
    expect(await resolveScrollVideo({ ...input, workDir: '' }, baseCfg)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // THE LAYOUT CONTRACT. The generated component fetches manifest.json,
  // poster.webp and frame-NNNN.webp from ONE flat url prefix, so the producer
  // must write them as siblings. A `frames/` subdirectory here would 404 every
  // frame request in the built site.
  it('writes frames, manifest and poster FLAT in workDir (no frames/ subdirectory)', async () => {
    installFetchRouter();
    installFfmpeg(119);
    const opts = withWorkDir();

    const asset = await resolveScrollVideo(opts, baseCfg);
    expect(asset).not.toBeNull();
    expect(asset).toEqual({
      framesDir: opts.workDir, // flat: framesDir IS the work directory
      frameCount: 119,
      posterPath: path.join(opts.workDir, 'poster.webp'),
      videoPath: path.join(opts.workDir, 'video.mp4'),
      width: 1280,
      ext: 'webp',
      // `baseCfg` configures no mobileFrameWidth, so no second pass ran. The
      // ladder is strictly opt-in: without it the asset is what it always was.
      mobile: null,
    });

    // Nothing nested itself into a frames/ subdirectory.
    expect(await exists(path.join(opts.workDir, 'frames'))).toBe(false);

    // Everything the component asks for is a direct child of the same dir.
    const entries = await readdir(opts.workDir);
    expect(entries).toContain('manifest.json');
    expect(entries).toContain('poster.webp');
    expect(entries).toContain('frame-0001.webp');
    expect(entries).toContain('frame-0119.webp');
  });

  it('produces a coherent asset and writes the manifest with the ACTUAL count', async () => {
    installFetchRouter();
    installFfmpeg(119);
    const opts = withWorkDir();

    const asset = await resolveScrollVideo(opts, baseCfg);
    expect(asset).not.toBeNull();

    // The clip landed on disk and the poster/frames exist.
    expect(await readFile(asset!.videoPath, 'utf-8')).toBe('fake-mp4-bytes');
    expect(await readFile(asset!.posterPath, 'utf-8')).toBe('poster');
    const frameFiles = (await readdir(asset!.framesDir)).filter((f) => f.startsWith('frame-'));
    expect(frameFiles).toHaveLength(119);

    const manifest = JSON.parse(
      await readFile(path.join(asset!.framesDir, 'manifest.json'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(manifest).toEqual({ frameCount: 119, width: 1280, ext: 'webp' });
  });

  /**
   * THE MOBILE LADDER.
   *
   * The whole sequence downloads before the scrub can start, so the frame set IS
   * the page's weight: 240 frames at 1920px is ~25 MB, which a phone on cellular
   * never finishes — and the cover-fit was throwing ~95% of those pixels away on
   * that device anyway. `m/` is the same film at a phone-sized width.
   *
   * It is STRICTLY OPTIONAL in both directions, which is what these assertions
   * are really pinning: configured, it must appear in the manifest and on disk;
   * unconfigured or failed, the asset must be byte-for-byte what shipped before
   * the rung existed. A film is a purchase that has already been made by the
   * time this code runs — an optional second ffmpeg pass must never be able to
   * turn it into no film at all.
   */
  describe('the mobile ladder rung', () => {
    /** ffmpeg fixture that writes a DIFFERENT frame count per output directory. */
    function installLadderFfmpeg(full: number, mobile: number): void {
      execFileImpl.mockImplementation(async (_bin: string, args: string[]) => {
        if (args.includes('-show_entries')) return { stdout: '8.0\n', stderr: '' };
        const target = args[args.length - 1]!;
        if (!target.includes('%04d')) {
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, 'poster');
          return { stdout: '', stderr: '' };
        }
        const outDir = path.dirname(target);
        // Separate passes over the same clip land ±1-2 frames apart; the two
        // counts differ here so anything reading the wrong one is caught.
        const count = path.basename(outDir) === 'm' ? mobile : full;
        await mkdir(outDir, { recursive: true });
        for (let i = 1; i <= count; i += 1) {
          await writeFile(path.join(outDir, `frame-${String(i).padStart(4, '0')}.webp`), 'x');
        }
        return { stdout: '', stderr: '' };
      });
    }

    it('writes the rung to m/ and publishes it in the manifest', async () => {
      installFetchRouter();
      installLadderFfmpeg(20, 18);
      const opts = withWorkDir();

      const asset = await resolveScrollVideo(opts, {
        ...baseCfg,
        frameCount: 20,
        frameWidth: 1920,
        mobileFrameWidth: 960,
      });
      expect(asset).not.toBeNull();
      expect(asset!.mobile).toEqual({ path: 'm', frameCount: 18, width: 960 });

      const rung = await readdir(path.join(opts.workDir, 'm'));
      expect(rung.filter((f) => f.startsWith('frame-'))).toHaveLength(18);

      const manifest = JSON.parse(
        await readFile(path.join(asset!.framesDir, 'manifest.json'), 'utf-8'),
      ) as Record<string, unknown>;
      expect(manifest).toEqual({
        frameCount: 20,
        width: 1920,
        ext: 'webp',
        mobile: { path: 'm', frameCount: 18, width: 960 },
      });
    });

    it('asks ffmpeg for the SMALLER width on the second pass', async () => {
      installFetchRouter();
      installLadderFfmpeg(6, 6);
      await resolveScrollVideo(withWorkDir(), {
        ...baseCfg,
        frameCount: 6,
        frameWidth: 1920,
        mobileFrameWidth: 960,
      });
      const calls = execFileImpl.mock.calls as unknown as Array<[string, string[]]>;
      const frameCalls = calls.filter(([, args]) => args[args.length - 1]!.includes('%04d'));
      expect(frameCalls).toHaveLength(2);
      expect(frameCalls[0]![1].join(' ')).toContain("scale='min(iw,1920)'");
      expect(frameCalls[1]![1].join(' ')).toContain("scale='min(iw,960)'");
    });

    it('omits the rung entirely when it is not configured', async () => {
      installFetchRouter();
      installLadderFfmpeg(10, 10);
      const asset = await resolveScrollVideo(withWorkDir(), { ...baseCfg, frameCount: 10 });
      expect(asset!.mobile).toBeNull();
      const manifest = JSON.parse(
        await readFile(path.join(asset!.framesDir, 'manifest.json'), 'utf-8'),
      ) as Record<string, unknown>;
      expect(manifest).not.toHaveProperty('mobile');
    });

    it('skips a rung that is not actually smaller — same bytes, twice', async () => {
      installFetchRouter();
      installLadderFfmpeg(10, 10);
      const asset = await resolveScrollVideo(withWorkDir(), {
        ...baseCfg,
        frameCount: 10,
        frameWidth: 1280,
        mobileFrameWidth: 1280,
      });
      expect(asset!.mobile).toBeNull();
      expect(await exists(path.join(asset!.framesDir, 'm'))).toBe(false);
    });

    it('STILL RETURNS THE ASSET when the rung fails — a film is already paid for', async () => {
      installFetchRouter();
      // Full-size pass succeeds, the m/ pass writes nothing (ffmpeg "ran" but
      // produced no files — the shape a timeout or an out-of-disk takes).
      installLadderFfmpeg(12, 0);
      const asset = await resolveScrollVideo(withWorkDir(), {
        ...baseCfg,
        frameCount: 12,
        frameWidth: 1920,
        mobileFrameWidth: 960,
      });
      expect(asset).not.toBeNull();
      expect(asset!.frameCount).toBe(12);
      expect(asset!.mobile).toBeNull();
      const manifest = JSON.parse(
        await readFile(path.join(asset!.framesDir, 'manifest.json'), 'utf-8'),
      ) as Record<string, unknown>;
      expect(manifest).not.toHaveProperty('mobile');
    });
  });

  it('leaves workDir intact on success — the pipeline stages from it', async () => {
    installFetchRouter();
    installFfmpeg(10);
    const opts = withWorkDir();

    const asset = await resolveScrollVideo(opts, { ...baseCfg, frameCount: 10 });
    expect(asset).not.toBeNull();
    // video.mp4 is NOT cleaned up on success: the caller owns the temp dir.
    expect(await exists(asset!.videoPath)).toBe(true);
    expect(await exists(asset!.posterPath)).toBe(true);
  });

  it('returns null when fal generation fails', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as unknown as Response);
    expect(await resolveScrollVideo(withWorkDir(), baseCfg)).toBeNull();
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('returns null when the video download fails', async () => {
    installFetchRouter({ videoOk: false });
    installFfmpeg();
    expect(await resolveScrollVideo(withWorkDir(), baseCfg)).toBeNull();
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('returns null when poster extraction fails', async () => {
    installFetchRouter();
    execFileImpl.mockRejectedValue(new Error('ffmpeg exited 1'));
    expect(await resolveScrollVideo(withWorkDir(), baseCfg)).toBeNull();
  });

  it('returns null when frame extraction produces nothing (poster-only is not a partial success)', async () => {
    installFetchRouter();
    execFileImpl.mockImplementation(async (_bin: string, args: string[]) => {
      if (args.includes('-show_entries')) return { stdout: '5.0\n', stderr: '' };
      const target = args[args.length - 1]!;
      if (target.includes('%04d')) throw new Error('ffmpeg exited 1');
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, 'poster');
      return { stdout: '', stderr: '' };
    });

    const opts = withWorkDir();
    expect(await resolveScrollVideo(opts, baseCfg)).toBeNull();
    // The poster did get written — the contract is still "all or nothing".
    expect(await readFile(path.join(opts.workDir, 'poster.webp'), 'utf-8')).toBe('poster');
  });

  it('returns null for a non-positive frame count / width without any call', async () => {
    expect(await resolveScrollVideo(withWorkDir(), { ...baseCfg, frameCount: 0 })).toBeNull();
    expect(await resolveScrollVideo(withWorkDir(), { ...baseCfg, frameWidth: 0 })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns null for a NaN frame count / width without any call', async () => {
    expect(await resolveScrollVideo(withWorkDir(), { ...baseCfg, frameCount: NaN })).toBeNull();
    expect(await resolveScrollVideo(withWorkDir(), { ...baseCfg, frameWidth: NaN })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a relative workDir — callers must own an absolute temp directory', async () => {
    const out = await resolveScrollVideo({ ...input, workDir: 'relative/hero' }, baseCfg);
    expect(out).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // NEVER-THROWS: a non-TypeScript caller handing us garbage must degrade, not
  // blow up the generation. The trims used to sit outside any guard.
  it('never throws on malformed input or config', async () => {
    const bad = undefined as unknown as typeof input;
    await expect(resolveScrollVideo(bad, baseCfg)).resolves.toBeNull();
    await expect(
      resolveScrollVideo({ ...withWorkDir(), imageUrl: 42 as unknown as string }, baseCfg),
    ).resolves.toBeNull();
    await expect(
      resolveScrollVideo(withWorkDir(), undefined as unknown as ResolveScrollVideoConfig),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A failed run must not leave tens of MB of clip + frames behind: the pipeline
  // only deletes the temp dir on the paths it knows about, and one leak per
  // failed generation adds up fast on a shared host.
  it('deletes video.mp4 and any partial frames when frame extraction fails', async () => {
    installFetchRouter();
    execFileImpl.mockImplementation(async (_bin: string, args: string[]) => {
      if (args.includes('-show_entries')) return { stdout: '5.0\n', stderr: '' };
      const target = args[args.length - 1]!;
      if (target.includes('%04d')) {
        // Write a few frames, THEN fail — the realistic partial-output case.
        const outDir = path.dirname(target);
        await mkdir(outDir, { recursive: true });
        for (let i = 1; i <= 3; i += 1) {
          await writeFile(path.join(outDir, `frame-${String(i).padStart(4, '0')}.webp`), 'x');
        }
        throw new Error('ffmpeg exited 1');
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, 'poster');
      return { stdout: '', stderr: '' };
    });

    const opts = withWorkDir();
    expect(await resolveScrollVideo(opts, baseCfg)).toBeNull();

    expect(await exists(path.join(opts.workDir, 'video.mp4'))).toBe(false);
    const left = await readdir(opts.workDir);
    expect(left.filter((f) => f.startsWith('frame-'))).toHaveLength(0);
    expect(left).not.toContain('manifest.json');
  });

  it('deletes the downloaded clip when the poster step fails', async () => {
    installFetchRouter();
    execFileImpl.mockRejectedValue(new Error('ffmpeg exited 1'));

    const opts = withWorkDir();
    expect(await resolveScrollVideo(opts, baseCfg)).toBeNull();
    expect(await exists(path.join(opts.workDir, 'video.mp4'))).toBe(false);
  });

  // ONE outer deadline, checked between steps — the per-step ceilings otherwise
  // sum to ~14 minutes, and cleanup still has to run when it trips.
  it('abandons and cleans up when the overall deadline elapses mid-run', async () => {
    installFetchRouter();
    let slept = false;
    execFileImpl.mockImplementation(async (_bin: string, args: string[]) => {
      if (args.includes('-show_entries')) return { stdout: '5.0\n', stderr: '' };
      const target = args[args.length - 1]!;
      await mkdir(path.dirname(target), { recursive: true });
      if (!target.includes('%04d')) {
        await writeFile(target, 'poster');
        // Burn the whole overall budget inside the poster step.
        if (!slept) {
          slept = true;
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      return { stdout: '', stderr: '' };
    });

    const log = { info: vi.fn(), warn: vi.fn() };
    const opts = withWorkDir();
    const out = await resolveScrollVideo(opts, { ...baseCfg, overallTimeoutMs: 200, log });
    expect(out).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ caller: 'scroll_video' }),
      'scroll_video_overall_timeout',
    );
    // Cleanup ran even though we bailed on the deadline.
    expect(await exists(path.join(opts.workDir, 'video.mp4'))).toBe(false);
  });
});

describe('renderScrollVideoPrompt()', () => {
  it('returns an empty string when the feature produced nothing', () => {
    expect(renderScrollVideoPrompt('/media/hero', { frameCount: 0, hasVideo: false })).toBe('');
    expect(renderScrollVideoPrompt('', { frameCount: 120, hasVideo: true })).toBe('');
  });

  it('names the exact local path and instructs composing the pre-built component', () => {
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 119, hasVideo: true });
    expect(block).toContain('/media/hero');
    expect(block).toContain('<ScrollVideoBackground src="/media/hero">');
    expect(block).toContain('components/media');
    expect(block).toContain('poster.webp');
    expect(block).toContain('manifest.json');
    expect(block).toContain('frame-0001.webp');
    expect(block).toContain('119');
  });

  /**
   * THE HEADLINE INSTRUCTION, after live feedback: the film is the page's
   * BACKGROUND, wrapping everything — not a pinned section partway down. A
   * regression here is invisible to every other test in the suite and produces a
   * perfectly buildable page with the feature in the wrong place.
   */
  it('orders the full-page background treatment, wrapping the whole page', () => {
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 119, hasVideo: true });
    expect(block).toContain('FULL-PAGE BACKGROUND');
    expect(block).toContain('ENTIRE page content');
    expect(block).toContain('</ScrollVideoBackground>');
    expect(block).toContain("import { ScrollVideoBackground } from '@/components/media';");
    // …and does NOT send the model to the pinned-section composable instead.
    expect(block).not.toContain('<ScrollVideoSection src=');
  });

  /**
   * The block teaches the MECHANISM (a section's own background decides whether
   * the film shows through) and the two failure modes at either end of it — but
   * deliberately NOT a running order. Prescribing an alternating rhythm was
   * removed on purpose: the sections come from the brief and the user's answers,
   * so a fixed formula produced the same page for every business. The absence of
   * that prescription is asserted here so it cannot creep back.
   */
  it('teaches the how-much-not-whether mechanism, not a running order', () => {
    // REWRITTEN 2026-08-15: this used to assert the film was HIDDEN by solid
    // sections, which is the contract that produced a page of black slabs. The
    // mechanism is still per-section and still not a running order — only the
    // range changed, from transparent..opaque to transparent..veiled.
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 240, hasVideo: true });
    expect(block).toContain('the film at full strength');
    expect(block).toMatch(/chooses only HOW MUCH the film shows, never whether/);
    expect(block).toContain('backdrop-blur-md');
    expect(block).toContain('min-h-screen');
    expect(block).toContain('never a running order');
    expect(block).not.toContain('ALTERNATE');
  });

  it('warns against a second painter on the same directory', () => {
    // Two painters preload the same sequence twice — hundreds of MB of decoded
    // bitmaps, for one picture.
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 119, hasVideo: true });
    expect(block).toContain('ScrollVideoSection');
    expect(block).toMatch(/Do NOT also render/);
  });

  it('forbids hand-rolled scrubbing and remote video URLs', () => {
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 119, hasVideo: true });
    expect(block).toContain('Do NOT hand-roll canvas scrubbing');
    expect(block).toContain('<video>');
    expect(block).toContain('Do NOT reference a remote video URL');
    expect(block).toContain('NO network access');
  });

  it('normalises a trailing slash in the public path', () => {
    const block = renderScrollVideoPrompt('/media/hero/', { frameCount: 10, hasVideo: true });
    expect(block).toContain('<ScrollVideoBackground src="/media/hero">');
    expect(block).not.toContain('/media/hero/');
  });

  it('explains the poster-only / frames-still-arriving case when hasVideo is false', () => {
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 5, hasVideo: false });
    expect(block).toContain('still be arriving');
    expect(block).toContain('poster-only');
    expect(block).toContain('<ScrollVideoBackground src="/media/hero">');
  });

  /**
   * THE RUNWAY. 120 frames are scrubbed across the WHOLE document, so a
   * two-screen page plays the entire film in two flicks of the wheel and reads as
   * a jump cut. Nothing else in the prompt tells the model how tall to build and
   * it cannot infer it — the frame count is invisible from inside the component —
   * so this is a composition defect no amount of fal quality can compensate for.
   * The "from the content, never from padding" half is what stops the fix
   * becoming a wall of empty divs.
   */
  it('states the scroll runway the film needs, and where it must come from', () => {
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 119, hasVideo: true });
    expect(block).toContain('GIVE THE FILM ROOM TO PLAY');
    expect(block).toContain('SIX viewport heights');
    expect(block).toContain('never from padding');
    // The escape hatch, so a genuinely short brief is not padded to fit.
    expect(block).toContain('<ScrollVideoSection>');
  });

  /** Frame 0 and the last frame are the two a reader is guaranteed to sit on. */
  it('pins the first and last section, which are the two frames the reader rests on', () => {
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 119, hasVideo: true });
    expect(block).toContain('The FIRST section must be transparent');
    // The footer is still the densest panel — small print needs the contrast —
    // but it is TRANSLUCENT now, not solid: the last frame is the one the reader
    // rests on, so it should still be there behind the address.
    expect(block).toContain('The FOOTER is the one place a denser panel is');
    expect(block).toContain('bg-background/80 backdrop-blur-md');
  });

  /**
   * PRECEDENCE against THREE_D_RULE, which on a '3d' build legitimately orders a
   * standing scene.
   *
   * This USED to be a flat refusal — "the film owns the hero, no Scene3DBackdrop"
   * — because side by side they really are two full-viewport systems fighting for
   * one headline and one GPU. NESTED they are not: the film is the environment and
   * the scene is geometry travelling through it, and the scene layer suppresses its
   * own poster and scrim automatically (components/media/substrate-context.ts). So
   * the block now teaches the composition instead of banning the pair, and these
   * assertions pin both halves — the shape that is ordered, and the two that are
   * still refused. THREE_D_RULE carries the mirror so they cannot disagree.
   */
  it('orders the film+3D COMPOSITE, nested, rather than refusing the pair', () => {
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 119, hasVideo: true });
    expect(block).toContain('IF THIS BUILD ALSO CALLS FOR A FULL-PAGE 3D SCENE, NEST IT');
    expect(block).toContain('film outside, scene inside');
    // The exact nesting, spelled out — the model cannot infer the order.
    expect(block).toContain('<ScrollVideoBackground src="/media/hero">');
    expect(block).toContain('<Scene3DBackdrop scene="..."');
    // The two rules that make the composite work rather than muddy.
    expect(block).toMatch(/Set `overlay` on\s+the FILM only/);
    expect(block).toMatch(/keep the SCENE SPARSE/);

    /**
     * THE ANTI-EXPLORATION CLAUSE, and the run that bought it.
     *
     * Generation 996d1090 read Scene3DBackdrop.tsx x4, ScrollVideoBackground.tsx
     * x3 and ScrollVideoFrames.tsx x3, wrote nothing, and was watchdog-killed at
     * 600s. It went looking for a props contract it had already been given. So
     * the snippet is now declared sufficient IN THOSE WORDS, and the three files
     * it actually opened are named as ones NOT to open.
     */
    expect(block).toContain('THAT SNIPPET IS THE WHOLE CONTRACT');
    expect(block).toContain('no prop you have not been shown');
    for (const f of [
      'ScrollVideoBackground.tsx',
      'Scene3DBackdrop.tsx',
      'ScrollVideoFrames.tsx',
    ]) {
      expect(block).toContain(f);
    }
    expect(block).toMatch(/Do NOT open/);
    // The old refusal must not come back for the nested case…
    expect(block).not.toContain('The film OWNS the hero');
    // …and must still stand for the two that genuinely conflict.
    expect(block).toContain('Do NOT put them SIDE BY SIDE');
    expect(block).toContain('`<Hero3D>`');
    expect(block).toContain('`<Product3D>`');
    // A story further down, inside a solid section, is still fine.
    expect(block).toMatch(
      /`<Scene3DStory>` further down the page, inside a\s+SOLID section, is still fine/,
    );
  });

  it('keeps type over the film short, and routes the model to the skill', () => {
    const block = renderScrollVideoPrompt('/media/hero', { frameCount: 119, hasVideo: true });
    expect(block).toContain('Type over the film must be SHORT');
    expect(block).toContain('never a paragraph, never a table, never a form');
    // The contrast mechanism is the prop, not a hand-picked colour or a shadow.
    expect(block).toContain('the `overlay` prop is the contrast mechanism');
    // opencode loads skills on demand from name + description — an unnamed skill
    // is an unread one, and this is where the component's props table lives.
    expect(block).toContain('`motion-and-3d` skill');
  });
});

/**
 * THE FFMPEG PREFLIGHT — the fix for the most expensive failure this feature has.
 *
 * ffmpeg is needed at step 3 of 4, so on a host without it the order of events
 * was: pay fal, download tens of MB, then fail. Measured on the VPS 2026-08-15,
 * the user saw "the background is just an image and does not react to scroll" —
 * indistinguishable from a broken component — and had been charged for a clip
 * that was thrown away.
 *
 * The binary really is likely to be absent: `.npmrc` sets `ignore-scripts=true`,
 * so ffmpeg-static's postinstall never downloads its payload and
 * `require('ffmpeg-static')` resolves to a path that does not exist. A resolved
 * path proves nothing — hence the existence check, which is what these pin.
 */
describe('resolveScrollVideo — ffmpeg preflight', () => {
  /** Local copy — the shared one is scoped to the describe block above. */
  function withWorkDir(): { imageUrl: string; motionPrompt: string; workDir: string } {
    return {
      imageUrl: 'https://images.unsplash.com/photo-x?w=1080',
      motionPrompt: 'slow dolly-in, one continuous shot, no cuts',
      workDir: path.join(tmpDir, 'hero'),
    };
  }

  it('refuses BEFORE calling fal when the binary does not exist', async () => {
    installFetchRouter();
    installFfmpeg(10);
    const asset = await resolveScrollVideo(withWorkDir(), {
      ...baseCfg,
      // Resolves to a string, but nothing is there — exactly what ffmpeg-static
      // hands back under ignore-scripts.
      ffmpegPath: path.join(tmpDir, 'definitely-not-here', 'ffmpeg'),
    });
    expect(asset).toBeNull();
    // THE POINT: no money was spent. A single fal request here would mean the
    // preflight ran too late to be worth having.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(execFileImpl).not.toHaveBeenCalled();
  });

  it('still runs normally when the binary is present', async () => {
    // The regression surface: a too-strict check would disable the whole
    // feature on every host, which is worse than the bug.
    installFetchRouter();
    installFfmpeg(10);
    const realBinary = path.join(tmpDir, 'ffmpeg-real');
    await writeFile(realBinary, 'x');
    const asset = await resolveScrollVideo(withWorkDir(), {
      ...baseCfg,
      frameCount: 10,
      ffmpegPath: realBinary,
    });
    expect(asset).not.toBeNull();
    expect(asset!.frameCount).toBe(10);
  });
});

/**
 * THE FILM MUST NEVER BE HIDDEN.
 *
 * The first run in which the film actually played produced: solid, solid,
 * transparent, solid, transparent, solid footer. The model followed the old
 * contract exactly — it offered opaque `bg-background` as the normal treatment
 * for "anything with real reading" — and the result read as black panels with a
 * video occasionally showing up between them.
 *
 * That is a bad rule, not a disobedient model, so the rule changed: opacity is
 * banned and legibility is bought with translucency and blur.
 */
describe('renderScrollVideoPrompt — the film shows through every section', () => {
  const block = (): string =>
    renderScrollVideoPrompt('/media/hero', { frameCount: 240, hasVideo: true });

  it('bans opaque section backgrounds by name', () => {
    expect(block()).toContain('THE FILM MUST BE VISIBLE THROUGH EVERY SECTION');
    expect(block()).toMatch(/NEVER put an opaque background on a section/);
    // Named individually — "opaque" alone leaves `bg-black` looking allowed.
    for (const banned of ['`bg-background`', '`bg-black`', 'opaque gradient']) {
      expect(block()).toContain(banned);
    }
  });

  it('gives translucent treatments to reach for instead', () => {
    // A ban with no replacement is how the model ends up inventing one.
    for (const allowed of ['bg-background/40 backdrop-blur-sm', 'bg-background/65 backdrop-blur-md']) {
      expect(block()).toContain(allowed);
    }
    expect(block()).toMatch(/densest thing\s+on the page/);
  });

  it('routes a legibility problem somewhere other than opacity', () => {
    expect(block()).toMatch(/raise `overlay`/);
    expect(block()).toMatch(/never by making a section\s+opaque/);
    expect(block()).toContain('max-w-2xl');
  });

  it('keeps even the footer translucent — the last frame is the resting frame', () => {
    expect(block()).toContain('bg-background/80 backdrop-blur-md');
    expect(block()).toMatch(/even it is TRANSLUCENT, never opaque/);
  });

  it('no longer teaches the alternation that produced the black slabs', () => {
    expect(block()).not.toMatch(/a SOLID `bg-background` section HIDES the film/);
    expect(block()).not.toMatch(/EVERY section is solid hides the film completely/);
  });
});
