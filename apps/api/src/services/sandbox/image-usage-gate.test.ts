// The check that catches "was handed six real photos, shipped CSS gradients".
//
// Balanced against the opposite failure throughout, exactly like the wiring
// gate: firing on a build that legitimately has no photography costs a repair
// turn against a page that was correct, which is worse than missing one. So the
// bar is the combination with no legitimate reading — photos supplied AND no
// image element authored AND not one supplied URL referenced — and everything
// else returns null.
//
// The reference case throughout is generation 2b6bc443 (a restaurant site): six
// Unsplash photos sourced and injected into the build prompt, zero image
// elements shipped, and the ONLY `<img>` anywhere in the artifact sitting inside
// the untouched template file `components/media/ScrollVideoFrames.tsx`. That last
// detail is why the byte-identity exclusion and the vendored-dir prune both
// exist, and it is asserted below.

import { describe, it, expect } from 'vitest';
import {
  VENDORED_COMPONENT_DIRS,
  buildImageUsageProbe,
  imageUsageFinding,
  parseImageUsageProbe,
  shouldCheckImageUsage,
} from './image-usage-gate.js';

const probeOutput = (opts: { authored?: number; refs?: number; done?: boolean }): string =>
  [
    `AUTHORED_IMG=${opts.authored ?? 0}`,
    `REMOTE_REFS=${opts.refs ?? 0}`,
    ...(opts.done === false ? [] : ['IMG_DONE']),
  ].join('\n');

describe('shouldCheckImageUsage', () => {
  const base = {
    partial: false,
    freshWorkspace: true,
    template: 'web-experience',
    assetCount: 6,
  };

  it('checks a fresh web workspace that actually got photos', () => {
    expect(shouldCheckImageUsage(base)).toBe(true);
  });

  it('never fires when no photos were sourced', () => {
    // The functional-app case: planImageQueries returns [] for a dashboard or an
    // admin tool, so demanding a photograph would be demanding a defect.
    expect(shouldCheckImageUsage({ ...base, assetCount: 0 })).toBe(false);
  });

  it('never fires on a refinement', () => {
    // A refinement that adjusts copy without touching imagery is doing what was
    // asked; the workspace was not staged from a template this run.
    expect(shouldCheckImageUsage({ ...base, freshWorkspace: false })).toBe(false);
  });

  it('never fires on an extend/import root', () => {
    expect(shouldCheckImageUsage({ ...base, partial: true })).toBe(false);
  });

  it('never fires without a known template to diff against', () => {
    expect(shouldCheckImageUsage({ ...base, template: undefined })).toBe(false);
  });
});

describe('buildImageUsageProbe', () => {
  const cmd = buildImageUsageProbe('/app', '/opt/resources/templates/web-experience', 'images.unsplash.com');

  it('excludes files byte-identical to the template', () => {
    // THE reason this gate did not already exist as a naive grep: the restaurant
    // artifact's only `<img>` was the untouched template file
    // components/media/ScrollVideoFrames.tsx, which a naive grep counts as "this
    // build has an image".
    expect(cmd).toContain('cmp -s "$f"');
    expect(cmd).toContain('/opt/resources/templates/web-experience');
  });

  it('prunes every vendored component library directory', () => {
    for (const dir of VENDORED_COMPONENT_DIRS) {
      expect(cmd).toContain(`-path "components/${dir}" -prune`);
    }
  });

  it('requires a delimiter after the tag name so <ImageResponse> is not an image', () => {
    // next/og's ImageResponse renders no photograph; counting it would let an
    // opengraph-image.tsx file pass the gate for a page with no pictures.
    expect(cmd).toContain('<Image[[:space:]/>]');
    expect(cmd).toContain('<img[[:space:]/>]');
  });

  it('matches the host as a fixed string, never as a pattern', () => {
    expect(cmd).toContain('grep -rlF "images.unsplash.com"');
  });

  it('looks for supplied URLs in content/ as well as app/ and components/', () => {
    // The admin-panel contract puts image URLs in content/site.json as fields,
    // which is a legitimate place for a photo to live.
    expect(cmd).toContain('app components content');
  });

  it('reads the filename list with `while IFS= read -r` so a space cannot corrupt it', () => {
    expect(cmd).toContain('while IFS= read -r f');
  });

  it('always terminates with a marker so a half-run exec is detectable', () => {
    // Every early-exit branch prints IMG_DONE, otherwise a container that died
    // mid-probe would parse as a workspace full of images.
    const branches = cmd.split('IMG_DONE');
    expect(branches.length - 1).toBeGreaterThanOrEqual(3);
    expect(cmd).toContain('IMG_NO_WORKDIR');
    expect(cmd).toContain('IMG_NO_TEMPLATE');
  });

  it('quotes the workspace, template and host it was given', () => {
    const odd = buildImageUsageProbe('/app/web site', '/tpl/x', 'cdn.example.com');
    expect(odd).toContain('cd "/app/web site"');
    expect(odd).toContain('"cdn.example.com"');
  });
});

