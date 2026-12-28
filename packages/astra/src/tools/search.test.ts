import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findRg, makeHarness } from './__fixtures__/testkit.js';
import { createGlobTool } from './glob.js';
import { createGrepTool } from './grep.js';
import { ripgrepFind } from './ripgrep.js';

const rg = findRg();
const searching = rg ? describe : describe.skip;
// ripgrep is a system binary in the sandbox image; set ASTRA_TEST_RG to run these on a machine without it on PATH
if (!rg) console.warn('search tests skipped: ripgrep (rg) not found on PATH and ASTRA_TEST_RG is not set'); // eslint-disable-line no-console

searching('glob tool', () => {
  const setup = async (): Promise<ReturnType<typeof makeHarness>> => {
    const h = makeHarness();
    await mkdir(path.join(h.dir, 'src', 'deep'), { recursive: true });
    await mkdir(path.join(h.dir, '.git'), { recursive: true });
    await writeFile(path.join(h.dir, 'a.txt'), '');
    await writeFile(path.join(h.dir, 'src', 'b.ts'), '');
    await writeFile(path.join(h.dir, 'src', 'deep', 'c.ts'), '');
    await writeFile(path.join(h.dir, '.hidden.ts'), '');
    await writeFile(path.join(h.dir, '.git', 'config.ts'), '');
    return h;
  };

  it('lists absolute paths and skips .git (an explicit glob still matches dotfiles)', async () => {
    const h = await setup();
    const result = await createGlobTool(h.deps).run({ pattern: '**/*.ts' }, h.ctx);
    const files = result.output.split('\n').sort();
    expect(files).toEqual([path.join(h.dir, '.hidden.ts'), path.join(h.dir, 'src', 'b.ts'), path.join(h.dir, 'src', 'deep', 'c.ts')].sort());
    expect(result.metadata).toEqual({ count: 3, truncated: false });
    expect(result.title).toBe('');
    expect(h.asks).toEqual([
      { permission: 'glob', patterns: ['**/*.ts'], always: ['*'], metadata: { pattern: '**/*.ts', path: undefined } },
    ]);
  });

  it('searches below a given path and titles with the relative directory', async () => {
    const h = await setup();
    const result = await createGlobTool(h.deps).run({ pattern: '*.ts', path: 'src' }, h.ctx);
    // an unanchored glob matches at any depth below the search path
    expect(result.output.split(String.fromCharCode(10)).sort()).toEqual([path.join(h.dir, 'src', 'b.ts'), path.join(h.dir, 'src', 'deep', 'c.ts')].sort());
    expect(result.title).toBe('src');
  });

  it('says No files found', async () => {
    const h = await setup();
    const result = await createGlobTool(h.deps).run({ pattern: '*.nothing' }, h.ctx);
    expect(result.output).toBe('No files found');
    expect(result.metadata).toEqual({ count: 0, truncated: false });
  });

  it('rejects a file as the search path', async () => {
    const h = await setup();
    await expect(createGlobTool(h.deps).run({ pattern: '*', path: 'a.txt' }, h.ctx)).rejects.toThrow(
      `glob path must be a directory: ${path.join(h.dir, 'a.txt')}`,
    );
  });

  it('caps at 100 results with the truncation note', async () => {
    const h = makeHarness();
    for (let i = 0; i < 130; i++) await writeFile(path.join(h.dir, `f${i}.txt`), '');
    const result = await createGlobTool(h.deps).run({ pattern: '*.txt' }, h.ctx);
    const lines = result.output.split('\n');
    expect(lines).toHaveLength(102);
    expect(lines.at(-1)).toBe(
      '(Results are truncated: showing first 100 results. Consider using a more specific path or pattern.)',
    );
    expect(lines.at(-2)).toBe('');
    expect(result.metadata).toEqual({ count: 100, truncated: true });
  });

  it('asks external_directory for a directory outside the instance', async () => {
    const h = makeHarness();
    const other = makeHarness();
    await createGlobTool(h.deps).run({ pattern: '*', path: other.dir }, h.ctx);
    expect(h.asks.map((a) => a.permission)).toEqual(['glob', 'external_directory']);
    expect(h.asks[1]?.patterns).toEqual([path.join(other.dir, '*').replaceAll('\\', '/')]);
  });
});

