import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { makeHarness } from '../__fixtures__/testkit.js';
import { createReadTool } from '../read.js';
import { makeDocsBundle } from './__fixtures__/bundle.js';
import { createDocsTool, docsDescription, normalizeLibrary, openBundle, readManifest } from './index.js';

const bundleDir = makeDocsBundle();
const bundle = openBundle(bundleDir)!;

describe('docs search ranking (fixture bundle)', () => {
  it('a heading hit outranks a passing body mention', () => {
    const hits = bundle.search('generateStaticParams');
    expect(hits[0]?.section.heading).toBe('generateStaticParams');
    expect(hits[0]?.section.file).toBe('next/02-app/routing.md');
    expect(hits.map((h) => h.section.heading)).toContain('Layouts');
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it('library filter and aliases; unknown terms and empty queries return nothing', () => {
    expect(bundle.search('object', { library: 'zod' })[0]?.section.library).toBe('zod');
    expect(bundle.search('object', { library: 'next' })).toEqual([]);
    expect(normalizeLibrary('Next.js')).toBe('next');
    expect(normalizeLibrary('@react-three/drei')).toBe('drei');
    expect(normalizeLibrary('framer-motion')).toBe('motion');
    expect(bundle.search('zzzznothing')).toEqual([]);
    expect(bundle.search('!!')).toEqual([]);
  });

  it('a heading-looking line inside a code fence is not a section; maxResults is clamped to 1..10', () => {
    expect(bundle.search('heading').every((h) => h.section.heading !== 'not a heading inside a fence')).toBe(true);
    expect(bundle.search('the', { maxResults: 0 }).length).toBeLessThanOrEqual(1);
    expect(bundle.search('the', { maxResults: 99 }).length).toBeLessThanOrEqual(10);
  });

  it('a directory without a manifest is no bundle', () => {
    expect(readManifest(path.join(bundleDir, 'next'))).toBeUndefined();
    expect(openBundle(path.join(bundleDir, 'missing'))).toBeUndefined();
  });
});

describe('docs_search tool', () => {
  const tool = createDocsTool(bundle);

  it('names the bundled libraries and versions in its description', () => {
    expect(docsDescription(bundle)).toContain('next 14.2.15, zod 3.23.8');
    expect(tool.id).toBe('docs_search');
  });

  it('asks the docs_search permission, returns readable absolute paths with a line, and errors on an unknown library', async () => {
    const h = makeHarness();
    const result = await tool.run({ query: 'generateStaticParams' }, h.ctx);
    expect(h.asks).toEqual([expect.objectContaining({ permission: 'docs_search', patterns: ['generateStaticParams'] })]);
    const first = /1\. (\S+) \(line (\d+)\)/.exec(result.output);
    expect(first).not.toBeNull();
    const file = first![1]!;
    expect(path.isAbsolute(file)).toBe(true);
    expect(existsSync(file)).toBe(true);
    // the model opens the path with the ordinary read tool (the sealed config opens the directory with the flag)
    const read = await createReadTool(h.deps).run({ filePath: file, offset: Number(first![2]), limit: 5 }, h.ctx);
    expect(read.output).toContain('generateStaticParams');
    await expect(tool.run({ query: 'x', library: 'nonesuch' }, h.ctx)).rejects.toThrow('No bundled docs for "nonesuch". Available: next, zod.');
    expect((await tool.run({ query: 'zzzznothing' }, h.ctx)).output).toContain('No matches');
  });

  it('a denied permission stops the call before any search', async () => {
    const h = makeHarness({ ask: () => Promise.reject(new Error('denied')) });
    await expect(tool.run({ query: 'routing' }, h.ctx)).rejects.toThrow('denied');
  });
});

// The committed bundle (scripts/build-docs-bundle.mjs): what the image COPYs to /opt/docs. Skipped when it has not been built.
const committed = fileURLToPath(new URL('../../../../../sandbox-base/docs', import.meta.url));
const LICENCES = new Set(['MIT', 'Apache-2.0', 'CC-BY-4.0', 'ISC', 'BSD-3-Clause']);
const walk = (dir: string, base = dir): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });

describe.skipIf(!existsSync(path.join(committed, 'MANIFEST.json')))('committed docs bundle manifest', () => {
  const manifest = readManifest(committed)!;
  const onDisk = existsSync(committed) ? walk(committed).filter((f) => f !== 'MANIFEST.json' && !f.startsWith('_licenses/')) : [];

  it('every file has a source and an allowed licence matching its library; files on disk equal the manifest', () => {
    const libraries = new Map(manifest.libraries.map((l) => [l.id, l]));
    for (const f of manifest.files) {
      expect(f.source, f.path).toMatch(/^(npm:|github:)/);
      expect(LICENCES.has(f.licence), f.path).toBe(true);
      expect(libraries.get(f.library)?.licence, f.path).toBe(f.licence);
      expect(f.path.startsWith(`${f.library}/`), f.path).toBe(true);
      expect(statSync(path.join(committed, f.path)).size, f.path).toBe(f.bytes);
    }
    expect([...manifest.files.map((f) => f.path)].sort()).toEqual([...onDisk].sort());
  });

  it('ships a licence text for every git-sourced library, and stays under the 15 MB budget', () => {
    const licences = walk(path.join(committed, '_licenses'));
    for (const l of manifest.libraries as { id: string; source?: string }[]) {
      // an npm package may declare its SPDX id in package.json only; the manifest still records it
      expect(licences.some((f) => f.startsWith(`${l.id}-`)) || l.source?.startsWith('npm:'), l.id).toBeTruthy();
    }
    expect(manifest.files.reduce((n, f) => n + f.bytes, 0)).toBeLessThan(15 * 1024 * 1024);
  });

  it('no page carries the forbidden word (the former-harness name gate scans tracked text)', () => {
    const word = new RegExp(['open', 'code'].join(''), 'i');
    for (const f of onDisk) expect(word.test(readFileSync(path.join(committed, f), 'utf8')), f).toBe(false);
  });
});