describe('parseImageUsageProbe', () => {
  it('reads both counters back', () => {
    expect(parseImageUsageProbe(probeOutput({ authored: 4, refs: 2 }))).toEqual({
      inconclusive: false,
      authoredImageFiles: 4,
      remoteRefFiles: 2,
    });
  });

  it('is inconclusive without the terminator', () => {
    // A truncated exec must never read as "this build has images".
    expect(parseImageUsageProbe(probeOutput({ authored: 3, done: false })).inconclusive).toBe(true);
  });

  it('is inconclusive when a counter is missing', () => {
    expect(parseImageUsageProbe('AUTHORED_IMG=0\nIMG_DONE').inconclusive).toBe(true);
  });

  it('is inconclusive for an early-exit branch', () => {
    expect(parseImageUsageProbe('IMG_NO_WORKDIR\nIMG_DONE').inconclusive).toBe(true);
    expect(parseImageUsageProbe('IMG_NO_TEMPLATE\nIMG_DONE').inconclusive).toBe(true);
  });

  it('is inconclusive for empty or garbage output', () => {
    expect(parseImageUsageProbe('').inconclusive).toBe(true);
    expect(parseImageUsageProbe('bash: cmp: not found').inconclusive).toBe(true);
  });
});

describe('imageUsageFinding', () => {
  it('fires on the restaurant case: photos supplied, nothing rendered', () => {
    const finding = imageUsageFinding(parseImageUsageProbe(probeOutput({ authored: 0, refs: 0 })), 6);
    expect(finding).not.toBeNull();
    expect(finding!.stage).toBe('images');
    expect(finding!.message).toContain('6 real');
    // The message has to name WHERE the photos belong, or the repair turn adds
    // one decorative image and calls it done.
    expect(finding!.message).toContain('hero/showcase');
    expect(finding!.message).toContain('menu, product or gallery cards');
  });

  it('stays silent when the build authored an image element', () => {
    expect(imageUsageFinding(parseImageUsageProbe(probeOutput({ authored: 1, refs: 0 })), 6)).toBeNull();
  });

  it('stays silent when a supplied URL is referenced anywhere', () => {
    // e.g. the URL lives in content/site.json and a component reads it from
    // there — an image the grep for `<img` in .tsx would not see.
    expect(imageUsageFinding(parseImageUsageProbe(probeOutput({ authored: 0, refs: 1 })), 6)).toBeNull();
  });

  it('stays silent when no photos were supplied', () => {
    expect(imageUsageFinding(parseImageUsageProbe(probeOutput({ authored: 0, refs: 0 })), 0)).toBeNull();
  });

  it('stays silent on an inconclusive probe', () => {
    // A probe that could not run must not manufacture a repair turn.
    expect(imageUsageFinding(parseImageUsageProbe('IMG_NO_WORKDIR\nIMG_DONE'), 6)).toBeNull();
  });
});
