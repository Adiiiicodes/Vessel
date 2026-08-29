// Importing a repository: what we accept, what one read costs, and what we can
// honestly say about what came back. (T108.)
//
// THE EXEC COUNT IS THE POINT of half of this file. The production
// `RepoFileSystem` reads one file per `docker exec` and `analyzeRepository` asks
// for all of them at once, so analysing a repository was up to three thousand
// concurrent container executions. The replacement is one — and "one" is a
// number a test can assert, where "faster" is not.
//
// The tar reader is hand-rolled and it is the part of this change that can be
// subtly wrong in a way nothing else catches: an off-by-one in the padding walks
// the offset into the middle of the next header and every file after it silently
// disappears. It fails by returning FEWER files, which every reader downstream
// interprets as "a repository with nothing in it".

import { describe, it, expect, vi } from 'vitest';

import {
    parseInventoryOutput,
    parseTarArchive,
    readRepoInventory,
    fileSystemFromInventory,
    type RepoInventory,
} from './container-fs.js';
import { analyzeRepository } from './analyzer.js';
import { gapsFor, parseRepoUrl, snapshotFromInventory } from './import-analysis.js';
import { detectStack } from '../sandbox/stack-detector.js';

// ─── a tar, built by hand, so the parser is tested against bytes ─────────────

function tarHeader(name: string, size: number, typeFlag = '0'): Buffer {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write('0000644\0', 100, 8, 'utf8');
    h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
    h.write(typeFlag, 156, 1, 'utf8');
    // ustar magic, so the parser is reading the same shape GNU tar writes.
    h.write('ustar\x0000', 257, 8, 'utf8');
    return h;
}

function tarMember(name: string, body: string, typeFlag = '0'): Buffer {
    const data = Buffer.from(body, 'utf8');
    const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
    return Buffer.concat([tarHeader(name, data.length, typeFlag), data, pad]);
}

const tarOf = (...members: Buffer[]): Buffer =>
    Buffer.concat([...members, Buffer.alloc(1024)]);

describe('the tar reader', () => {
    it('reads several members back, contents intact', () => {
        const files = parseTarArchive(
            tarOf(
                tarMember('./package.json', '{"name":"x"}'),
                tarMember('./src/app.ts', 'export const a = 1;\n'),
            ),
        );
        expect([...files.keys()]).toEqual(['package.json', 'src/app.ts']);
        expect(files.get('src/app.ts')).toBe('export const a = 1;\n');
    });

    // The padding is the off-by-one that matters: a body of exactly 512 bytes
    // needs NO padding, and adding some walks the offset into the next header.
    it('walks the padding correctly for a body that is exactly one block', () => {
        const files = parseTarArchive(
            tarOf(tarMember('./a.txt', 'x'.repeat(512)), tarMember('./b.txt', 'after')),
        );
        expect(files.get('b.txt')).toBe('after');
    });

    // GNU's long-name extension. Without it every path over 100 bytes comes back
    // truncated and never matches a lookup — a monorepo would analyse as empty.
    it('follows a GNU long name onto the member that follows it', () => {
        const long = `./${'deep/'.repeat(25)}component.tsx`;
        expect(long.length).toBeGreaterThan(100);
        const files = parseTarArchive(
            tarOf(
                tarMember('././@LongLink', `${long}\0`, 'L'),
                tarMember(long.slice(0, 100), 'export default 1;'),
            ),
        );
        expect(files.get(long.slice(2))).toBe('export default 1;');
    });

    it('drops a binary member rather than returning mojibake', () => {
        // Same contract the per-file reader had, where `grep -Iq` did the test.
        const files = parseTarArchive(
            tarOf(tarMember('./logo.png', '\x89PNG\r\n\x1a\n\0\0binary'), tarMember('./a.ts', 'ok')),
        );
        expect(files.has('logo.png')).toBe(false);
        expect(files.get('a.ts')).toBe('ok');
    });

    it('stops at the cut when the byte ceiling truncated a member', () => {
        // Everything BEFORE the cut still stands, which is why truncation is
        // reported rather than treated as a failure.
        // `b` spans two data blocks, and the cut lands inside the second — which
        // is what a `head -c` ceiling does to a real archive.
        const whole = tarOf(tarMember('./a.ts', 'first'), tarMember('./b.ts', 'x'.repeat(600)));
        const cut = whole.subarray(0, 1024 + 512 + 300);
        const files = parseTarArchive(cut);
        expect(files.get('a.ts')).toBe('first');
        expect(files.has('b.ts')).toBe(false);
    });

    it('returns nothing, rather than throwing, on rubbish', () => {
        expect(parseTarArchive(Buffer.from('not a tar at all')).size).toBe(0);
    });
});