searching('grep tool', () => {
  const setup = async (): Promise<ReturnType<typeof makeHarness>> => {
    const h = makeHarness();
    await mkdir(path.join(h.dir, 'src'), { recursive: true });
    await mkdir(path.join(h.dir, '.git'), { recursive: true });
    await writeFile(path.join(h.dir, 'a.txt'), 'alpha\nneedle one\nomega\n');
    await writeFile(path.join(h.dir, 'src', 'b.ts'), 'const needle = 2;\nother\nneedle again');
    await writeFile(path.join(h.dir, '.hidden'), 'needle in hidden');
    await writeFile(path.join(h.dir, '.git', 'x'), 'needle in git');
    return h;
  };

  it('formats matches grouped by file with line numbers', async () => {
    const h = await setup();
    const result = await createGrepTool(h.deps).run({ pattern: 'needle', include: '*.ts' }, h.ctx);
    const file = path.join(h.dir, 'src', 'b.ts');
    // rg reports the line terminator for every line that has one, so a blank line follows such matches
    expect(result.output).toBe(`Found 2 matches\n${file}:\n  Line 1: const needle = 2;\n\n  Line 3: needle again`);
    expect(result.title).toBe('needle');
    expect(result.metadata).toEqual({ matches: 2, truncated: false });
    expect(h.asks[0]).toMatchObject({ permission: 'grep', patterns: ['needle'], always: ['*'] });
  });

  it('searches hidden files but never .git', async () => {
    const h = await setup();
    const result = await createGrepTool(h.deps).run({ pattern: 'needle' }, h.ctx);
    expect(result.output).toContain(path.join(h.dir, '.hidden') + ':');
    expect(result.output).not.toContain('needle in git');
    expect(result.output.startsWith('Found 4 matches\n')).toBe(true);
  });

  it('returns "No files found" with zero matches', async () => {
    const h = await setup();
    const result = await createGrepTool(h.deps).run({ pattern: 'zzzzqq' }, h.ctx);
    expect(result.output).toBe('No files found');
    expect(result.metadata).toEqual({ matches: 0, truncated: false });
    expect(result.title).toBe('zzzzqq');
  });

  it('a file path searches the whole directory that contains it', async () => {
    const h = await setup();
    const result = await createGrepTool(h.deps).run({ pattern: 'omega', path: path.join(h.dir, 'src', 'b.ts') }, h.ctx);
    // omega lives in ../a.txt, outside src: not found; searching src only
    expect(result.output).toBe('No files found');
    const wide = await createGrepTool(h.deps).run({ pattern: 'omega', path: path.join(h.dir, 'a.txt') }, h.ctx);
    expect(wide.output).toContain('Line 3: omega');
  });

  it('reports an invalid regex with the ripgrep message', async () => {
    const h = await setup();
    await expect(createGrepTool(h.deps).run({ pattern: '(unclosed' }, h.ctx)).rejects.toThrow(/regex parse error/);
  });

  it('requires a pattern', async () => {
    const h = await setup();
    await expect(createGrepTool(h.deps).run({ pattern: '' }, h.ctx)).rejects.toThrow('pattern is required');
  });

  it('caps at 100 matches and says more are available', async () => {
    const h = makeHarness();
    await writeFile(path.join(h.dir, 'many.txt'), Array.from({ length: 150 }, () => 'hit').join('\n'));
    const result = await createGrepTool(h.deps).run({ pattern: 'hit' }, h.ctx);
    const lines = result.output.split('\n');
    expect(lines[0]).toBe('Found 100 matches (more matches available)');
    expect(lines.at(-1)).toBe('(Results truncated. Consider using a more specific path or pattern.)');
    expect(result.metadata).toEqual({ matches: 100, truncated: true });
  });

  it('keeps the line terminator rg reports for lines that have one (a blank line follows such matches)', async () => {
    const h = makeHarness();
    await writeFile(path.join(h.dir, 't.txt'), 'target\nnext\n');
    const result = await createGrepTool(h.deps).run({ pattern: 'target' }, h.ctx);
    expect(result.output).toBe(`Found 1 matches\n${path.join(h.dir, 't.txt')}:\n  Line 1: target\n`);
  });
});

searching('ripgrepFind', () => {
  it('samples files with a negated glob (skill directory listing)', async () => {
    const h = makeHarness();
    await writeFile(path.join(h.dir, 'SKILL.md'), '');
    await mkdir(path.join(h.dir, 'scripts'));
    await writeFile(path.join(h.dir, 'scripts', 'run.sh'), '');
    await writeFile(path.join(h.dir, '.dot'), '');
    const files = await ripgrepFind({ rg: h.deps.rg, cwd: h.dir, pattern: '!**/SKILL.md', hidden: true, limit: 10 });
    expect(files.sort()).toEqual(['.dot', 'scripts/run.sh']);
  });
});
