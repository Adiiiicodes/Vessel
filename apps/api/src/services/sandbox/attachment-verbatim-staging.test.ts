// Feature A — verbatim use of attached images. The vision pre-pass only ever
// gives the codegen model a TRANSCRIPTION of an attached image (a regenerated
// approximation), which is wrong when the user says "use this exact logo".
// AttachmentService.stageAttachmentsIntoAssets (see attachment.service.test.ts)
// additionally stages the ORIGINAL bytes into a servable public/assets dir;
// these tests pin the two things pipeline.service.ts owns on top of that:
//   1. attachmentAssetTargetDir — the layout-aware directory picked per engine.
//   2. buildAstraPrompt's new prompt section pointing the model at those files,
//      coexisting with (not replacing) the existing reference-design section.

import { describe, it, expect } from 'vitest';
import { attachmentAssetTargetDir, buildAstraPrompt } from './pipeline.service.js';
import type { Engine } from './pipeline-launcher.js';

describe('attachmentAssetTargetDir', () => {
  const singleOutputDir = (): string => '/app';
  const dualOutputDir = (engine: Engine): string =>
    engine === 'dax' ? '/app/mobile-app' : '/app/website';

  it('picks public/attachments for a web (anton) engine, single-app layout', () => {
    expect(attachmentAssetTargetDir('anton', singleOutputDir)).toBe('/app/public/attachments');
  });

  it('picks assets/attachments for a mobile (dax) engine, single-app layout', () => {
    expect(attachmentAssetTargetDir('dax', singleOutputDir)).toBe('/app/assets/attachments');
  });

  it('is layout-aware — dual build nests under each engine\'s own sibling dir', () => {
    expect(attachmentAssetTargetDir('anton', dualOutputDir)).toBe(
      '/app/website/public/attachments',
    );
    expect(attachmentAssetTargetDir('dax', dualOutputDir)).toBe(
      '/app/mobile-app/assets/attachments',
    );
  });
});

describe('buildAstraPrompt verbatim asset section', () => {
  const base = 'build a bakery site and use my attached logo exactly as-is';

  it('adds nothing when there are no verbatim asset paths (inert by default)', () => {
    const without = buildAstraPrompt(base, {});
    expect(buildAstraPrompt(base, { verbatimAssetPaths: [] })).toBe(without);
    expect(buildAstraPrompt(base, { verbatimAssetPaths: undefined })).toBe(without);
    expect(without).not.toMatch(/Verbatim asset/);
  });

  it('lists the staged paths and tells the model not to regenerate them', () => {
    const p = buildAstraPrompt(base, {
      verbatimAssetPaths: ['/app/public/attachments/att-1.png'],
    });
    expect(p).toMatch(/Verbatim asset/);
    expect(p).toContain('/app/public/attachments/att-1.png');
    expect(p).toMatch(/do NOT regenerate, recreate, or substitute/);
  });

  it('lists every staged path for a dual build (web + mobile copies)', () => {
    const p = buildAstraPrompt(base, {
      verbatimAssetPaths: [
        '/app/website/public/attachments/att-1.png',
        '/app/mobile-app/assets/attachments/att-1.png',
      ],
    });
    expect(p).toContain('/app/website/public/attachments/att-1.png');
    expect(p).toContain('/app/mobile-app/assets/attachments/att-1.png');
  });

  it('coexists with the transcribed REFERENCE DESIGN section — both uses stated explicitly', () => {
    const p = buildAstraPrompt(base, {
      imageSpec: 'a minimal bakery hero with a centered logo',
      verbatimAssetPaths: ['/app/public/attachments/att-1.png'],
    });
    expect(p).toMatch(/REFERENCE DESIGN/);
    expect(p).toMatch(/Verbatim asset/);
    // Both blocks must be present — neither one displaces the other.
    expect(p).toContain('a minimal bakery hero with a centered logo');
    expect(p).toContain('/app/public/attachments/att-1.png');
  });

  it('coexists with the raw attachmentPaths (no imageSpec) fallback section too', () => {
    const p = buildAstraPrompt(base, {
      attachmentPaths: ['/app/.attachments/att-1.png'],
      verbatimAssetPaths: ['/app/public/attachments/att-1.png'],
    });
    expect(p).toMatch(/visual reference/);
    expect(p).toMatch(/Verbatim asset/);
  });

  it('still carries the scaffold and user prompt', () => {
    const p = buildAstraPrompt(base, {
      scaffold: 'web',
      verbatimAssetPaths: ['/app/public/attachments/att-1.png'],
    });
    expect(p).toContain(base);
  });
});