// ─── one execution ───────────────────────────────────────────────────────────

describe('the single-read inventory', () => {
    const stdout = (files: string[], archive: Buffer): string =>
        `===VESSEL-NAMES===\n${files.join('\n')}\n===VESSEL-TAR===\n` +
        `${archive.toString('base64')}\n===VESSEL-END===\n`;

    it('costs exactly one container execution, whatever the repo holds', async () => {
        const exec = vi.fn(async () => ({
            stdout: stdout(
                ['./package.json', './src/a.ts', './src/b.ts', './assets/logo.png'],
                tarOf(
                    tarMember('./package.json', '{"name":"x","scripts":{"dev":"vite"}}'),
                    tarMember('./src/a.ts', 'a'),
                    tarMember('./src/b.ts', 'b'),
                ),
            ),
            stderr: '',
            exitCode: 0,
        }));
        const inv = await readRepoInventory('c1', exec);
        // THE NUMBER THIS TASK IS ABOUT. The reader it replaces would have made
        // one call per file, fired all at once.
        expect(exec).toHaveBeenCalledTimes(1);
        expect(inv.execCount).toBe(1);
        expect(inv.files).toHaveLength(4);
        expect(inv.contents.size).toBe(3);
    });

    // The names pass has no size filter and the bodies pass does, on purpose:
    // half the detectors read the file LIST alone (languages come from
    // extensions, the package manager from which lockfile exists), and a repo
    // whose only large file is a checked-in bundle should not be described as
    // having no bundle.
    it('knows about files whose bodies it did not fetch', async () => {
        const exec = vi.fn(async () => ({
            stdout: stdout(['./package.json', './huge.bundle.js'], tarOf(tarMember('./package.json', '{}'))),
            stderr: '',
            exitCode: 0,
        }));
        const inv = await readRepoInventory('c1', exec);
        expect(inv.files).toContain('huge.bundle.js');
        expect(inv.contents.has('huge.bundle.js')).toBe(false);
    });

    it('degrades to an empty inventory rather than throwing', async () => {
        const dead = vi.fn(async () => {
            throw new Error('container is gone');
        });
        const inv = await readRepoInventory('c1', dead);
        expect(inv.files).toEqual([]);
        // And the analyzer turns that into its own documented degraded result,
        // which is a workspace someone can still open.
        const analysis = await analyzeRepository(fileSystemFromInventory(inv));
        expect(analysis.project_type).toBe('unknown');
    });

    it('reads nothing out of output with no markers in it', () => {
        expect(parseInventoryOutput('sh: tar: not found').files).toEqual([]);
    });

    // `analyzeRepository` fans out over every file it listed inside one
    // unbounded `Promise.all`. That is now a Map lookup per file.
    it('serves the analyzer the same interface, out of memory', async () => {
        const inv = parseInventoryOutput(
            stdout(
                ['./package.json', './next.config.mjs'],
                tarOf(
                    tarMember(
                        './package.json',
                        JSON.stringify({ dependencies: { next: '14', react: '18' }, scripts: { dev: 'next dev' } }),
                    ),
                    tarMember('./next.config.mjs', 'export default {};'),
                ),
            ),
        );
        const analysis = await analyzeRepository(fileSystemFromInventory(inv));
        expect(analysis.stack.frameworks).toContain('nextjs');
    });
});

// ─── what we agree to clone ──────────────────────────────────────────────────

describe('parseRepoUrl', () => {
    it('accepts the three shapes people actually paste', () => {
        for (const input of [
            'https://github.com/vercel/next.js',
            'https://github.com/vercel/next.js.git',
            'https://github.com/vercel/next.js/',
            'git@github.com:vercel/next.js.git',
            'vercel/next.js',
            '  https://GitHub.com/vercel/next.js  ',
        ]) {
            expect(parseRepoUrl(input)).toEqual({
                fullName: 'vercel/next.js',
                url: 'https://github.com/vercel/next.js',
            });
        }
    });

    // Off an address bar, which is where a URL with a query string comes from.
    it('drops a query string and a fragment, which are not part of a name', () => {
        expect(parseRepoUrl('https://github.com/o/r?tab=readme-ov-file#install')?.fullName).toBe('o/r');
    });

    // Not fastidiousness: the result is interpolated into a shell command inside
    // a container, and github.com is the only git host the sandbox's egress
    // allowlist would let through anyway.
    it('refuses everything else, and says nothing about why to the shell', () => {
        for (const bad of [
            '',
            '   ',
            'https://gitlab.com/o/r',
            'https://example.com/o/r',
            'https://github.com/onlyowner',
            'https://github.com/o/r/tree/main/packages/app',
            'o/r; rm -rf /',
            'https://github.com/../../etc/passwd',
            'file:///etc/passwd',
        ]) {
            expect(parseRepoUrl(bad)).toBeNull();
        }
    });
});

