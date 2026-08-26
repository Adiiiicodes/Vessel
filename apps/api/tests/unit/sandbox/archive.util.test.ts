import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import AdmZip from 'adm-zip';
import {
  extractZipBuffer,
  findDockerfilePath,
  collectFilePaths,
} from '../../../src/utils/archive.util.js';

async function mkTmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'archive-test-'));
}

async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

// Helper: build a zip buffer with given entries: { path → content }
function makeZip(entries: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [filePath, content] of Object.entries(entries)) {
    zip.addFile(filePath, Buffer.from(content));
  }
  return zip.toBuffer();
}

describe('extractZipBuffer', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkTmpDir();
  });

  afterEach(async () => {
    await rmDir(tmpDir);
  });

  it('extracts flat files to destDir', async () => {
    const buf = makeZip({
      'server.js': 'console.log("hello")',
      'package.json': '{"name":"app"}',
    });

    await extractZipBuffer(buf, tmpDir);

    const serverContent = await fs.readFile(path.join(tmpDir, 'server.js'), 'utf8');
    const pkgContent = await fs.readFile(path.join(tmpDir, 'package.json'), 'utf8');

    expect(serverContent).toBe('console.log("hello")');
    expect(pkgContent).toBe('{"name":"app"}');
  });

  it('extracts nested directory structure', async () => {
    const buf = makeZip({
      'src/index.ts': 'export default 1',
      'src/utils/helper.ts': 'export const x = 1',
      'Dockerfile': 'FROM node:20',
    });

    await extractZipBuffer(buf, tmpDir);

    const indexContent = await fs.readFile(path.join(tmpDir, 'src', 'index.ts'), 'utf8');
    const helperContent = await fs.readFile(path.join(tmpDir, 'src', 'utils', 'helper.ts'), 'utf8');
    const dockerfileContent = await fs.readFile(path.join(tmpDir, 'Dockerfile'), 'utf8');

    expect(indexContent).toBe('export default 1');
    expect(helperContent).toBe('export const x = 1');
    expect(dockerfileContent).toBe('FROM node:20');
  });

  it('overwrites existing files', async () => {
    await fs.writeFile(path.join(tmpDir, 'server.js'), 'old content');

    const buf = makeZip({ 'server.js': 'new content' });
    await extractZipBuffer(buf, tmpDir);

    const content = await fs.readFile(path.join(tmpDir, 'server.js'), 'utf8');
    expect(content).toBe('new content');
  });

  it('rejects on invalid buffer', async () => {
    const invalid = Buffer.from('this is not a zip');
    await expect(extractZipBuffer(invalid, tmpDir)).rejects.toThrow();
  });
});

describe('findDockerfilePath', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkTmpDir();
  });

  afterEach(async () => {
    await rmDir(tmpDir);
  });

  it('finds Dockerfile at root', async () => {
    await fs.writeFile(path.join(tmpDir, 'Dockerfile'), 'FROM node:20');

    const result = await findDockerfilePath(tmpDir);
    expect(result).toBe(path.join(tmpDir, 'Dockerfile'));
  });

  it('finds Dockerfile in a nested subdirectory', async () => {
    await fs.mkdir(path.join(tmpDir, 'app', 'backend'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'app', 'backend', 'Dockerfile'), 'FROM python:3.11');

    const result = await findDockerfilePath(tmpDir);
    expect(result).toBe(path.join(tmpDir, 'app', 'backend', 'Dockerfile'));
  });

  it('returns null when no Dockerfile exists', async () => {
    await fs.writeFile(path.join(tmpDir, 'server.js'), 'console.log(1)');

    const result = await findDockerfilePath(tmpDir);
    expect(result).toBeNull();
  });

  it('returns null for an empty directory', async () => {
    const result = await findDockerfilePath(tmpDir);
    expect(result).toBeNull();
  });

  it('returns null for a non-existent directory', async () => {
    const result = await findDockerfilePath(path.join(tmpDir, 'does-not-exist'));
    expect(result).toBeNull();
  });

  it('does not match files named dockerfile (case sensitive)', async () => {
    await fs.writeFile(path.join(tmpDir, 'dockerfile'), 'FROM node:20');
    await fs.writeFile(path.join(tmpDir, 'DOCKERFILE'), 'FROM node:20');

    const result = await findDockerfilePath(tmpDir);
    expect(result).toBeNull();
  });

  it('returns the first match when multiple Dockerfiles exist in different dirs', async () => {
    // Create two subdirs — the one sorted first alphabetically should win
    await fs.mkdir(path.join(tmpDir, 'aaa'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'zzz'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'aaa', 'Dockerfile'), 'FROM alpine');
    await fs.writeFile(path.join(tmpDir, 'zzz', 'Dockerfile'), 'FROM ubuntu');

    const result = await findDockerfilePath(tmpDir);
    expect(result).toBe(path.join(tmpDir, 'aaa', 'Dockerfile'));
  });
});

describe('collectFilePaths', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkTmpDir();
  });

  afterEach(async () => {
    await rmDir(tmpDir);
  });

  it('returns relative paths for flat files', async () => {
    await fs.writeFile(path.join(tmpDir, 'Dockerfile'), '');
    await fs.writeFile(path.join(tmpDir, 'server.js'), '');

    const result = await collectFilePaths(tmpDir);
    expect(result.sort()).toEqual(['Dockerfile', 'server.js'].sort());
  });

  it('returns relative paths for nested files', async () => {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'Dockerfile'), '');
    await fs.writeFile(path.join(tmpDir, 'src', 'index.ts'), '');
    await fs.writeFile(path.join(tmpDir, 'src', 'utils.ts'), '');

    const result = await collectFilePaths(tmpDir);
    expect(result.sort()).toEqual(
      ['Dockerfile', path.join('src', 'index.ts'), path.join('src', 'utils.ts')].sort(),
    );
  });

  it('returns empty array for empty directory', async () => {
    const result = await collectFilePaths(tmpDir);
    expect(result).toEqual([]);
  });

  it('returns empty array for non-existent directory', async () => {
    const result = await collectFilePaths(path.join(tmpDir, 'ghost'));
    expect(result).toEqual([]);
  });

  it('paths use platform separator (not absolute)', async () => {
    await fs.mkdir(path.join(tmpDir, 'a', 'b'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'a', 'b', 'file.txt'), '');

    const result = await collectFilePaths(tmpDir);
    expect(result).toHaveLength(1);
    expect(path.isAbsolute(result[0]!)).toBe(false);
    expect(result[0]).toContain('file.txt');
  });
});
