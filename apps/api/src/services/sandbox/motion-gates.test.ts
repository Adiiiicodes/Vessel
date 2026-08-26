// Verification gates for the web-experience build: compose enforcement (no
// hand-rolled motion/WebGL outside the curated library) and the offline-asset
// gate (nothing that would reach for the network inside the sealed container).
//
// A false FAILURE here costs a wasted repair turn and real money, so the
// "must not flag" cases are taken verbatim from the real template files
// (Poster.tsx's data-URI SVG, lib/seo.ts's JSON-LD, FloatingGrid's preset-less
// <Environment>) — they are regressions, not hypotheticals.

import { describe, it, expect } from 'vitest';
import {
  checkComposeEnforcement,
  checkOfflineAssets,
  formatGateFindings,
  isCuratedLibraryPath,
  type MotionGateSourceFile,
} from './motion-gates.js';

/** A page that does exactly what the contract asks: compose the library. */
const CLEAN_PAGE = `import type { Metadata } from 'next';

import { Reveal, RevealGroup } from '@/components/motion/Reveal';
import { GlassBlob } from '@/components/three/scenes/GlassBlob';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'Home' };

export default function Page() {
  return (
    <main className={cn('relative')}>
      <section className="relative h-[80vh]">
        <GlassBlob ariaLabel="A slowly turning glass form" color="#8ab4ff" />
      </section>
      <RevealGroup className="grid gap-6 md:grid-cols-3" itemClassName="h-full">
        <h2>Built for speed</h2>
        <p>Ship in an afternoon.</p>
        <Button>Start free</Button>
      </RevealGroup>
      <Reveal as="section" direction="left">
        <img src="/images/hero.webp" alt="" />
      </Reveal>
    </main>
  );
}
`;

/**
 * The 3D intent `no-raw-canvas` now requires: without it the file is assumed to be
 * drawing 2D (a chart, a sparkline), which is allowed. Appended to the canvas
 * fixtures below so they keep testing the rule and not the exemption.
 */
const WEBGL_INTENT = "const gl = el.getContext('webgl');";

/** The smallest file that is unambiguously a hand-rolled WebGL canvas. */
const WEBGL_CANVAS = ['<canvas />', WEBGL_INTENT].join('\n');

function files(...entries: MotionGateSourceFile[]): MotionGateSourceFile[] {
  return entries;
}

function rulesOf(result: { findings: { rule: string }[] }): string[] {
  return result.findings.map((finding) => finding.rule);
}

describe('checkComposeEnforcement — the clean path', () => {
  it('passes a page that composes the pre-built components', () => {
    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content: CLEAN_PAGE }));

    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.summary).toContain('clean');
    expect(result.summary).toContain('1 file(s) scanned');
  });

  it('does not confuse library-path imports with the packages they wrap', () => {
    const content = [
      "import { R3FCanvas } from '@/components/three/R3FCanvas';",
      "import { presets } from '@/lib/motion/presets';",
      "import { Marquee } from '@/components/motion/Marquee';",
      "import { ScrollVideoSection } from '@/components/media';",
      "import { ScrollVideoFrames } from '@/components/media/ScrollVideoFrames';",
    ].join('\n');

    expect(checkComposeEnforcement(files({ path: 'app/about/page.tsx', content })).ok).toBe(true);
  });

  it('reports zero scanned files (and passes) when given nothing scannable', () => {
    const result = checkComposeEnforcement([]);
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('0 file(s) scanned');
  });
});