// ─── what is missing ─────────────────────────────────────────────────────────

const inventoryOf = (files: Record<string, string>, extra: string[] = []): RepoInventory => ({
    files: [...Object.keys(files), ...extra],
    contents: new Map(Object.entries(files)),
    execCount: 1,
    truncated: false,
});

const gapCodes = (inv: RepoInventory): string[] =>
    gapsFor(detectStack(snapshotFromInventory(inv)), inv).map((g) => g.code);

describe('the gaps we name', () => {
    it('says nothing is missing when the repository has everything', () => {
        const inv = inventoryOf({
            'package.json': JSON.stringify({
                dependencies: { next: '14' },
                scripts: { dev: 'next dev', build: 'next build', typecheck: 'tsc --noEmit', test: 'vitest' },
            }),
            'package-lock.json': '{}',
        });
        expect(gapCodes(inv)).toEqual([]);
    });

    it('names a missing dev script, because the preview is what will not appear', () => {
        const inv = inventoryOf({
            'package.json': JSON.stringify({ dependencies: { next: '14' }, scripts: { build: 'next build' } }),
            'package-lock.json': '{}',
        });
        expect(gapCodes(inv)).toContain('no_dev_script');
    });

    // What boots here may not be what boots on the user's machine, and that is
    // worth one sentence before they wonder why.
    it('names a missing lockfile only when there is a package.json to lock', () => {
        const withPkg = inventoryOf({ 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) });
        expect(gapCodes(withPkg)).toContain('no_lockfile');
        const noPkg = inventoryOf({ 'requirements.txt': 'flask\n' });
        expect(gapCodes(noPkg)).not.toContain('no_lockfile');
    });

    it('names an unrecognised stack without pretending the workspace is broken', () => {
        const inv = inventoryOf({ 'main.c': 'int main(){}' });
        const codes = gapCodes(inv);
        expect(codes).toContain('unknown_stack');
        // The workspace still opens; it is the preview that will not come up.
        const gap = gapsFor(detectStack(snapshotFromInventory(inv)), inv).find(
            (g) => g.code === 'unknown_stack',
        );
        expect(gap?.detail).toMatch(/the agent can work in it/);
    });

    // Read off `stack-detector`'s recipe rather than re-derived, so a gap
    // reported here and a gate skipped later are the same fact.
    it('reports the skipped verification gates verbatim', () => {
        const inv = inventoryOf({
            'package.json': JSON.stringify({ dependencies: { vite: '5' }, scripts: { dev: 'vite' } }),
            'package-lock.json': '{}',
        });
        const codes = gapCodes(inv);
        expect(codes).toEqual(expect.arrayContaining(['no_typecheck', 'no_build', 'no_tests']));
    });

    it('says when it only read a prefix of the repository', () => {
        const inv = { ...inventoryOf({ 'package.json': '{"scripts":{"dev":"vite"}}' }), truncated: true };
        expect(gapCodes(inv)).toContain('archive_truncated');
    });
});

// ─── one tree, two descriptions ──────────────────────────────────────────────

describe('the snapshot handed to stack-detector', () => {
    // The whole reason both readers run off one inventory: they cannot disagree
    // about which files exist if they were handed the same list.
    it('is built from the inventory, with no second walk of the tree', () => {
        const inv = inventoryOf({
            'package.json': JSON.stringify({ scripts: { dev: 'next dev' }, dependencies: { next: '14' } }),
            'requirements.txt': 'flask\n',
        });
        const snap = snapshotFromInventory(inv);
        expect(snap.files.has('package.json')).toBe(true);
        expect(snap.packageJson?.scripts?.dev).toBe('next dev');
        expect(snap.manifests?.requirementsTxt).toBe('flask\n');
        expect(snap.manifests?.goMod).toBeNull();
    });

    it('survives a package.json that does not parse', () => {
        // A repository is allowed to be broken; the import is not.
        const snap = snapshotFromInventory(inventoryOf({ 'package.json': '{ not json' }));
        expect(snap.packageJson).toBeNull();
        expect(detectStack(snap).stack).toBe('unknown');
    });
});
