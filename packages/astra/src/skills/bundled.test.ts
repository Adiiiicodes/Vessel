import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../tools/__fixtures__/testkit.js';
import { SkillCatalog } from './index.js';

// The skills baked into sandbox-base (`/opt/resources/skills`). Both harnesses must list all of them: the old one
// only after a lenient retry and only for the first directory instance after boot (06-parity-report "Skills list").
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../sandbox/skills');
const EXPECTED = 27; // bump when a skill is added or removed

const catalog = SkillCatalog.discover({ directory: ROOT, worktree: ROOT, home: makeTempDir('astra-home-'), paths: [ROOT] });

describe('bundled sandbox-base skills', () => {
  it('discovers every SKILL.md, none dropped', () => {
    expect(catalog.errors).toEqual([]);
    expect(catalog.all()).toHaveLength(EXPECTED);
    expect(catalog.dirs()).toHaveLength(EXPECTED);
  });

  it.each(catalog.dirs())('%s parses as strict YAML with a name matching its directory and a description', (dir) => {
    const data = matter(readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), {}).data as { name?: unknown; description?: string };
    expect(data.name).toBe(path.basename(dir));
    expect(typeof data.description).toBe('string');
    expect(data.description?.length).toBeGreaterThan(0);
  });
});
