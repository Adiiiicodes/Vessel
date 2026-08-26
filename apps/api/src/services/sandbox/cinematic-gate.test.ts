// The cinematic-quality gate: does the generated page read like a film, or like
// a landing page with a film behind it?
//
// The "must not flag" cases matter more than the positives here, and there are
// deliberately more of them. Every rule in this module is a TASTE judgement about
// code that compiles, builds and renders — so a false failure does not protect
// anything, it just spends a repair turn telling the model to damage a page that
// was fine. Several of these negatives are the exact shapes that made a rule
// narrower than its first draft:
//
//  - a terse all-transparent caption page is the TARGET output, not the
//    "nothing is readable" failure;
//  - `<Scene3DStory height="500vh">` is what the component's own JSDoc tells the
//    model to write for a four-step story;
//  - a `rounded-2xl border` <Card> is a card, and has nothing to do with 3D;
//  - a 19-word `ariaLabel` is not body copy;
//  - a hero composing Hero3D + KineticHeading + Reveal + MagneticButton is the
//    most ordinary section in the library, not a motion pile-up.

import { describe, it, expect } from 'vitest';
import {
  CINEMATIC_RULE_WEIGHTS,
  checkCinematicQuality,
  formatCinematicFindings,
  type CinematicGateResult,
  type CinematicGateSourceFile,
} from './cinematic-gate.js';

// ---------------------------------------------------------------------------
// Fixture builders — realistic generated shapes, not hypotheticals
// ---------------------------------------------------------------------------

function files(...entries: CinematicGateSourceFile[]): CinematicGateSourceFile[] {
  return entries;
}

function page(content: string): CinematicGateSourceFile[] {
  return files({ path: 'app/page.tsx', content });
}

function rulesOf(result: CinematicGateResult): string[] {
  return result.findings.map((finding) => finding.rule);
}

/** 35 words, the shape of a real body paragraph in generated output. */
const PARAGRAPH =
  'The proportions have not changed in two decades: a long wheelbase, short overhangs and a cabin set back behind the front axle, which is what makes the silhouette instantly recognisable from any angle at all.';

/** Wrap a body in the full-page film, which is what turns the page rules on. */
function cinematicPage(body: string): string {
  return [
    "import { ScrollVideoBackground } from '@/components/media';",
    '',
    'export default function Page() {',
    '  return (',
    '    <ScrollVideoBackground src="/media/hero" ariaLabel="A five-axis mill cutting an aluminium case at close range">',
    body,
    '    </ScrollVideoBackground>',
    '  );',
    '}',
  ].join('\n');
}

function sectionWith(className: string, paragraphs: number, heading = 'A heading here'): string {
  return [
    `      <section className="${className}">`,
    `        <h2 className="text-3xl">${heading}</h2>`,
    ...Array.from({ length: paragraphs }, () => `        <p className="mt-4">${PARAGRAPH}</p>`),
    '      </section>',
  ].join('\n');
}

function solidSection(paragraphs: number, heading?: string): string {
  return sectionWith('bg-background px-6 py-24', paragraphs, heading);
}

function transparentSection(paragraphs: number, heading?: string): string {
  return sectionWith('flex min-h-screen flex-col justify-center px-6', paragraphs, heading);
}

function scrimSection(paragraphs: number, heading?: string): string {
  return sectionWith('bg-background/70 px-6 py-20 backdrop-blur', paragraphs, heading);
}

/** A caption beat: one short line over the footage, which is the target shape. */
function captionSection(caption: string): string {
  return [
    '      <section className="flex min-h-screen items-center justify-center px-6">',
    `        <p className="max-w-2xl text-3xl">${caption}</p>`,
    '      </section>',
  ].join('\n');
}

/**
 * A complete, realistic page that does everything right: a film behind it, a
 * mix of transparent/scrim/solid surfaces, a full-bleed 3D beat, terse copy,
 * one motion gesture per section and a different title treatment each time.
 */
