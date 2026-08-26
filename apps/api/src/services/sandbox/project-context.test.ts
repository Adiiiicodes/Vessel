// The workspace primer a cold refinement gets instead of re-reading the tree.
// The properties that matter: it must be deterministic, bounded, and it must
// never assert something it did not actually observe.

import { describe, it, expect, vi } from 'vitest';
import {
  collectProjectContext,
  renderProjectContext,
  buildProjectContextPrimer,
  PRIMER_MAX_CHARS,
  type ProjectContextDigest,
} from './project-context.js';

const SEP = '@@ASTRA@@';

/** A realistic digest-script stdout. */
function stdout(parts: Partial<Record<string, string>>): string {
  return [
    `${SEP}routes\n${parts['routes'] ?? ''}`,
    `${SEP}components\n${parts['components'] ?? ''}`,
    `${SEP}tables\n${parts['tables'] ?? ''}`,
    `${SEP}deps\n${parts['deps'] ?? ''}`,
    `${SEP}motion\n${parts['motion'] ?? ''}`,
    `${SEP}brief\n${parts['brief'] ?? ''}`,
  ].join('\n');
}

function digest(over: Partial<ProjectContextDigest> = {}): ProjectContextDigest {
  return {
    routes: [],
    components: [],
    tables: [],
    deps: [],
    motionLevel: null,
    brief: null,
    ...over,
  };
}

describe('collectProjectContext', () => {
  it('turns App Router file paths into the URLs they serve', async () => {
    const d = await collectProjectContext({
      workDir: '/app',
      exec: async () =>
        stdout({
          routes: [
            'app/page.tsx',
            'app/about/page.tsx',
            'app/(marketing)/pricing/page.tsx',
            'app/api/contact/route.ts',
            'app/layout.tsx',
          ].join('\n'),
        }),
    });
    // Route groups are URL-invisible, and a layout is not a route at all.
    expect(d?.routes).toEqual(['/', '/about', '/pricing', '/api/contact (API)']);
  });

  it('parses every section of a populated workspace', async () => {
    const d = await collectProjectContext({
      workDir: '/app',
      exec: async () =>
        stdout({
          components: 'fn Hero\nconst NAV_LINKS',
          tables: 'submissions\nusers',
          deps: 'next\nreact',
          motion: '3d',
          brief: 'A clinic booking site.',
        }),
    });
    expect(d?.components).toEqual(['fn Hero', 'const NAV_LINKS']);
    expect(d?.tables).toEqual(['submissions', 'users']);
    expect(d?.deps).toEqual(['next', 'react']);
    expect(d?.motionLevel).toBe('3d');
    expect(d?.brief).toBe('A clinic booking site.');
  });

  it('returns null when the workspace produced no digest at all', async () => {
    // No markers means the script never ran (wrong dir, dead container). A null
    // here makes the caller omit the primer, which is the old behaviour.
    const d = await collectProjectContext({ workDir: '/app', exec: async () => '' });
    expect(d).toBeNull();
  });

  it('returns null rather than throwing when the exec fails', async () => {
    const d = await collectProjectContext({
      workDir: '/app',
      exec: vi.fn().mockRejectedValue(new Error('container gone')),
    });
    expect(d).toBeNull();
  });

  it('reads a partial digest, because one failed grep must not lose the rest', async () => {
    const d = await collectProjectContext({
      workDir: '/app',
      exec: async () => `${SEP}routes\napp/page.tsx\n${SEP}components\n`,
    });
    expect(d?.routes).toEqual(['/']);
    expect(d?.components).toEqual([]);
  });
});

describe('renderProjectContext', () => {
  it('renders nothing when there is nothing observed', () => {
    // A heading with no content reads to the model as an assertion that the
    // project genuinely has no routes and no components — worse than silence.
    expect(renderProjectContext(digest())).toBe('');
  });

  it('tells the model not to explore', () => {
    const out = renderProjectContext(digest({ routes: ['/'] }));
    expect(out).toMatch(/do NOT list the tree/i);
    expect(out).toMatch(/do NOT open files to find out what is here/i);
  });

  it('names the absence of a database, because that absence changes behaviour', () => {
    // A form wired to a table that does not exist is the most common
    // "looks done, does nothing" defect. Silence here is what allows it.
    const out = renderProjectContext(digest({ routes: ['/'] }));
    expect(out).toMatch(/No database tables are declared/i);
    expect(out).toMatch(/say so in your reply rather than silently wiring a form to nothing/i);
  });

  it('lists tables instead of the warning when the project has them', () => {
    const out = renderProjectContext(digest({ tables: ['submissions'] }));
    expect(out).toContain('- submissions');
    expect(out).not.toMatch(/No database tables are declared/i);
  });

  it('states that the dependency list is final, because the sandbox is offline', () => {
    const out = renderProjectContext(digest({ deps: ['next', 'three'] }));
    expect(out).toMatch(/offline/i);
    expect(out).toContain('next, three');
  });

  it('truncates a huge workspace instead of eating the context window', () => {
    const out = renderProjectContext(
      digest({ components: Array.from({ length: 5000 }, (_, i) => `fn Component${i}`) }),
    );
    expect(out.length).toBeLessThanOrEqual(PRIMER_MAX_CHARS + 32);
    expect(out).toMatch(/index truncated/);
  });
});

describe('buildProjectContextPrimer', () => {
  it('returns an empty string when the workspace could not be read', async () => {
    const out = await buildProjectContextPrimer({ workDir: '/app', exec: async () => '' });
    expect(out).toBe('');
  });

  it('scopes the digest to the workspace it was given', async () => {
    const calls: string[] = [];
    await buildProjectContextPrimer({
      workDir: '/app/website',
      exec: async (cmd: string) => {
        calls.push(cmd);
        return stdout({ routes: 'app/page.tsx' });
      },
    });
    expect(calls[0]).toContain('"/app/website"');
  });
});
