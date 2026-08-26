// Every web template must allow-list the image host the platform hotlinks from.
//
// ── THE DEFECT THIS GUARDS ───────────────────────────────────────────────────
// Real photos are sourced host-side (src/services/images/) and their URLs are
// injected into the build prompt as REQUIRED assets — see renderImageAssetsPrompt.
// The prompt offers two spellings, a plain `<img>` and `next/image`. The second
// one only works if the host is in `images.remotePatterns`: without the entry
// Next throws at runtime with "hostname images.unsplash.com is not configured
// under images in your next.config.js" and the page carrying the photo 500s.
//
// Not one of the four web templates had that entry. It did not bite while the
// images block was advisory and the model shipped no photographs at all (see
// image-usage-gate.ts) — but making photos a checked requirement raises the odds
// a build reaches for the framework's own component, so it would have started
// biting exactly as the images started landing. A build must not be able to
// break itself by choosing the more idiomatic of two spellings we offered it.
//
// The templates are STATIC files baked into the sandbox image, so these are
// content assertions over the real template directory — not a live boot.

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMPLATES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'sandbox-base',
  'resources',
  'templates',
);

/** The host renderImageAssetsPrompt hands out URLs on. */
const IMAGE_HOST = 'images.unsplash.com';

/** Every template that ships a Next.js config, i.e. every web template. */
const WEB_TEMPLATES = ['web-blank', 'web-crud-db', 'web-dashboard', 'web-experience'] as const;

describe('web template next.config.mjs', () => {
  for (const template of WEB_TEMPLATES) {
    describe(template, () => {
      const configPath = join(TEMPLATES_DIR, template, 'next.config.mjs');

      it('exists', () => {
        expect(existsSync(configPath)).toBe(true);
      });

      it(`allow-lists ${IMAGE_HOST} so next/image renders a sourced photo`, () => {
        const src = readFileSync(configPath, 'utf8');
        expect(src).toContain('remotePatterns');
        expect(src).toContain(IMAGE_HOST);
      });

      it('still loads as a module and exports a config object', async () => {
        // A hand-edited config that does not parse takes EVERY route down, which
        // is a far worse outcome than the missing allow-list it was added for.
        const mod = (await import(/* @vite-ignore */ `file://${configPath.replace(/\\/g, '/')}`)) as {
          default?: { images?: { remotePatterns?: Array<{ hostname?: string }> } };
        };
        const cfg = mod.default;
        expect(cfg).toBeTruthy();
        const hosts = (cfg?.images?.remotePatterns ?? []).map((p) => p.hostname);
        expect(hosts).toContain(IMAGE_HOST);
      });
    });
  }
});