const CLEAN_PAGE = `import type { Metadata } from 'next';

import { ScrollVideoBackground } from '@/components/media';
import { KineticHeading } from '@/components/motion/KineticHeading';
import { Reveal, RevealGroup } from '@/components/motion/Reveal';
import { Hero3D } from '@/components/three/Hero3DLoader';
import { Card, CardContent, CardTitle } from '@/components/ui/card';
import { buildMeta } from '@/lib/seo';

export const metadata: Metadata = buildMeta({
  description:
    'Machined from a single billet of aluminium in a workshop outside Turin, finished by hand and built to outlast the machine inside it.',
  path: '/',
});

const SPECS = [
  { title: 'Nine hours', body: 'On the five-axis mill, one part at a time.' },
  { title: 'One billet', body: 'No welds, no seams, no fasteners anywhere.' },
  { title: 'Ten years', body: 'The anodised finish outlives the machine inside.' },
];

export default function Page() {
  return (
    <ScrollVideoBackground
      src="/media/hero"
      overlay="soft"
      ariaLabel="A five-axis mill cutting an aluminium case from a single billet, shot close and lit hard"
    >
      <section className="flex min-h-screen flex-col justify-end px-6 pb-24">
        <KineticHeading as="h1" by="word" className="max-w-3xl text-6xl font-semibold">
          Machined from a single billet
        </KineticHeading>
      </section>

      <section className="bg-background px-6 py-24">
        <h2 className="text-3xl font-semibold">How it is made</h2>
        <RevealGroup className="mt-10 grid gap-6 md:grid-cols-3" stagger="tight">
          {SPECS.map((spec) => (
            <Card key={spec.title} className="h-full rounded-xl border border-border/40">
              <CardTitle>{spec.title}</CardTitle>
              <CardContent>{spec.body}</CardContent>
            </Card>
          ))}
        </RevealGroup>
      </section>

      <section className="flex min-h-screen items-center justify-center px-6">
        <Reveal direction="none">
          <p className="max-w-2xl text-3xl">Nine hours on the mill. One part.</p>
        </Reveal>
      </section>

      <section className="relative">
        <Hero3D
          scene="LuxuryPrism"
          className="h-screen"
          posterVariant="dark"
          ariaLabel="A faceted prism turning slowly on a polished plinth"
        />
      </section>

      <section className="bg-background/70 px-6 py-20 backdrop-blur">
        <p className="text-xs uppercase tracking-widest text-muted-foreground">From the workshop</p>
        <p className="mt-4 max-w-xl">It is quieter than any case we have ever held.</p>
      </section>

      <section className="bg-background px-6 py-24">
        <h2 className="text-4xl font-semibold">Order the first run</h2>
        <a href="#order" className="mt-6 inline-block">Reserve yours</a>
      </section>

      <footer className="bg-background px-6 py-16">
        <p className="text-sm text-muted-foreground">Fabbrica, Turin.</p>
      </footer>
    </ScrollVideoBackground>
  );
}
`;

// ---------------------------------------------------------------------------