describe('checkComposeEnforcement — hand-rolled WebGL', () => {
  it('fails a raw <canvas> tag', () => {
    const content = [
      "'use client';",
      'export function Hero() {',
      '  return <canvas ref={ref} className="h-full w-full" />;',
      '}',
      "const gl = ref.current.getContext('webgl');",
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));

    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      file: 'app/page.tsx',
      line: 3,
      rule: 'no-raw-canvas',
    });
    expect(result.findings[0]?.snippet).toContain('<canvas');
  });

  it('flags a bare <canvas> that wraps onto the next line, and its lowercase-only form', () => {
    const wrapped = ['<canvas', '  ref={ref}', '/>', WEBGL_INTENT].join('\n');
    expect(rulesOf(checkComposeEnforcement(files({ path: 'app/p.tsx', content: wrapped })))).toEqual([
      'no-raw-canvas',
    ]);
  });

  it('does NOT flag a 2D chart canvas in a file with no 3D intent (Sparkline regression)', () => {
    // A marketing page may legitimately draw a sparkline on a 2D canvas, and
    // <R3FCanvas> cannot draw one — flagging it buys an impossible repair turn.
    const content = [
      "'use client';",
      '',
      'export function Sparkline({ points }: { points: number[] }) {',
      '  const ref = useRef<HTMLCanvasElement>(null);',
      '  useEffect(() => {',
      "    const ctx = ref.current?.getContext('2d');",
      '    if (!ctx) return;',
      '    ctx.stroke();',
      '  }, [points]);',
      '  return <canvas ref={ref} width={120} height={32} aria-hidden="true" />;',
      '}',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'components/Sparkline.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('still flags a <canvas> in a file that shows 3D intent, however it shows it', () => {
    const byImport = ["import * as THREE from 'three';", '<canvas ref={ref} />'].join('\n');
    const byFiber = ["import { useFrame } from '@react-three/fiber';", '<canvas ref={ref} />'].join('\n');
    const byRenderer = ['const renderer = new WebGLRenderer({ canvas: el });', '<canvas ref={ref} />'].join('\n');
    const byFrame = ['useFrame(() => spin());', '<canvas ref={ref} />'].join('\n');
    const byContext = ["const gl = el.getContext('webgl2');", '<canvas ref={ref} />'].join('\n');

    for (const content of [byImport, byFiber, byRenderer, byFrame, byContext]) {
      expect(rulesOf(checkComposeEnforcement(files({ path: 'app/page.tsx', content })))).toContain(
        'no-raw-canvas',
      );
    }
  });

  it('does NOT flag <Canvas> or <R3FCanvas> (the components, not the DOM element)', () => {
    const content = [
      '<R3FCanvas ariaLabel="scene">',
      '  <Canvas />',
      '  <CanvasOverlay />',
      '</R3FCanvas>',
    ].join('\n');

    expect(checkComposeEnforcement(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('fails `new THREE.WebGLRenderer` and `new WebGLRenderer`', () => {
    const content = [
      'const renderer = new THREE.WebGLRenderer({ antialias: true });',
      'const other = new WebGLRenderer();',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'lib/scene.ts', content }));

    expect(rulesOf(result)).toEqual(['no-webgl-renderer', 'no-webgl-renderer']);
    expect(result.findings.map((finding) => finding.line)).toEqual([1, 2]);
  });

  it('does NOT flag the WebGLRendererParameters type', () => {
    const content = 'const GL_PARAMS: WebGLRendererParameters = { antialias: true };';
    expect(checkComposeEnforcement(files({ path: 'app/gl.ts', content })).ok).toBe(true);
  });

  it('fails a hand-written requestAnimationFrame loop but allows cancelAnimationFrame', () => {
    const content = [
      'const id = requestAnimationFrame(tick);',
      'window.requestAnimationFrame(tick);',
      'cancelAnimationFrame(id);',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/hero.tsx', content }));

    expect(rulesOf(result)).toEqual(['no-raf-loop', 'no-raf-loop']);
    expect(result.findings.map((finding) => finding.line)).toEqual([1, 2]);
  });

  it('does NOT flag requestAnimationFrame quoted inside a string literal', () => {
    // Copy that quotes the rule back at us runs nothing — and our own repair
    // instructions end up in generated strings.
    const content = [
      'const help = "do not use requestAnimationFrame() in page code";',
      "const note = 'requestAnimationFrame(tick)';",
      'const tpl = `never call requestAnimationFrame(cb) here`;',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'lib/copy.ts', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

// The narrowest rule in the file: TWO signals, both required, both file-level. A
// marketing page is full of legitimate <video> tags, so anything looser here costs a
// repair turn that deletes working video.
describe('checkComposeEnforcement — hand-rolled scroll video', () => {
  it('fails a scroll listener that seeks a video by assigning currentTime', () => {
    const content = [
      "'use client';",
      '',
      'export function ScrollHero() {',
      '  useEffect(() => {',
      '    const onScroll = () => {',
      '      const progress = window.scrollY / window.innerHeight;',
      '      videoRef.current.currentTime = progress * videoRef.current.duration;',
      '    };',
      "    window.addEventListener('scroll', onScroll);",
      "    return () => window.removeEventListener('scroll', onScroll);",
      '  }, []);',
      '  return <video ref={videoRef} src="/media/hero.mp4" muted playsInline />;',
      '}',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));

    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      file: 'app/page.tsx',
      line: 7,
      rule: 'no-hand-rolled-video-scrub',
    });
  });

  it('flags the += and -= seek forms, and the motion useScroll spelling of the signal', () => {
    const content = [
      "import { useScroll } from '@/components/motion';",
      'video.currentTime += delta;',
      'video.currentTime -= delta;',
      'video.currentTime=raw;',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/hero.tsx', content }));

    expect(new Set(rulesOf(result))).toEqual(new Set(['no-hand-rolled-video-scrub']));
    expect(result.findings.map((finding) => finding.line)).toEqual([2, 3, 4]);
  });

  it('does NOT flag a plain autoplay <video> hero — the common, correct case', () => {
    const content = [
      'export function Hero() {',
      '  return (',
      '    <section className="relative h-screen scroll-mt-24 overflow-hidden">',
      '      <video',
      '        className="absolute inset-0 h-full w-full object-cover"',
      '        src="/media/loop.mp4"',
      '        poster="/media/poster.webp"',
      '        autoPlay',
      '        muted',
      '        loop',
      '        playsInline',
      '      />',
      '    </section>',
      '  );',
      '}',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT flag a currentTime write with no scroll anywhere in the file', () => {
    // A lightbox rewinding its clip on close. Nothing scroll-driven about it, and
    // <ScrollVideoSection> could not replace it.
    const content = [
      'function close() {',
      '  video.currentTime = 0;',
      '  video.pause();',
      '}',
    ].join('\n');

    expect(checkComposeEnforcement(files({ path: 'components/Lightbox.tsx', content })).ok).toBe(true);
  });

  it('does NOT flag scroll code that never writes currentTime', () => {
    const content = [
      'const progress = window.scrollY / document.body.scrollHeight;',
      "window.addEventListener('scroll', onScroll);",
      'if (video.currentTime === 0) start();',
      'if (video.currentTime !== last) sync();',
      'if (video.currentTime >= end) stop();',
    ].join('\n');

    expect(checkComposeEnforcement(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('flags the computed write and fastSeek(), which spell the same seek differently', () => {
    const content = [
      'const progress = window.scrollY / window.innerHeight;',
      "video['currentTime'] = progress * duration;",
      'video.fastSeek(progress * duration);',
      'other["currentTime"] += step;',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));

    expect(new Set(rulesOf(result))).toEqual(new Set(['no-hand-rolled-video-scrub']));
    expect(result.findings.map((finding) => finding.line)).toEqual([2, 3, 4]);
  });

  // Three false positives reproduced against the shipped rule, all from ONE cause: the scroll
  // probe was a substring match, so any occurrence of the letters "scroll" outside a `scroll-`
  // utility armed it. Each of these got a repair instruction telling the model to delete
  // something that worked.
  it('does NOT take the word “scroll” in COPY as evidence of a scroll driver', () => {
    const content = [
      'export function Player() {',
      '  return (',
      '    <>',
      '      <p className="text-sm">Scroll to explore the collection</p>',
      '      <video ref={ref} src="/media/reel.mp4" aria-label="scroll down for more" />',
      '      <button onClick={() => { ref.current.currentTime = 0; }}>Replay</button>',
      '    </>',
      '  );',
      '}',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT take overflow-y-scroll / scrollbar-hide utilities as evidence either', () => {
    // These are not `scroll-*` utilities, so the old `(?!-)` guard did not cover them.
    const content = [
      '<div className="max-h-96 overflow-y-scroll scrollbar-hide overscroll-contain">',
      '  <video ref={ref} src="/media/clip.mp4" muted />',
      '</div>',
      'ref.current.currentTime = 0;',
    ].join('\n');

    expect(checkComposeEnforcement(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('does NOT flag a seek BAR — a slider that writes currentTime is a video control', () => {
    const content = [
      "'use client';",
      'export function Player() {',
      '  const onSeek = (event: React.ChangeEvent<HTMLInputElement>) => {',
      '    videoRef.current.currentTime = Number(event.target.value);',
      '  };',
      '  return (',
      '    <figure className="overflow-y-scroll">',
      '      <video ref={videoRef} src="/media/talk.mp4" />',
      '      <input type="range" min={0} max={duration} onChange={onSeek} aria-label="Seek" />',
      '      <figcaption>Scroll for the transcript</figcaption>',
      '    </figure>',
      '  );',
      '}',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('still fires on every real spelling of the scroll signal', () => {
    const seek = 'video.currentTime = p;';
    for (const signal of [
      'const p = window.scrollY / 1000;',
      'const p = el.scrollTop / el.scrollHeight;',
      'const { scrollYProgress } = useScroll();',
      'const p = scrollYProgress.get();',
      "window.addEventListener('scroll', handleScroll);",
      'el.onscroll = () => {};',
      'gsap.to(el, { scrollTrigger: { trigger: el } });',
    ]) {
      const content = [signal, seek].join('\n');
      expect(rulesOf(checkComposeEnforcement(files({ path: 'app/page.tsx', content }))), signal).toContain(
        'no-hand-rolled-video-scrub',
      );
    }
  });

  it('does NOT let a Tailwind scroll-* class supply the scroll signal on its own', () => {
    // `scroll-smooth` / `scroll-mt-*` sit in the className of plenty of pages that
    // also happen to reset a video. Two innocent things must not add up to a finding.
    const content = [
      '<div className="scroll-smooth scroll-mt-24 scroll-p-6">',
      '  <video ref={ref} src="/media/clip.mp4" />',
      '</div>',
      'ref.current.currentTime = 0;',
    ].join('\n');

    expect(checkComposeEnforcement(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('EXEMPTS the curated media library, which is where the scrubbing lives', () => {
    const content = [
      "import { useScroll } from 'motion/react';",
      'video.currentTime = progress * duration;',
    ].join('\n');

    for (const path of [
      'components/media/ScrollVideoFrames.tsx',
      'components/media/ScrollVideoSection.tsx',
    ]) {
      expect(checkComposeEnforcement(files({ path, content })).ok).toBe(true);
    }
    // …and the identical file outside it is still a finding.
    expect(rulesOf(checkComposeEnforcement(files({ path: 'app/page.tsx', content })))).toEqual([
      'no-direct-motion-import',
      'no-hand-rolled-video-scrub',
    ]);
  });

  it('does NOT flag the rule quoted in prose or in a string literal', () => {
    const content = [
      '// Never set video.currentTime = scrollY here — compose <ScrollVideoSection>.',
      'const help = "do not write video.currentTime = progress from a scroll handler";',
      'const note = `scroll: el.currentTime = 0`;',
    ].join('\n');

    expect(checkComposeEnforcement(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('points the repair at components/media/ScrollVideoSection', () => {
    const content = ['const p = window.scrollY;', 'video.currentTime = p;'].join('\n');
    const instruction = formatGateFindings(checkComposeEnforcement(files({ path: 'app/page.tsx', content })));

    expect(instruction).toContain('no-hand-rolled-video-scrub');
    expect(instruction).toContain('components/media/ScrollVideoSection');
  });
});

// The failure this whole feature exists to prevent, and the one every OTHER rule waves through:
// a canvas frame scrubber. No <video>, no currentTime, no three.js — just Image() + drawImage()
// driven from scrollY. It typechecks, it builds, and it is <ScrollVideoSection> rebuilt by hand.
describe('checkComposeEnforcement — hand-rolled frame scrub', () => {
  const FRAME_SCRUBBER = [
    "'use client';",
    'export function ScrollHero() {',
    '  const frames = useRef<HTMLImageElement[]>([]);',
    '  useEffect(() => {',
    '    for (let i = 0; i < 120; i += 1) {',
    '      const img = new Image();',
    "      img.src = `/media/hero/frame-${String(i).padStart(4, '0')}.webp`;",
    '      frames.current.push(img);',
    '    }',
    '    const onScroll = () => {',
    '      const p = window.scrollY / document.body.scrollHeight;',
    "      const ctx = canvasRef.current.getContext('2d');",
    '      ctx.drawImage(frames.current[Math.round(p * 119)], 0, 0);',
    '    };',
    "    window.addEventListener('scroll', onScroll);",
    '  }, []);',
    '  return <canvas ref={canvasRef} className="h-screen w-full" />;',
    '}',
  ].join('\n');

  it('fails a scroll-driven canvas frame scrubber that mentions no video and no 3D', () => {
    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content: FRAME_SCRUBBER }));

    expect(result.ok).toBe(false);
    expect(rulesOf(result)).toEqual(['no-hand-rolled-frame-scrub']);
    expect(result.findings[0]?.snippet).toContain('<canvas');
    // Deliberately NOT no-raw-canvas: there is no 3D intent here, and telling the model to
    // reach for <R3FCanvas> would be an instruction it cannot satisfy.
    expect(rulesOf(result)).not.toContain('no-raw-canvas');
  });

  it('points the repair at ScrollVideoSection, not at R3FCanvas', () => {
    const instruction = formatGateFindings(
      checkComposeEnforcement(files({ path: 'app/page.tsx', content: FRAME_SCRUBBER })),
    );

    expect(instruction).toContain('no-hand-rolled-frame-scrub');
    expect(instruction).toContain('components/media/ScrollVideoSection');
  });

  it('does NOT flag a chart drawn on a canvas with no scroll linkage', () => {
    const content = [
      "'use client';",
      'export function Chart({ logo }: { logo: HTMLImageElement }) {',
      '  useEffect(() => {',
      "    const ctx = ref.current.getContext('2d');",
      '    ctx.drawImage(logo, 8, 8, 24, 24);',
      '    ctx.stroke();',
      '  }, [logo]);',
      '  return <canvas ref={ref} width={480} height={240} />;',
      '}',
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'components/Chart.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT flag a raw <canvas> in a scroll-aware file that never blits a frame', () => {
    const content = [
      'const progress = window.scrollY / window.innerHeight;',
      "const ctx = ref.current.getContext('2d');",
      'ctx.fillRect(0, 0, 100, progress * 100);',
      '<canvas ref={ref} />',
    ].join('\n');

    expect(checkComposeEnforcement(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  // A canvas game loop is `no-raf-loop`'s business, not this rule's. Documented rather than
  // engineered around: if a file ever manages to be both, both findings are correct and the
  // repair block lists both fixes.
  it('leaves a rAF canvas game loop to no-raf-loop alone', () => {
    const content = [
      'const loop = () => {',
      '  ctx.drawImage(sprite, x, y);',
      '  requestAnimationFrame(loop);',
      '};',
      '<canvas ref={ref} />',
    ].join('\n');

    expect(rulesOf(checkComposeEnforcement(files({ path: 'app/game.tsx', content })))).toEqual([
      'no-raf-loop',
    ]);
  });

  it('reports BOTH rules when a scrubber also drives itself with rAF', () => {
    const content = [
      'const paint = () => {',
      '  const p = window.scrollY / 1000;',
      '  ctx.drawImage(frames[Math.round(p * 99)], 0, 0);',
      '  requestAnimationFrame(paint);',
      '};',
      '<canvas ref={ref} />',
    ].join('\n');

    expect(new Set(rulesOf(checkComposeEnforcement(files({ path: 'app/p.tsx', content }))))).toEqual(
      new Set(['no-raf-loop', 'no-hand-rolled-frame-scrub']),
    );
  });

  it('EXEMPTS the curated media library, which is where the frame scrubbing lives', () => {
    expect(
      checkComposeEnforcement(
        files({ path: 'components/media/ScrollVideoFrames.tsx', content: FRAME_SCRUBBER }),
      ).ok,
    ).toBe(true);
  });
});

describe('checkComposeEnforcement — direct library imports', () => {
  it('fails a direct three import in app/', () => {
    const content = ["import * as THREE from 'three';", 'export const up = new THREE.Vector3();'].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));

    expect(result.ok).toBe(false);
    expect(result.findings[0]).toMatchObject({ line: 1, rule: 'no-direct-three-import' });
  });

  it('EXEMPTS the same import inside the curated library dirs', () => {
    const content = "import * as THREE from 'three';";

    for (const path of [
      'components/three/R3FCanvas.tsx',
      'components/three/scenes/GlassBlob.tsx',
      'components/motion/Reveal.tsx',
      'components/media/ScrollVideoFrames.tsx',
      'lib/motion/theme.ts',
      './components/three/webgl.ts',
      './components/media/index.ts',
      'components\\three\\scenes\\FogFloor.tsx',
      'components\\media\\ScrollVideoSection.tsx',
    ]) {
      expect(isCuratedLibraryPath(path)).toBe(true);
      expect(checkComposeEnforcement(files({ path, content })).ok).toBe(true);
    }
  });

  // The pipeline collects with `find . app components lib` from the app root and strips the
  // leading './', so these two shapes — and only these two — are what the gate ever sees.
  it('exempts the curated library in exactly the path shapes the pipeline passes', () => {
    for (const path of [
      'components/three/scenes/EduOrbit.tsx',
      './components/three/scenes/EduOrbit.tsx',
      'components/media/ScrollVideoSection.tsx',
      './lib/motion/presets.ts',
    ]) {
      expect(isCuratedLibraryPath(path), path).toBe(true);
    }
    for (const path of ['app/page.tsx', './app/(marketing)/page.tsx', 'components/ui/button.tsx']) {
      expect(isCuratedLibraryPath(path), path).toBe(false);
    }
  });

  it('does NOT exempt neighbouring dirs that merely look curated', () => {
    for (const path of [
      'components/ui/button.tsx',
      'components/three-d/Hero.tsx',
      'components/media-kit/Logo.tsx',
      'components/social-media/Feed.tsx',
      'lib/motion.ts',
      'lib/media/video.ts',
    ]) {
      expect(isCuratedLibraryPath(path)).toBe(false);
    }
    expect(checkComposeEnforcement(files({ path: 'components/ui/hero.tsx', content: "import 'three';" })).ok).toBe(
      false,
    );
  });

  /**
   * The exemption is ROOT-ANCHORED, deliberately. Matched at any depth, the model could opt
   * itself out of every compose rule just by naming a directory `components/media` — which is
   * exactly what an LLM that has read the template's own structure would name it.
   */
  it('does NOT exempt a curated-looking dir the MODEL created somewhere else', () => {
    const content = ["import * as THREE from 'three';", 'video.currentTime = window.scrollY;'].join('\n');

    for (const path of [
      'app/components/media/Hero.tsx',
      'app/components/three/Scene.tsx',
      'src/components/motion/Reveal.tsx',
      'src/lib/motion/theme.ts',
      'features/marketing/components/media/Scrub.tsx',
    ]) {
      expect(isCuratedLibraryPath(path), path).toBe(false);
      expect(checkComposeEnforcement(files({ path, content })).ok, path).toBe(false);
    }
  });

  it('fails every @react-three package and three subpaths', () => {
    const content = [
      "import { Canvas } from '@react-three/fiber';",
      "import { Environment } from '@react-three/drei';",
      "import { EffectComposer } from '@react-three/postprocessing';",
      "import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';",
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'components/sections/Hero.tsx', content }));

    expect(rulesOf(result)).toEqual(Array(4).fill('no-direct-three-import'));
    expect(result.findings.map((finding) => finding.line)).toEqual([1, 2, 3, 4]);
  });

  it('fails gsap and motion imports outside the library', () => {
    const content = [
      "import gsap from 'gsap';",
      "import { useGSAP } from '@gsap/react';",
      "import { motion } from 'framer-motion';",
      "import * as m from 'motion/react-m';",
      "import type { Transition } from 'motion/react';",
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/(marketing)/page.tsx', content }));

    expect(rulesOf(result)).toEqual([
      'no-direct-gsap-import',
      'no-direct-gsap-import',
      'no-direct-motion-import',
      'no-direct-motion-import',
      'no-direct-motion-import',
    ]);
  });

  it('catches multi-line imports, dynamic import(), require() and re-exports', () => {
    const content = [
      'import {',
      '  Canvas,',
      "} from '@react-three/fiber';",
      "const three = await import('three');",
      "const gsap = require('gsap');",
      "export { Environment } from '@react-three/drei';",
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));

    expect(result.findings.map((finding) => finding.line)).toEqual([3, 4, 5, 6]);
  });

  it('reports one finding per rule per line even with two offending imports on it', () => {
    const content = "import 'three'; import { Canvas } from '@react-three/fiber';";
    const result = checkComposeEnforcement(files({ path: 'app/page.tsx', content }));
    expect(result.findings).toHaveLength(1);
  });

  it('flags a commented-out import statement — the model still went off-contract', () => {
    const content = [
      "// import * as THREE from 'three';",
      "  // import { Canvas } from '@react-three/fiber'",
      " * import gsap from 'gsap';",
    ].join('\n');

    expect(rulesOf(checkComposeEnforcement(files({ path: 'app/page.tsx', content })))).toEqual([
      'no-direct-three-import',
      'no-direct-three-import',
      'no-direct-gsap-import',
    ]);
  });

  it('does NOT flag instructional prose that quotes an import (app/layout.tsx regression)', () => {
    // Verbatim from the shipped template. Flagging it would fail EVERY generation
    // on turn 0, on a file the model never wrote.
    const content = [
      '/**',
      " * - `MotionProvider` loads motion's feature bundle and turns on `strict` mode.",
      '  *   Every `<m.*>` element and every component in `components/motion/*` needs it',
      '  *   above them in the tree. Strict mode is also why the whole library imports',
      "  *   `import * as m from 'motion/react-m'` and never `motion` from 'motion/react'.",
      ' */',
      '// Never hand-write a <canvas> or a requestAnimationFrame loop here.',
      "export { metadata }; // see ./metadata, not 'three'",
    ].join('\n');

    const result = checkComposeEnforcement(files({ path: 'app/layout.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe('checkComposeEnforcement — scan scope', () => {
  it('ignores node_modules, .next and other build output', () => {
    const content = "import * as THREE from 'three';\n<canvas />";

    const result = checkComposeEnforcement(
      files(
        { path: 'node_modules/three/build/three.module.js', content },
        { path: '.next/static/chunks/app.js', content },
        { path: 'dist/bundle.js', content },
        { path: 'app/node_modules/x/index.ts', content },
      ),
    );

    expect(result.ok).toBe(true);
    expect(result.summary).toContain('0 file(s) scanned');
  });

  it('ignores non-source and declaration files', () => {
    const result = checkComposeEnforcement(
      files(
        { path: 'app/globals.css', content: '/* <canvas> */' },
        { path: 'README.md', content: 'use `new THREE.WebGLRenderer()`' },
        { path: 'next-env.d.ts', content: "import 'three';" },
      ),
    );

    expect(result.ok).toBe(true);
    expect(result.summary).toContain('0 file(s) scanned');
  });

  it('normalises Windows paths and ./ prefixes but reports the path it was given', () => {
    const result = checkComposeEnforcement(
      files({ path: 'app\\sections\\Hero.tsx', content: WEBGL_CANVAS }),
    );

    expect(result.findings[0]?.file).toBe('app\\sections\\Hero.tsx');
  });

  it('counts CRLF lines correctly', () => {
    const content = ['const a = 1;', 'const b = 2;', '<canvas />', WEBGL_INTENT].join('\r\n');
    expect(checkComposeEnforcement(files({ path: 'app/p.tsx', content })).findings[0]?.line).toBe(3);
  });

  it('caps the finding list instead of returning thousands', () => {
    const content = [...Array.from({ length: 120 }, () => '<canvas />'), WEBGL_INTENT].join('\n');
    const result = checkComposeEnforcement(files({ path: 'app/p.tsx', content }));

    expect(result.findings).toHaveLength(50);
    expect(result.summary).toContain('(capped)');
  });
});

describe('checkOfflineAssets — the clean path', () => {
  it('passes the composed page (relative asset paths and all)', () => {
    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content: CLEAN_PAGE }));
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it('passes relative, root-relative and public asset paths', () => {
    const content = [
      '<img src="/images/hero.webp" alt="" />',
      '<video poster="./poster.jpg" src="../media/clip.mp4" />',
      "const icon = '/icons/logo.svg';",
      "background: url('/textures/noise.png');",
    ].join('\n');

    expect(checkOfflineAssets(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('passes a data: URI, including the SVG xmlns inside it (Poster.tsx regression)', () => {
    const content = [
      'const dots =',
      "  `url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'` +",
      "  `%3E%3C/svg%3E\")`;",
      "<img src=\"data:image/png;base64,iVBORw0KGgo=\" alt=\"\" />",
    ].join('\n');

    expect(checkOfflineAssets(files({ path: 'components/three/Poster.tsx', content })).ok).toBe(true);
  });

  it('passes a bare SVG xmlns attribute', () => {
    const content = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" />';
    expect(checkOfflineAssets(files({ path: 'components/ui/icon.tsx', content })).ok).toBe(true);
  });

  it('passes JSON-LD @context and localhost (lib/seo.ts regression)', () => {
    const content = [
      "const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3000';",
      "const jsonLd = { '@context': 'https://schema.org', '@type': 'Organization' };",
      "const og = { prefix: 'https://ogp.me/ns#' };",
    ].join('\n');

    expect(checkOfflineAssets(files({ path: 'lib/seo.ts', content })).ok).toBe(true);
  });

  // The scroll-video pipeline stages its frames into the generated app's own
  // public/media/<slot>/ directory, so every reference to them is root-relative and
  // resolves with no network at all. Flagging one would delete the footage.
  it('passes the local /media/** paths a scroll video is made of', () => {
    const content = [
      '<ScrollVideoSection src="/media/hero" heading="Machined from one billet" />',
      "const manifest = await fetch('/media/hero/manifest.json');",
      "const frame = `/media/hero/frame-${String(i).padStart(4, '0')}.webp`;",
      '<img src="/media/hero/poster.webp" alt="" />',
      '<video src="/media/loop.mp4" poster="/media/loop-poster.webp" autoPlay muted loop playsInline />',
    ].join('\n');

    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('passes the curated media library itself', () => {
    const content = [
      "const response = await fetch(`${base}/manifest.json`, { cache: 'no-store' });",
      "image.src = `${base}/frame-${String(index + 1).padStart(4, '0')}.${extension}`;",
      "const poster = posterSrc ?? `${base}/poster.webp`;",
    ].join('\n');

    for (const path of [
      'components/media/ScrollVideoFrames.tsx',
      'components/media/ScrollVideoSection.tsx',
      'components/media/index.ts',
    ]) {
      expect(checkOfflineAssets(files({ path, content })).ok).toBe(true);
    }
  });

  it('still flags a REMOTE video the sealed build would fetch', () => {
    const content = [
      "const clip = 'https://cdn.jsdelivr.net/gh/acme/media/hero.mp4';",
      '<video src="https://d111111abcdef8.cloudfront.net/hero.webm" autoPlay muted loop />',
      "const frames = await fetch('https://cdn.example.com/media/hero/manifest.json');",
    ].join('\n');

    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(result.findings.map((finding) => finding.line)).toEqual([1, 2, 3]);
    expect(new Set(rulesOf(result))).toEqual(new Set(['no-remote-asset']));
  });

  it('passes documentation links inside comments in the curated library', () => {
    const content = [
      '/**',
      ' * Ported from https://cdn.jsdelivr.net/npm/three/examples/webgl_shader.html',
      ' * See also https://raw.githubusercontent.com/mrdoob/three.js/dev/README.md',
      ' */',
      '// background reference: https://unpkg.com/three/examples/textures/warp.png',
      'export const scale = 1; // https://cdn.example.com/notes',
      '{/* https://fonts.googleapis.com/css2?family=Inter */}',
      'export const other = 2;',
    ].join('\n');

    expect(checkOfflineAssets(files({ path: 'components/three/scenes/GlassBlob.tsx', content })).ok).toBe(true);
  });
});

describe('checkOfflineAssets — remote URLs', () => {
  it('fails a jsdelivr URL', () => {
    const content = [
      'const model =',
      "  'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/models/gltf/duck.glb';",
    ].join('\n');

    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(result.ok).toBe(false);
    expect(result.findings[0]).toMatchObject({ line: 2, rule: 'no-remote-asset' });
    expect(result.summary).toContain('no-remote-asset');
  });

  it('fails every known asset/CDN host', () => {
    const hosts = [
      'https://raw.githubusercontent.com/x/y/main/a.png',
      'https://raw.githack.com/x/y/main/a.png',
      'https://fonts.googleapis.com/css2?family=Inter',
      'https://fonts.gstatic.com/s/inter/v13/font.woff2',
      'https://unpkg.com/three/examples/x.hdr',
      'https://esm.sh/three',
      'https://cdn.skypack.dev/three',
      'https://cdn.example.com/hero.jpg',
      'https://assets.cdn.example.net/hero.jpg',
      'https://images.unsplash.com/photo-1',
      'https://picsum.photos/1200/800',
      'https://placehold.co/600x400',
      'http://res.cloudinary.com/demo/image/upload/a.jpg',
      'https://d111111abcdef8.cloudfront.net/a.png',
    ];
    const content = hosts.map((url) => `const asset = '${url}';`).join('\n');

    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(result.findings).toHaveLength(hosts.length);
    expect(new Set(rulesOf(result))).toEqual(new Set(['no-remote-asset']));
  });

  it('does NOT treat a "cdn" path segment on an allowed host as a CDN host', () => {
    const content = [
      "const local = '/cdn/assets/hero.png';",
      "const doc = 'https://example.com/cdn.js';",
      "const schema = 'http://www.w3.org/2000/svg';",
    ].join('\n');

    expect(checkOfflineAssets(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('scans css and json for remote URLs too', () => {
    const css = "@import url('https://fonts.googleapis.com/css2?family=Inter');";
    const json = '{ "logo": "https://cdn.jsdelivr.net/logo.svg" }';

    const result = checkOfflineAssets(
      files({ path: 'app/globals.css', content: css }, { path: 'data/site.json', content: json }),
    );

    expect(result.findings).toHaveLength(2);
    expect(result.summary).toContain('2 file(s)');
  });
});

// The sealed container has no egress; the viewer's browser does. A URL the BUILD
// resolves hangs the page — a URL only the BROWSER resolves costs it nothing.
describe('checkOfflineAssets — browser-resolved URLs vs build-time fetches', () => {
  it('does NOT flag an outbound hyperlink, even on a cdn.* host', () => {
    const content = [
      '<a href="https://cdn.acme.com/whitepaper.pdf" target="_blank" rel="noreferrer">',
      '  Read the whitepaper',
      '</a>',
      "<Link href={'https://cdn.docs.example.org/guide'}>Docs</Link>",
      '<a href="https://unsplash.com/@photographer">Photo credit</a>',
    ].join('\n');

    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('still flags a known asset host in an href — those are fetched, not navigated', () => {
    const content = '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />';

    expect(rulesOf(checkOfflineAssets(files({ path: 'app/layout.tsx', content })))).toEqual([
      'no-remote-asset',
    ]);
  });

  it('does NOT flag the injected Unsplash photos in markup the browser resolves (REAL IMAGES regression)', () => {
    // The pipeline injects these exact URLs and tells the model to use them. A
    // repair turn here deletes real photography and ships gray boxes instead.
    const content = [
      '<img src="https://images.unsplash.com/photo-a1?w=1080&q=80" alt="margherita pizza" />',
      '<Image src="https://images.unsplash.com/photo-a2?w=1600" alt="" width={1600} height={900} unoptimized />',
      '<img srcSet="https://images.unsplash.com/photo-a3?w=640 640w, https://images.unsplash.com/photo-a3?w=1280 1280w" alt="" />',
      "<div style={{ backgroundImage: `url('https://images.unsplash.com/photo-a4?w=1920')` }} />",
      "const card = { src: 'https://images.unsplash.com/photo-a5?w=800', alt: 'sourdough' };",
    ].join('\n');

    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('still flags an Unsplash URL the BUILD would fetch', () => {
    const content = [
      "const hero = 'https://images.unsplash.com/photo-b1';",
      "const data = await fetch('https://images.unsplash.com/photo-b2');",
      "import hero from 'https://images.unsplash.com/photo-b3';",
    ].join('\n');

    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(result.findings.filter((finding) => finding.rule === 'no-remote-asset')).toHaveLength(3);
  });

  it('still flags a genuinely remote texture, font and HDRI', () => {
    const texture = "const map = useTexture('https://cdn.jsdelivr.net/gh/x/noise.png');";
    const font = "import { Inter } from 'next/font/google';";
    const hdri = '<Environment preset="sunset" />';

    expect(rulesOf(checkOfflineAssets(files({ path: 'app/a.tsx', content: texture })))).toEqual(
      expect.arrayContaining(['no-remote-asset', 'no-remote-texture']),
    );
    expect(rulesOf(checkOfflineAssets(files({ path: 'app/b.tsx', content: font })))).toEqual([
      'no-next-font-google',
    ]);
    expect(rulesOf(checkOfflineAssets(files({ path: 'app/c.tsx', content: hdri })))).toEqual([
      'no-environment-preset',
    ]);
  });
});

describe('checkOfflineAssets — drei helpers that fetch', () => {
  it('fails <Environment preset="city">', () => {
    const content = ['<R3FCanvas>', '  <Environment preset="city" background />', '</R3FCanvas>'].join('\n');

    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(result.ok).toBe(false);
    expect(result.findings[0]).toMatchObject({ line: 2, rule: 'no-environment-preset' });
  });

  it('fails a preset spread across a multi-line tag', () => {
    const content = ['<Environment', '  background', '  preset={"sunset"}', '/>'].join('\n');
    expect(checkOfflineAssets(files({ path: 'app/page.tsx', content })).findings[0]).toMatchObject({
      line: 1,
      rule: 'no-environment-preset',
    });
  });

  it('does NOT fail the preset-less <Environment> with Lightformer children (FloatingGrid regression)', () => {
    const content = [
      '      <Environment resolution={256}>',
      '        <Lightformer form="rect" intensity={6} color="#ffffff" position={[0, 8, -6]} />',
      '        <Lightformer form="rect" intensity={3.2} color={palette.accent} />',
      '      </Environment>',
    ].join('\n');

    expect(checkOfflineAssets(files({ path: 'components/three/scenes/FloatingGrid.tsx', content })).ok).toBe(true);
  });

  it('does NOT fail a component whose name merely starts with Environment', () => {
    const content = '<EnvironmentPanel preset="dark" />';
    expect(checkOfflineAssets(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('fails useEnvironment({ preset }) on one line and across lines', () => {
    const inline = "const map = useEnvironment({ preset: 'city' });";
    const wrapped = ['const map = useEnvironment({', "  preset: 'city',", '});'].join('\n');

    expect(rulesOf(checkOfflineAssets(files({ path: 'app/a.tsx', content: inline })))).toEqual([
      'no-environment-preset',
    ]);
    expect(checkOfflineAssets(files({ path: 'app/b.tsx', content: wrapped })).findings[0]).toMatchObject({
      line: 1,
      rule: 'no-environment-preset',
    });
  });

  it('does NOT fail useEnvironment with locally-built children', () => {
    const content = 'const map = useEnvironment({ resolution: 256, files: undefined });';
    expect(checkOfflineAssets(files({ path: 'app/page.tsx', content })).ok).toBe(true);
  });

  it('fails every remote loader hook, including its preload form', () => {
    const content = [
      "const { scene } = useGLTF('/models/duck.glb');",
      "useGLTF.preload('/models/duck.glb');",
      "const fbx = useFBX('/models/robot.fbx');",
      "const ktx = useKTX2('/textures/a.ktx2');",
      "const [matcap] = useMatcapTexture('C7C7D7_4C4E5A_818393_6C6C74');",
      "const [normal] = useNormalTexture(3);",
    ].join('\n');

    const result = checkOfflineAssets(files({ path: 'components/three/scenes/Custom.tsx', content }));

    expect(result.findings).toHaveLength(6);
    expect(new Set(rulesOf(result))).toEqual(new Set(['no-remote-loader']));
  });

  it('fails useTexture with a REMOTE url but not with a local path or a variable', () => {
    const flagged = [
      "const remote = useTexture('https://example.com/a.jpg');",
      "const many = useTexture(['https://example.com/a.png', 'https://example.com/b.png']);",
      "const named = useTexture({ map: 'https://example.com/c.webp' });",
    ].join('\n');
    // Local paths are served straight out of public/ — no network, so no hang. The
    // gate's own docstring promises relative paths are never flagged.
    const clean = [
      "const map = useTexture('/textures/noise.png');",
      "const bump = useTexture('./textures/bump.jpg');",
      "const pair = useTexture(['/a.png', '../b.png']);",
      'const other = useTexture(props.textureUrl);',
      'const last = useTexture(url);',
    ].join('\n');

    const result = checkOfflineAssets(files({ path: 'app/a.tsx', content: flagged }));

    expect(result.findings).toHaveLength(3);
    expect(new Set(rulesOf(result))).toEqual(new Set(['no-remote-texture']));
    expect(checkOfflineAssets(files({ path: 'app/b.tsx', content: clean })).ok).toBe(true);
  });

  it('fails next/font/google but allows next/font/local', () => {
    const google = "import { Inter } from 'next/font/google';";
    const local = "import localFont from 'next/font/local';";

    expect(rulesOf(checkOfflineAssets(files({ path: 'app/layout.tsx', content: google })))).toEqual([
      'no-next-font-google',
    ]);
    expect(checkOfflineAssets(files({ path: 'app/layout.tsx', content: local })).ok).toBe(true);
  });

  it('reports each distinct rule on a line that breaks two of them', () => {
    const content = "const t = useTexture('https://cdn.jsdelivr.net/x.png');";
    const result = checkOfflineAssets(files({ path: 'app/page.tsx', content }));

    expect(new Set(rulesOf(result))).toEqual(new Set(['no-remote-asset', 'no-remote-texture']));
    expect(result.findings.every((finding) => finding.line === 1)).toBe(true);
  });

  it('ignores node_modules for the offline gate as well', () => {
    const content = "useGLTF('https://cdn.jsdelivr.net/a.glb');";
    const result = checkOfflineAssets(files({ path: 'node_modules/@react-three/drei/index.js', content }));

    expect(result.ok).toBe(true);
    expect(result.summary).toContain('0 file(s) scanned');
  });
});

describe('formatGateFindings', () => {
  it('builds a non-empty, actionable instruction naming file, line, rule and fix', () => {
    const result = checkComposeEnforcement(
      files(
        { path: 'app/page.tsx', content: WEBGL_CANVAS },
        { path: 'components/sections/Hero.tsx', content: "import * as THREE from 'three';" },
      ),
    );
    const instruction = formatGateFindings(result);

    expect(instruction.length).toBeGreaterThan(0);
    expect(instruction).toContain('app/page.tsx');
    expect(instruction).toContain('components/sections/Hero.tsx');
    expect(instruction).toContain('line 1');
    expect(instruction).toContain('no-raw-canvas');
    expect(instruction).toContain('no-direct-three-import');
    expect(instruction).toContain('R3FCanvas');
    expect(instruction).toContain('How to fix each rule:');
    expect(instruction).toContain(result.summary);
  });

  it('explains the offline rules in terms of the sealed container', () => {
    const result = checkOfflineAssets(
      files({ path: 'app/page.tsx', content: '<Environment preset="city" />' }),
    );
    const instruction = formatGateFindings(result);

    expect(instruction).toContain('no-environment-preset');
    expect(instruction).toContain('Lightformer');
    expect(instruction).toContain('no internet access');
  });

  it('returns an empty string for a passing gate', () => {
    expect(formatGateFindings(checkComposeEnforcement(files({ path: 'app/page.tsx', content: CLEAN_PAGE })))).toBe(
      '',
    );
    expect(formatGateFindings({ ok: true, findings: [], summary: 'clean' })).toBe('');
    expect(formatGateFindings({ ok: false, findings: [], summary: 'clean' })).toBe('');
  });

  it('truncates a huge finding list and says how many were elided', () => {
    const content = [...Array.from({ length: 120 }, () => '<canvas />'), WEBGL_INTENT].join('\n');
    const instruction = formatGateFindings(checkComposeEnforcement(files({ path: 'app/p.tsx', content })));

    expect(instruction).toContain('…and 20 more violation(s)');
    expect(instruction).toContain('no-raw-canvas');
  });

  it('caps the snippet so one minified line cannot blow up the repair prompt', () => {
    const content = `const x = '${'a'.repeat(5000)}'; <canvas />\n${WEBGL_INTENT}`;
    const result = checkComposeEnforcement(files({ path: 'app/p.tsx', content }));

    expect(result.findings[0]?.snippet.length).toBeLessThanOrEqual(160);
  });
});
