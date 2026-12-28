// A tiny docs bundle on disk (MANIFEST.json + markdown) for the docs_search tests.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILES: Record<string, { library: string; text: string }> = {
  'next/02-app/routing.md': {
    library: 'next',
    text: '# Routing\n\nThe app router maps folders to routes.\n\n## generateStaticParams\n\nUse generateStaticParams to pre-render dynamic segments at build time.\n\n## Layouts\n\nA layout wraps its children. It mentions generateStaticParams once in passing.\n',
  },
  'next/02-app/data.md': { library: 'next', text: '# Data fetching\n\nFetch data in server components with fetch. Cache with revalidate.\n\n## Revalidating\n\nSet revalidate on the fetch options.\n' },
  'zod/README.md': { library: 'zod', text: '# Zod\n\nSchemas validate data.\n\n## z.object\n\nUse z.object to describe a shape; parse throws, safeParse returns a result.\n\n```ts\n# not a heading inside a fence\n```\n' },
};

export function makeDocsBundle(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-docs-'));
  for (const [file, { text }] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  const manifest = {
    schema: 1,
    libraries: [
      { id: 'next', name: 'Next.js', version: '14.2.15', licence: 'MIT' },
      { id: 'zod', name: 'Zod', version: '3.23.8', licence: 'MIT' },
    ],
    files: Object.entries(FILES).map(([file, f]) => ({ path: file, bytes: f.text.length, library: f.library, source: `fixture:${file}`, licence: 'MIT' })),
  };
  writeFileSync(path.join(dir, 'MANIFEST.json'), JSON.stringify(manifest));
  return dir;
}