describe('checkCinematicQuality — the clean path', () => {
  it('passes a realistic cinematic page and scores it 100', () => {
    const result = checkCinematicQuality(page(CLEAN_PAGE));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.score).toBe(100);
    expect(result.summary).toContain('clean');
    expect(result.summary).toContain('1 file(s) scanned');
  });

  it('reports zero scanned files (and a full score) when given nothing', () => {
    const result = checkCinematicQuality([]);

    expect(result.ok).toBe(true);
    expect(result.score).toBe(100);
    expect(result.summary).toContain('0 file(s) scanned');
  });

  it('ignores non-JSX files, the curated library and build output', () => {
    const boxed = '<Hero3D scene="X" className="rounded-xl border border-border/40 h-[70vh]" />';

    const result = checkCinematicQuality(
      files(
        { path: 'lib/seo.ts', content: boxed },
        { path: 'app/globals.css', content: '.a { height: 900vh; }' },
        { path: 'components/three/Scene3DStory.tsx', content: boxed },
        { path: 'components/media/ScrollVideoSection.tsx', content: boxed },
        { path: './lib/motion/presets.ts', content: boxed },
        { path: 'node_modules/@acme/kit/Hero.tsx', content: boxed },
        { path: '.next/static/chunks/page.js', content: boxed },
      ),
    );

    expect(result.ok).toBe(true);
    expect(result.summary).toContain('0 file(s) scanned');
  });

  it('says nothing at all about a page with no motion, film or 3D on it', () => {
    const content = [
      'export default function Page() {',
      '  return (',
      '    <main>',
      solidSection(2),
      solidSection(2),
      '    </main>',
      '  );',
      '}',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// copy-too-long
// ---------------------------------------------------------------------------

describe('copy-too-long', () => {
  it('flags an essay-length page shipped over a full-page film', () => {
    const content = cinematicPage(
      [solidSection(8), transparentSection(1), solidSection(8), solidSection(2)].join('\n'),
    );

    const result = checkCinematicQuality(page(content));

    expect(rulesOf(result)).toContain('copy-too-long');
    const finding = result.findings.find((entry) => entry.rule === 'copy-too-long');
    expect(finding?.snippet).toContain('page body copy');
    expect(finding?.severity).toBe('error');
  });

  it('flags one section that is a wall of text, and points at its opening line', () => {
    const content = cinematicPage(
      [captionSection('One part.'), solidSection(8), captionSection('Nine hours.')].join('\n'),
    );

    const result = checkCinematicQuality(page(content));
    const section = result.findings.find((entry) => entry.snippet.includes('this section alone'));

    expect(section).toBeDefined();
    expect(section?.rule).toBe('copy-too-long');
    expect(section?.snippet).toContain('bg-background');
  });

  it('counts the prose held in the data constants a section maps over', () => {
    // Real generated pages keep their copy in a module-level array and render it
    // through {…map(…)}. A gate that only reads JSX text nodes scores that page
    // as terse and never fires.
    const body = Array.from(
      { length: 20 },
      (_, index) => `  { title: 'Feature ${index}', body: '${PARAGRAPH}' },`,
    ).join('\n');
    const content = [
      "import { ScrollVideoBackground } from '@/components/media';",
      '',
      'const FEATURES = [',
      body,
      '];',
      '',
      'export default function Page() {',
      '  return (',
      '    <ScrollVideoBackground src="/media/hero">',
      '      <section className="bg-background px-6 py-24">',
      '        {FEATURES.map((feature) => (',
      '          <article key={feature.title}>{feature.body}</article>',
      '        ))}',
      '      </section>',
      transparentSection(0),
      '    </ScrollVideoBackground>',
      '  );',
      '}',
    ].join('\n');

    expect(rulesOf(checkCinematicQuality(page(content)))).toContain('copy-too-long');
  });

  it('does NOT flag a long-form article page that has no film behind it', () => {
    // A blog post, a case study, a docs page — ~700 words across two sections
    // that would trip BOTH the page and the section budget if this rule were not
    // scoped to a page carrying a film. Length is the POINT here.
    const longSection = (id: string): string =>
      [
        `      <section id="${id}" className="py-10">`,
        ...Array.from({ length: 10 }, () => `        <p className="mt-6">${PARAGRAPH}</p>`),
        '      </section>',
      ].join('\n');
    const content = [
      'export default function Post() {',
      '  return (',
      '    <article className="mx-auto max-w-2xl px-6 py-24">',
      '      <h1 className="text-5xl">Why we moved to one billet</h1>',
      longSection('one'),
      longSection('two'),
      '    </article>',
      '  );',
      '}',
    ].join('\n');

    const result = checkCinematicQuality(files({ path: 'app/journal/page.tsx', content }));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT count attribute values — className, alt, href and a long ariaLabel', () => {
    // `test-04`'s ariaLabel alone is 19 words of fluent English that renders
    // nowhere. Every string below is a full paragraph in an attribute position:
    // read as copy they would total ~900 words and blow the budget twice over.
    const decorated = Array.from(
      { length: 12 },
      (_, index) =>
        `        <img src="/images/${index}.webp" alt="${PARAGRAPH}" aria-label="${PARAGRAPH}" />`,
    ).join('\n');
    const content = cinematicPage(
      [
        `      <section className="flex min-h-screen flex-col justify-end px-6 pb-24" data-note="${PARAGRAPH}">`,
        decorated,
        '        <a href="/configure?utm_source=hero&utm_medium=cta&utm_campaign=first-run">Configure</a>',
        '      </section>',
        captionSection('One part.'),
        captionSection('Nine hours.'),
        solidSection(1),
      ].join('\n'),
    );

    const result = checkCinematicQuality(page(content));

    expect(rulesOf(result)).not.toContain('copy-too-long');
  });

  it('does NOT count the SEO metadata description, which renders in a <meta> tag', () => {
    const description = Array.from({ length: 20 }, () => PARAGRAPH).join(' ');
    const content = [
      "import { ScrollVideoBackground } from '@/components/media';",
      "import { buildMeta } from '@/lib/seo';",
      '',
      'export const metadata = buildMeta({',
      `  description: '${description}',`,
      "  path: '/',",
      '});',
      '',
      'export default function Page() {',
      '  return (',
      '    <ScrollVideoBackground src="/media/hero">',
      captionSection('One part.'),
      captionSection('Nine hours.'),
      captionSection('One billet.'),
      solidSection(1),
      '    </ScrollVideoBackground>',
      '  );',
      '}',
    ].join('\n');

    expect(rulesOf(checkCinematicQuality(page(content)))).not.toContain('copy-too-long');
  });

  it('does NOT count prose that only lives in a comment', () => {
    // ~1000 words of commentary. Generated pages are heavily annotated: the
    // template's own examples label every section with a prose comment, and the
    // model copies that habit.
    //
    // Note the comment FORM matters and the gate is right to care. `{/* … */}` is
    // a JSX comment and renders nothing; a bare `// …` between JSX children is
    // not a comment at all in React, it is literal text, and it does render — so
    // that one is deliberately absent here rather than exempted in the gate.
    const jsxComments = Array.from({ length: 10 }, () => `      {/* ${PARAGRAPH} */}`).join('\n');
    const codeComments = Array.from({ length: 10 }, () => `// ${PARAGRAPH}`).join('\n');
    const content = [
      codeComments,
      cinematicPage(
        [
          jsxComments,
          captionSection('One part.'),
          captionSection('Nine hours.'),
          captionSection('One billet.'),
          solidSection(1),
        ].join('\n'),
      ),
      '/**',
      ...Array.from({ length: 10 }, () => ` * ${PARAGRAPH}`),
      ' */',
    ].join('\n');

    expect(rulesOf(checkCinematicQuality(page(content)))).not.toContain('copy-too-long');
  });
});

// ---------------------------------------------------------------------------
// film-hidden
// ---------------------------------------------------------------------------

describe('film-hidden', () => {
  it('flags a page where every single section is opaque', () => {
    const content = cinematicPage(
      [solidSection(1), solidSection(1), solidSection(1), solidSection(1), solidSection(1)].join('\n'),
    );

    const result = checkCinematicQuality(page(content));
    const finding = result.findings.find((entry) => entry.rule === 'film-hidden');

    expect(finding).toBeDefined();
    expect(finding?.snippet).toContain('never once visible');
    expect(finding?.severity).toBe('error');
  });

  it('flags a wordy page where no section offers any reading surface', () => {
    const content = cinematicPage(
      [
        transparentSection(2),
        transparentSection(2),
        transparentSection(2),
        transparentSection(2),
      ].join('\n'),
    );

    const finding = checkCinematicQuality(page(content)).findings.find(
      (entry) => entry.rule === 'film-hidden',
    );

    expect(finding?.snippet).toContain('no section gives the copy a surface');
  });

  it('does NOT flag the healthy mix the section contract describes', () => {
    expect(rulesOf(checkCinematicQuality(page(CLEAN_PAGE)))).not.toContain('film-hidden');
  });

  it('does NOT flag a terse all-transparent caption page — that is the TARGET output', () => {
    // Five short beats over the footage and nothing else. An unguarded "no
    // section has a background" rule flags the best page the system can make.
    const content = cinematicPage(
      [
        captionSection('Machined from a single billet.'),
        captionSection('Nine hours on the mill.'),
        captionSection('No welds. No seams.'),
        captionSection('One part, for ten years.'),
        captionSection('Made in Turin.'),
      ].join('\n'),
    );

    const result = checkCinematicQuality(page(content));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT flag translucent scrims as a missing reading surface', () => {
    const content = cinematicPage(
      [scrimSection(2), scrimSection(2), transparentSection(1), scrimSection(2)].join('\n'),
    );

    expect(rulesOf(checkCinematicQuality(page(content)))).not.toContain('film-hidden');
  });

  it('does NOT judge a page with fewer than four sections either way', () => {
    const allSolid = cinematicPage([solidSection(1), solidSection(1), solidSection(1)].join('\n'));
    const noneSolid = cinematicPage(
      [transparentSection(2), transparentSection(2), transparentSection(2)].join('\n'),
    );

    expect(rulesOf(checkCinematicQuality(page(allSolid)))).not.toContain('film-hidden');
    expect(rulesOf(checkCinematicQuality(page(noneSolid)))).not.toContain('film-hidden');
  });

  it('does NOT call a page all-solid when a full-viewport beat sits outside its sections', () => {
    // The rule reads <section> elements. A page that builds one beat out of a
    // full-viewport <div> is plainly showing the film, and calling it hidden
    // would cost a repair turn to delete a background that is doing its job.
    const content = cinematicPage(
      [
        '      <div className="flex min-h-screen items-center justify-center px-6">',
        '        <p className="text-4xl">Nine hours on the mill.</p>',
        '      </div>',
        solidSection(1),
        solidSection(1),
        solidSection(1),
        solidSection(1),
      ].join('\n'),
    );

    expect(rulesOf(checkCinematicQuality(page(content)))).not.toContain('film-hidden');
  });

  it('does NOT fire on an all-opaque page that has no film behind it at all', () => {
    const content = [
      'export default function Page() {',
      '  return (',
      '    <main>',
      solidSection(1),
      solidSection(1),
      solidSection(1),
      solidSection(1),
      solidSection(1),
      '    </main>',
      '  );',
      '}',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });

  it('reads the section contract across component files the page imports', () => {
    const pageFile = [
      "import { ScrollVideoBackground } from '@/components/media';",
      "import { Chapters } from '@/components/sections/Chapters';",
      '',
      'export default function Page() {',
      '  return (',
      '    <ScrollVideoBackground src="/media/hero">',
      '      <Chapters />',
      '    </ScrollVideoBackground>',
      '  );',
      '}',
    ].join('\n');
    const chapters = [
      'export function Chapters() {',
      '  return (',
      '    <>',
      solidSection(1),
      solidSection(1),
      solidSection(1),
      solidSection(1),
      '    </>',
      '  );',
      '}',
    ].join('\n');

    const result = checkCinematicQuality(
      files(
        { path: 'app/page.tsx', content: pageFile },
        { path: 'components/sections/Chapters.tsx', content: chapters },
      ),
    );

    expect(rulesOf(result)).toContain('film-hidden');
  });
});

// ---------------------------------------------------------------------------
// boxed-hero
// ---------------------------------------------------------------------------

describe('boxed-hero', () => {
  it('flags a 3D composable framed as a card', () => {
    const content = [
      'export function Hero() {',
      '  return (',
      '    <Hero3D',
      '      scene="LuxuryPrism"',
      '      className="h-[70vh] rounded-2xl border border-border/40"',
      '    />',
      '  );',
      '}',
    ].join('\n');

    const result = checkCinematicQuality(files({ path: 'components/Hero.tsx', content }));

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ line: 3, rule: 'boxed-hero', severity: 'error' });
    expect(result.findings[0]?.snippet).toContain('framed as a card');
  });

  it('flags an explicit frame="card" on a story scene', () => {
    const content = '<Scene3DStory scene="RefractionGems" frame="card" steps={STEPS} />';

    const result = checkCinematicQuality(page(content));

    expect(rulesOf(result)).toEqual(['boxed-hero']);
    expect(result.findings[0]?.severity).toBe('warn');
  });

  it('does NOT flag ordinary cards, panels or images that are rounded and bordered', () => {
    // Marketing pages are made of these. The rule only ever reads the opening tag
    // of a 3D composable, so none of them are even visible to it.
    const content = [
      '<div className="rounded-2xl border border-border/40 bg-card p-6">',
      '  <Card className="rounded-xl border border-border/60">',
      '    <img src="/images/a.webp" className="rounded-lg border" alt="" />',
      '  </Card>',
      '  <figure className="rounded-3xl border border-white/10 p-8" />',
      '  <Hero3DShell className="rounded-xl border" />',
      '</div>',
    ].join('\n');

    const result = checkCinematicQuality(page(content));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT flag <Product3D>, whose frame IS the design', () => {
    // Product3D ships `rounded-2xl border border-border/40 bg-background`
    // internally and its docs say the object is meant to get a frame and real
    // surroundings. Telling the model to make it full-bleed contradicts the
    // component it was told to compose.
    const content = [
      '<Product3D',
      '  scene="DeviceShowcase"',
      '  className="rounded-2xl border border-border/40"',
      '  highlights={HIGHLIGHTS}',
      '/>',
    ].join('\n');

    const result = checkCinematicQuality(page(content));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT flag a composable carrying only a radius, or only a border', () => {
    // Neither alone is the failure: a bordered full-bleed strip and a
    // soft-cornered edge-to-edge canvas both still read as cinema.
    const content = [
      '<Hero3D scene="A" className="h-screen rounded-none" />',
      '<Hero3D scene="B" className="h-[80vh] rounded-2xl" />',
      '<Scene3DStory scene="C" className="border-y border-white/10" steps={STEPS} />',
      '<Product3D scene="D" className="h-[72vh]" />',
      '<Scene3DBackdrop scene="E" overlay="soft" />',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });

  it('does NOT flag the curated library, which owns the framing it ships', () => {
    const content = [
      'export function Scene3DStory(props: Scene3DStoryProps) {',
      '  return <div className="relative h-[46vh] w-full rounded-xl border border-border/40" />;',
      '}',
      '<Hero3D className="rounded-2xl border" />',
    ].join('\n');

    expect(
      checkCinematicQuality(files({ path: 'components/three/Scene3DStory.tsx', content })).ok,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// pacing
// ---------------------------------------------------------------------------

describe('pacing', () => {
  it('flags a single-stage pin far past the 400vh ceiling', () => {
    const content = '<ScrollVideoSection src="/media/process" height="900vh" heading="Every weld" />';

    const result = checkCinematicQuality(page(content));

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ rule: 'pacing', severity: 'error' });
    expect(result.findings[0]?.snippet).toContain('900vh');
  });

  it('flags a hand-written scroll track past the ceiling', () => {
    const content = '<div className="relative h-[600vh]"><div className="sticky top-0" /></div>';

    expect(rulesOf(checkCinematicQuality(page(content)))).toEqual(['pacing']);
  });

  it('flags a pin so short it reads as a glitch', () => {
    const content = '<StickyScrollSection height="120vh" steps={STEPS} />';

    const result = checkCinematicQuality(page(content));

    expect(result.findings[0]).toMatchObject({ rule: 'pacing', severity: 'warn' });
    expect(result.findings[0]?.snippet).toContain('120vh');
  });

  it('flags three pinned chapters stacked with no release between them', () => {
    const pinned = (id: string): string =>
      [
        `      <section id="${id}" className="relative">`,
        `        <ScrollVideoSection src="/media/${id}" heading="Chapter" />`,
        '      </section>',
      ].join('\n');
    const content = [
      'export default function Page() {',
      '  return (',
      '    <main>',
      pinned('a'),
      pinned('b'),
      pinned('c'),
      '    </main>',
      '  );',
      '}',
    ].join('\n');

    const result = checkCinematicQuality(page(content));
    const finding = result.findings.find((entry) => entry.snippet.includes('pinned chapters in a row'));

    expect(finding).toBeDefined();
    expect(finding?.rule).toBe('pacing');
  });

  it('does NOT flag a single pinned section at the default 300vh', () => {
    const content = [
      '<ScrollVideoSection src="/media/process" height="300vh" heading="Every weld, by hand" />',
      '<StickyScrollSection height="400vh" steps={STEPS} />',
      '<div className="h-[150vh]" />',
    ].join('\n');

    const result = checkCinematicQuality(page(content));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT flag <Scene3DStory height="500vh"> — the component\'s own rule of thumb', () => {
    // `Scene3DStory` documents `${(steps.length + 1) * 100}vh`, so a four-step
    // story IS 500vh. Flagging it hands the model an instruction that
    // contradicts the component it is being told to compose.
    const content = [
      '<Scene3DStory',
      '  scene="RefractionGems"',
      '  height="500vh"',
      '  steps={STORY_STEPS}',
      '  eyebrow="The making of it"',
      '/>',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });

  it('does NOT flag a run of min-h-screen sections or an ordinary tall hero', () => {
    // `min-h-screen` is one viewport; a run of them is the BREATHING ROOM
    // between chapters, which is the thing the pacing rule wants more of.
    const content = cinematicPage(
      [
        '      <section className="flex min-h-screen items-center px-6"><p>One.</p></section>',
        '      <section className="flex min-h-screen items-center px-6"><p>Two.</p></section>',
        '      <section className="flex min-h-screen items-center px-6"><p>Three.</p></section>',
        '      <section className="h-[80vh]"><p>Four.</p></section>',
        '      <section className="min-h-[420px] bg-background"><p>Five.</p></section>',
      ].join('\n'),
    );

    expect(rulesOf(checkCinematicQuality(page(content)))).not.toContain('pacing');
  });

  it('does NOT flag a pin that declares no height — every default is in band', () => {
    const content = [
      '<ScrollVideoSection src="/media/process" heading="Every weld, by hand" />',
      '<Scene3DStory scene="RefractionGems" steps={STORY_STEPS} />',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });

  it('does NOT flag two pinned chapters separated by an ordinary section', () => {
    const content = [
      'export default function Page() {',
      '  return (',
      '    <main>',
      '      <section className="relative"><ScrollVideoSection src="/media/a" /></section>',
      '      <section className="bg-background px-6 py-24"><p>A release viewport.</p></section>',
      '      <section className="relative"><StickyScrollSection steps={STEPS} /></section>',
      '    </main>',
      '  );',
      '}',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// motion-pileup
// ---------------------------------------------------------------------------

describe('motion-pileup', () => {
  it('flags four distinct motion primitives inside one section', () => {
    const content = [
      '<section className="bg-background px-6 py-24">',
      '  <KineticHeading as="h2" by="word">Everything at once</KineticHeading>',
      '  <Reveal direction="up"><p>A line.</p></Reveal>',
      '  <Marquee speed={48}><span>Logos</span></Marquee>',
      '  <AnimatedCounter value={503} suffix=" hp" />',
      '</section>',
    ].join('\n');

    const result = checkCinematicQuality(page(content));

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ rule: 'motion-pileup', severity: 'warn' });
    expect(result.findings[0]?.snippet).toContain('4 motion primitives');
  });

  it('does NOT count Reveal and RevealGroup as two different ideas', () => {
    const content = [
      '<section className="bg-background px-6 py-24">',
      '  <KineticHeading as="h2" by="word">One idea</KineticHeading>',
      '  <Reveal><p>A line.</p></Reveal>',
      '  <RevealGroup className="grid gap-6"><p>Another.</p></RevealGroup>',
      '  <ScrollProgress />',
      '</section>',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });

  it('does NOT count the 3D scene or the film — they are the substrate, not a primitive', () => {
    // Hero3D behind a KineticHeading, a Reveal and a MagneticButton is the most
    // ordinary composition the library has. Counting the scene made it a finding.
    const content = [
      '<section className="relative">',
      '  <Hero3D scene="LuxuryPrism" className="h-screen">',
      '    <KineticHeading as="h1" by="word">Machined from one billet</KineticHeading>',
      '    <Reveal delay={0.15}><p>Nine hours on the mill.</p></Reveal>',
      '    <MagneticButton>Reserve yours</MagneticButton>',
      '  </Hero3D>',
      '</section>',
    ].join('\n');

    const result = checkCinematicQuality(page(content));

    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('does NOT flag the same primitives spread one per section', () => {
    const content = [
      '<main>',
      '  <section className="relative"><KineticHeading as="h1">One</KineticHeading></section>',
      '  <section className="bg-background"><Marquee><span>Logos</span></Marquee></section>',
      '  <section className="relative"><AnimatedCounter value={503} /></section>',
      '  <section className="bg-background"><ParallaxLayer depth={0.2} /></section>',
      '  <section className="relative"><MagneticButton>Go</MagneticButton></section>',
      '</main>',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// convergence
// ---------------------------------------------------------------------------

describe('convergence', () => {
  const CONVERGED = (heading: string): string =>
    [
      '      <section className="bg-background px-6 py-24">',
      '        <Reveal direction="up" distance="sm">',
      '          <h2 className="text-3xl font-semibold">' + heading + '</h2>',
      '        </Reveal>',
      '      </section>',
    ].join('\n');

  it('flags three consecutive sections with one heading and reveal treatment', () => {
    const content = [
      'export default function Page() {',
      '  return (',
      '    <main>',
      CONVERGED('Design'),
      CONVERGED('Comfort'),
      CONVERGED('Technology'),
      '    </main>',
      '  );',
      '}',
    ].join('\n');

    const result = checkCinematicQuality(page(content));

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ rule: 'convergence', severity: 'warn' });
    expect(result.findings[0]?.snippet).toContain('3 consecutive sections');
  });

  it('does NOT flag two sections that happen to match', () => {
    const content = [
      '<main>',
      CONVERGED('Design'),
      CONVERGED('Comfort'),
      '  <section className="relative"><KineticHeading as="h2" by="word">Performance</KineticHeading></section>',
      '</main>',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });

  it('does NOT flag matching sections broken up by a different beat', () => {
    const content = [
      '<main>',
      CONVERGED('Design'),
      '  <section className="flex min-h-screen items-center"><p className="text-4xl">Nine hours.</p></section>',
      CONVERGED('Comfort'),
      '  <section className="flex min-h-screen items-center"><p className="text-4xl">One part.</p></section>',
      CONVERGED('Technology'),
      '</main>',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });

  it('does NOT flag repeated cards rendered by a map inside ONE section', () => {
    // Identical siblings inside a section are a grid, which is exactly what a
    // grid should look like. Adjacency between SECTIONS is the tell.
    const content = [
      '<section className="bg-background px-6 py-24">',
      '  <RevealGroup className="grid gap-6 md:grid-cols-3">',
      '    {FEATURES.map((feature) => (',
      '      <Reveal key={feature.title} direction="up" distance="sm">',
      '        <h3 className="text-lg font-semibold">{feature.title}</h3>',
      '      </Reveal>',
      '    ))}',
      '  </RevealGroup>',
      '</section>',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });

  it('does NOT flag sections that share a heading but differ in their reveal', () => {
    const content = [
      '<main>',
      '  <section className="bg-background"><Reveal direction="up"><h2 className="text-3xl">A</h2></Reveal></section>',
      '  <section className="bg-background"><Reveal direction="left"><h2 className="text-3xl">B</h2></Reveal></section>',
      '  <section className="bg-background"><Reveal delay={0.2}><h2 className="text-3xl">C</h2></Reveal></section>',
      '</main>',
    ].join('\n');

    expect(checkCinematicQuality(page(content)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Score
// ---------------------------------------------------------------------------

describe('the score', () => {
  it('is 100 on a clean page and reports every rule in the breakdown', () => {
    const result = checkCinematicQuality(page(CLEAN_PAGE));

    expect(result.score).toBe(100);
    expect(result.scoreBreakdown).toHaveLength(6);
    expect(result.scoreBreakdown.every((entry) => entry.lost === 0)).toBe(true);
    expect(result.scoreBreakdown.map((entry) => entry.weight)).toEqual(
      Object.values(CINEMATIC_RULE_WEIGHTS),
    );
  });

  it('charges a rule its full rubric weight exactly once, however often it fires', () => {
    const once = '<Hero3D scene="A" className="rounded-xl border border-border/40" />';
    const twice = [once, '<Scene3DStory scene="B" className="rounded-2xl border border-border/40" />'].join(
      '\n',
    );

    const single = checkCinematicQuality(page(once));
    const double = checkCinematicQuality(page(twice));

    expect(single.findings).toHaveLength(1);
    expect(double.findings).toHaveLength(2);
    expect(double.score).toBe(single.score);
    expect(single.score).toBe(Math.round((100 * (21 - CINEMATIC_RULE_WEIGHTS['boxed-hero'])) / 21));
  });

  it('falls toward zero as more of the rubric fails, and never below it', () => {
    const content = cinematicPage(
      [
        '      <Hero3D scene="A" className="rounded-xl border border-border/40" />',
        '      <ScrollVideoSection src="/media/x" height="900vh" />',
        solidSection(8),
        solidSection(8),
        solidSection(8),
        solidSection(8),
      ].join('\n'),
    );

    const result = checkCinematicQuality(page(content));

    expect(result.score).toBeLessThan(50);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.summary).toContain('rubric pts');
  });

  it('names the lost rules in the summary', () => {
    const result = checkCinematicQuality(
      page('<Hero3D scene="A" className="rounded-xl border border-border/40" />'),
    );

    expect(result.summary).toContain('boxed-hero −5');
    expect(result.summary).toContain('score 76/100');
  });
});

// ---------------------------------------------------------------------------
// formatCinematicFindings
// ---------------------------------------------------------------------------

describe('formatCinematicFindings', () => {
  it('builds an actionable instruction naming file, line, rule and the real components', () => {
    const content = cinematicPage(
      [
        '      <Hero3D scene="A" className="rounded-xl border border-border/40" />',
        solidSection(1),
        solidSection(1),
        solidSection(1),
        solidSection(1),
      ].join('\n'),
    );
    const instruction = formatCinematicFindings(checkCinematicQuality(page(content)));

    expect(instruction).toContain('app/page.tsx');
    expect(instruction).toContain('boxed-hero');
    expect(instruction).toContain('film-hidden');
    expect(instruction).toContain('Scene3DBackdrop');
    expect(instruction).toContain("frame=\"bleed\"");
    expect(instruction).toContain('ScrollVideoBackground');
    expect(instruction).toContain('bg-background/70 backdrop-blur');
    expect(instruction).toContain('How to fix each rule:');
  });

  it('teaches the copy-is-captions principle rather than just naming a number', () => {
    const content = cinematicPage([solidSection(8), solidSection(8), transparentSection(1)].join('\n'));
    const instruction = formatCinematicFindings(checkCinematicQuality(page(content)));

    expect(instruction).toContain('COPY IS CAPTIONS, NOT ESSAYS');
    expect(instruction).toContain('250 words');
  });

  it('tells the model not to delete the film to satisfy a rule', () => {
    const instruction = formatCinematicFindings(
      checkCinematicQuality(page('<Hero3D scene="A" className="rounded-xl border" />')),
    );

    expect(instruction).toContain('do not delete the film');
  });

  it('returns an empty string for a passing gate', () => {
    expect(formatCinematicFindings(checkCinematicQuality(page(CLEAN_PAGE)))).toBe('');
    expect(
      formatCinematicFindings({
        ok: true,
        findings: [],
        summary: 'clean',
        score: 100,
        scoreBreakdown: [],
      }),
    ).toBe('');
  });

  it('truncates a huge finding list and says how many were elided', () => {
    const content = Array.from(
      { length: 25 },
      (_, index) => `<Hero3D scene="S${index}" className="rounded-xl border border-border/40" />`,
    ).join('\n');
    const instruction = formatCinematicFindings(checkCinematicQuality(page(content)));

    expect(instruction).toContain('…and 5 more violation(s)');
  });

  it('caps the snippet so one minified line cannot blow up the repair prompt', () => {
    const content = `<Hero3D scene="${'a'.repeat(5000)}" className="rounded-xl border border-border/40" />`;
    const result = checkCinematicQuality(page(content));

    expect(result.findings[0]?.snippet.length).toBeLessThanOrEqual(160);
  });
});

// ---------------------------------------------------------------------------
// Scan mechanics
// ---------------------------------------------------------------------------

describe('scan mechanics', () => {
  it('caps the finding list instead of returning thousands', () => {
    const content = Array.from(
      { length: 120 },
      () => '<Hero3D scene="A" className="rounded-xl border border-border/40" />',
    ).join('\n');
    const result = checkCinematicQuality(page(content));

    expect(result.findings).toHaveLength(30);
    expect(result.summary).toContain('(capped)');
  });

  it('counts CRLF lines correctly and reports the path it was given', () => {
    const content = [
      'const a = 1;',
      'const b = 2;',
      '<Hero3D scene="A" className="rounded-xl border border-border/40" />',
    ].join('\r\n');

    const result = checkCinematicQuality(files({ path: 'app\\sections\\Hero.tsx', content }));

    expect(result.findings[0]?.line).toBe(3);
    expect(result.findings[0]?.file).toBe('app\\sections\\Hero.tsx');
  });

  it('is pure — same input, same output, and the input is never mutated', () => {
    const input = page(CLEAN_PAGE);
    const snapshot = JSON.stringify(input);

    const first = checkCinematicQuality(input);
    const second = checkCinematicQuality(input);

    expect(JSON.stringify(input)).toBe(snapshot);
    expect(second).toEqual(first);
  });

  it('survives malformed JSX without hanging or throwing', () => {
    for (const content of [
      '<section className="bg-background"',
      '<Hero3D scene="A" className="rounded-xl border',
      'const compare = a < b && c > d; const generic = useRef<HTMLDivElement>(null);',
      '{/* an unterminated comment with an apostrophe: don\'t',
      '',
    ]) {
      expect(() => checkCinematicQuality(page(content))).not.toThrow();
    }
  });
});
