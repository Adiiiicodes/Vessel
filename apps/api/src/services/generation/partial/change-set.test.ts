// B-M1-29 — collectChangeSet parses git diff --name-status + ls-files into a
// FileMap of only the changed files + a deletions list (with binary→base64).

import { describe, it, expect } from 'vitest';
import AdmZip from 'adm-zip';
import { collectChangeSet, type ChangeSetDeps } from './change-set.js';

function buildSnapshot(): Buffer {
    const zip = new AdmZip();
    zip.addFile('src/page.tsx', Buffer.from('export default function Page(){ return null }'));
    zip.addFile('src/new.ts', Buffer.from('export const n = 1'));
    zip.addFile('src/renamed-to.ts', Buffer.from('export const r = 1'));
    zip.addFile('assets/logo.png', Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02])); // null byte ⇒ binary
    zip.addFile('src/unchanged.ts', Buffer.from('// not in the diff'));
    zip.addFile('node_modules/dep/index.js', Buffer.from('module.exports={}'));
    zip.addFile('.env.example', Buffer.from('NEXT_PUBLIC_API_URL=https://api-x.example\n'));
    zip.addFile('.env', Buffer.from('DATABASE_URL=postgres://secret\n'));
    return zip.toBuffer();
}

function makeDeps(diffOut: string, othersOut: string, ignoredOut = ''): ChangeSetDeps {
    return {
        exec: (cmd: string) => {
            // No layout marker and no relocated gitdir ⇒ the plain /app workspace.
            if (cmd.includes('.vessel-layout.json') || cmd.includes('__LAYOUT_GITDIR')) {
                return Promise.resolve({ stdout: '' });
            }
            // The forced lane is the only ls-files call carrying --ignored.
            if (cmd.includes('--ignored')) return Promise.resolve({ stdout: ignoredOut });
            if (cmd.includes('ls-files')) return Promise.resolve({ stdout: othersOut });
            return Promise.resolve({ stdout: diffOut });
        },
        snapshot: () => Promise.resolve(buildSnapshot()),
    };
}

describe('collectChangeSet', () => {
    it('collects only changed files + deletions (incl rename), binary→base64', async () => {
        const diff = ['M\tsrc/page.tsx', 'D\told/legacy.ts', 'R100\told/renamed-from.ts\tsrc/renamed-to.ts'].join('\n');
        const others = ['src/new.ts', 'assets/logo.png'].join('\n');

        const cs = await collectChangeSet('deadbeefcafe1234', makeDeps(diff, others));

        // Only the changed paths' content is loaded — the whole tree is NOT.
        expect([...cs.files.keys()].sort()).toEqual([
            'assets/logo.png',
            'src/new.ts',
            'src/page.tsx',
            'src/renamed-to.ts',
        ]);
        expect(cs.files.has('src/unchanged.ts')).toBe(false);
        expect(cs.files.has('node_modules/dep/index.js')).toBe(false);

        // Binary → base64; text → utf-8.
        expect(cs.files.get('assets/logo.png')?.encoding).toBe('base64');
        expect(cs.files.get('src/page.tsx')?.encoding).toBe('utf-8');

        // Deletions: explicit D + the rename's old path.
        expect(cs.deletions.sort()).toEqual(['old/legacy.ts', 'old/renamed-from.ts']);

        expect(cs.filesModified).toBe(1); // src/page.tsx
        expect(cs.filesNew).toBe(3); // renamed-to + new.ts + logo.png
        expect(cs.filesDeleted).toBe(2);
    });

    it('returns an empty change-set without reading the snapshot when nothing changed', async () => {
        let snapshotRead = false;
        const cs = await collectChangeSet('deadbeefcafe1234', {
            exec: () => Promise.resolve({ stdout: '' }),
            snapshot: () => {
                snapshotRead = true;
                return Promise.resolve(Buffer.alloc(0));
            },
        });
        expect(cs.files.size).toBe(0);
        expect(cs.deletions).toEqual([]);
        expect(cs.filesNew + cs.filesModified + cs.filesDeleted).toBe(0);
        expect(snapshotRead).toBe(false);
    });

    it('a delete wins over a same-path modification (not loaded as content)', async () => {
        const diff = ['M\tsrc/x.ts', 'D\tsrc/x.ts'].join('\n');
        const cs = await collectChangeSet('deadbeefcafe1234', makeDeps(diff, ''));
        expect(cs.files.has('src/x.ts')).toBe(false);
        expect(cs.deletions).toContain('src/x.ts');
    });

    it('excludes node_modules / build outputs from deletions too', async () => {
        const diff = ['D\tnode_modules/foo/index.js', 'D\tsrc/real-delete.ts'].join('\n');
        const cs = await collectChangeSet('deadbeefcafe1234', makeDeps(diff, ''));
        expect(cs.deletions).toEqual(['src/real-delete.ts']);
    });

    // D4 — the injected API base URL must reach the PR. `--exclude-standard`
    // respects .gitignore and virtually every JS/Expo/Next repo ignores `.env*`, so
    // without the forced lane the PR arrives with a server/ the app never calls.
    it('force-includes an injected but gitignored .env.example', async () => {
        // .env.example is untracked AND ignored → absent from the normal others lane.
        const cs = await collectChangeSet('deadbeefcafe1234', makeDeps('', '', '.env.example'));
        expect(cs.files.has('.env.example')).toBe(true);
        expect(cs.files.get('.env.example')?.content).toMatch(/NEXT_PUBLIC_API_URL=/);
        expect(cs.filesNew).toBe(1);
    });

    it('does NOT force-include any other gitignored file (secrets stay out of the PR)', async () => {
        // git would list every ignored path if the pathspec were dropped; only the
        // allowlist may pass, so a real `.env` holding the Neon DSN never ships.
        const cs = await collectChangeSet(
            'deadbeefcafe1234',
            makeDeps('', '', ['.env', '.env.example'].join('\n')),
        );
        expect(cs.files.has('.env.example')).toBe(true);
        expect(cs.files.has('.env')).toBe(false);
    });

    // These reads run as ROOT (the delivery route wires ContainerService.execCapture,
    // which sets no exec User) against a workspace whose /app/.git belongs to vessel
    // — the clone runs as the workspace owner (FIX-P3b) while /app itself stays
    // root-owned. Git rejects that mixed ownership ("detected dubious ownership in
    // repository at '/app'") unless the safe.directory exception reaches the uid
    // actually running, and every command here ends in `|| true`: an unguarded
    // rejection is not an error, it is an EMPTY PR. Hence the guard travels with the
    // command instead of being registered per container (delivery can also run
    // against a resumed container that never cloned).
    it('guards every git read against dubious ownership, still swallowing failures', async () => {
        const commands: string[] = [];
        await collectChangeSet('deadbeefcafe1234', {
            exec: (cmd: string) => {
                commands.push(cmd);
                return Promise.resolve({ stdout: '' });
            },
            snapshot: () => Promise.resolve(Buffer.alloc(0)),
        });

        // marker read + gitdir probe + diff + ls-files + forced ls-files
        expect(commands.length).toBe(5);
        const gitCommands = commands.filter((c) => c.includes('git -C'));
        expect(gitCommands.length).toBe(3);
        for (const cmd of gitCommands) {
            expect(cmd).toContain('GIT_CONFIG_GLOBAL=');
            expect(cmd).toContain('directory = *');
            // The guard precedes the git command it protects...
            expect(cmd.indexOf('GIT_CONFIG_GLOBAL=')).toBeLessThan(cmd.indexOf('git -C /app'));
            // ...and the read still cannot break delivery.
            expect(cmd.endsWith('2>/dev/null || true')).toBe(true);
            // Not `git -c safe.directory=…`: git ignores command-scope config for
            // that key (read_very_early_config sets ignore_cmdline).
            expect(cmd).not.toContain('-c safe.directory');
        }
        expect(commands.some((c) => c.includes('diff --name-status deadbeefcafe1234'))).toBe(true);
    });

    // ── Layout mapping ────────────────────────────────────────────────────────
    // A run that goes dual restructures /app into named siblings and records the
    // move in /app/.vessel-layout.json. Two failure modes this pins:
    //   • `.git` is no longer at /app, so a hardcoded `-C /app` read every command
    //     into `|| true` and delivered a silently EMPTY PR;
    //   • container paths (`website/…`) are meaningless against the user's repo.

    function markerDeps(
        marker: unknown,
        lanes: { diff?: string; others?: string; extra?: string },
        zipPaths: Record<string, string>,
    ): ChangeSetDeps & { commands: string[] } {
        const commands: string[] = [];
        const zip = new AdmZip();
        for (const [p, body] of Object.entries(zipPaths)) zip.addFile(p, Buffer.from(body));
        return {
            commands,
            exec: (cmd: string) => {
                commands.push(cmd);
                if (cmd.includes('.vessel-layout.json')) {
                    return Promise.resolve({ stdout: JSON.stringify(marker) });
                }
                if (cmd.includes('__LAYOUT_GITDIR')) return Promise.resolve({ stdout: '' });
                if (cmd.includes('-mindepth 1 \\(')) {
                    return Promise.resolve({ stdout: lanes.extra ?? '' });
                }
                if (cmd.includes('--ignored')) return Promise.resolve({ stdout: '' });
                if (cmd.includes('ls-files')) return Promise.resolve({ stdout: lanes.others ?? '' });
                return Promise.resolve({ stdout: lanes.diff ?? '' });
            },
            snapshot: () => Promise.resolve(zip.toBuffer()),
        };
    }

    it('WHOLE layout: reads git from /app/website and strips the prefix off PR paths', async () => {
        const deps = markerDeps(
            { version: 1, gitRoot: '/app/website', moves: [{ repo: '.', app: 'website' }] },
            { diff: 'M\tsrc/page.tsx', others: 'src/added.ts' },
            {
                'website/src/page.tsx': 'edited',
                'website/src/added.ts': 'new',
                'mobile-app/App.tsx': 'expo',
            },
        );
        const cs = await collectChangeSet('deadbeefcafe1234', deps);

        // Every git read follows the gitdir into the moved workspace.
        const gitCommands = deps.commands.filter((c) => c.includes('git -C'));
        expect(gitCommands.length).toBe(3);
        for (const cmd of gitCommands) expect(cmd).toContain('git -C /app/website');
        // …but the PR carries the user's paths, and content still resolves against
        // the /app-relative snapshot zip.
        expect([...cs.files.keys()].sort()).toEqual(['src/added.ts', 'src/page.tsx']);
        expect(cs.files.get('src/page.tsx')?.content).toBe('edited');
    });

    it('WHOLE layout: still delivers the sibling app dir git cannot see', async () => {
        // The gitdir moved into /app/website, so /app/mobile-app — the app this run
        // was asked to BUILD — is outside the worktree and invisible to git status.
        const deps = markerDeps(
            { version: 1, gitRoot: '/app/website', moves: [{ repo: '.', app: 'website' }] },
            { extra: 'mobile-app/App.tsx\nmobile-app/package.json\n' },
            { 'mobile-app/App.tsx': 'expo', 'mobile-app/package.json': '{}' },
        );
        const cs = await collectChangeSet('deadbeefcafe1234', deps);
        expect([...cs.files.keys()].sort()).toEqual(['mobile-app/App.tsx', 'mobile-app/package.json']);
        expect(deps.commands.some((c) => c.includes('/app/backend /app/mobile-app'))).toBe(true);
    });

    // Production session 3aa012d6 / project 0716a833 — `mobile_app` on a MERN
    // monorepo. The generation completed, then POST /deliver returned 422
    // PARTIAL_GEN_EMPTY_CHANGESET: the restructure had moved the clone (gitdir
    // included) into /app/website while the app that was actually BUILT sat at the
    // sibling /app/mobile-app, and delivery read `git -C /app`. Empty by
    // construction, and indistinguishable from "nothing changed".
    it('the dual-delivery 422: a relocated gitdir is discovered even without a marker', async () => {
        const commands: string[] = [];
        const zip = new AdmZip();
        zip.addFile('mobile-app/App.tsx', Buffer.from('export default App'));
        zip.addFile('website/src/page.tsx', Buffer.from('edited'));
        const cs = await collectChangeSet('deadbeefcafe1234', {
            exec: (cmd: string) => {
                commands.push(cmd);
                // No marker: this container was restructured by an older build.
                if (cmd.includes('.vessel-layout.json')) return Promise.resolve({ stdout: '' });
                if (cmd.includes('__LAYOUT_GITDIR')) {
                    return Promise.resolve({ stdout: '__LAYOUT_GITDIR=website\n' });
                }
                if (cmd.includes('-mindepth 1 \\(')) {
                    return Promise.resolve({ stdout: 'mobile-app/App.tsx\n' });
                }
                if (cmd.includes('--ignored')) return Promise.resolve({ stdout: '' });
                if (cmd.includes('ls-files')) return Promise.resolve({ stdout: '' });
                return Promise.resolve({ stdout: 'M\tsrc/page.tsx' });
            },
            snapshot: () => Promise.resolve(zip.toBuffer()),
        });

        expect(commands.some((c) => c.includes('git -C /app/website diff'))).toBe(true);
        // NOT empty, and it carries the generated sibling app at a repo path.
        expect([...cs.files.keys()].sort()).toEqual(['mobile-app/App.tsx', 'src/page.tsx']);
        expect(cs.filesNew).toBe(1);
        expect(cs.filesModified).toBe(1);
    });

    it('SPLIT layout: maps website/ + backend/ back to the monorepo workspace paths', async () => {
        const marker = {
            version: 1,
            gitRoot: '/app',
            moves: [
                { repo: 'frontend', app: 'website' },
                { repo: 'server', app: 'backend' },
            ],
        };
        const deps = markerDeps(
            marker,
            {
                diff: [
                    // Pure restructure footprint — reverse-maps onto itself, drop it.
                    'R100\tfrontend/keep.ts\twebsite/keep.ts',
                    // Moved AND edited: the user's own file, modified.
                    'R087\tfrontend/edited.ts\twebsite/edited.ts',
                    'R100\tserver/api.ts\tbackend/api.ts',
                ].join('\n'),
                others: ['website/new.tsx', 'backend/src/added.ts', '.vessel-layout.json'].join('\n'),
            },
            {
                'website/edited.ts': 'edited body',
                'website/new.tsx': 'new page',
                'backend/src/added.ts': 'new route',
                'website/keep.ts': 'untouched',
            },
        );
        const cs = await collectChangeSet('deadbeefcafe1234', deps);

        expect(deps.commands.some((c) => c.includes('git -C /app diff'))).toBe(true);
        expect([...cs.files.keys()].sort()).toEqual([
            'frontend/edited.ts',
            'frontend/new.tsx',
            'server/src/added.ts',
        ]);
        // An unchanged file that only MOVED is not a change.
        expect(cs.files.has('frontend/keep.ts')).toBe(false);
        expect(cs.files.has('server/api.ts')).toBe(false);
        // The restructure's own bookkeeping never reaches the user's repo.
        expect(cs.files.has('.vessel-layout.json')).toBe(false);
        expect(cs.deletions).toEqual([]);
    });

    it('SPLIT layout: never deletes a path that is still in the tree', async () => {
        // Rename detection can bail on a large repo; the move then arrives as a
        // delete + an untracked add. Honouring the delete would open a PR that
        // removes the user's whole frontend.
        const marker = {
            version: 1,
            gitRoot: '/app',
            moves: [
                { repo: 'frontend', app: 'website' },
                { repo: 'server', app: 'backend' },
            ],
        };
        const deps = markerDeps(
            marker,
            { diff: ['D\tfrontend/a.ts', 'D\tfrontend/really-gone.ts'].join('\n'), others: 'website/a.ts' },
            { 'website/a.ts': 'still here' },
        );
        const cs = await collectChangeSet('deadbeefcafe1234', deps);
        expect(cs.deletions).toEqual(['frontend/really-gone.ts']);
        expect(cs.files.has('frontend/a.ts')).toBe(true);
    });

    // ── Platform artifacts ────────────────────────────────────────────────────
    // Import run-2 (generation 0ed4ed6f) delivered 46 files, TEN of them ours —
    // including three written into the user's OWN `frontend/` when we booted their
    // dev server for the preview. Neither the export zip's root-anchored excludes
    // nor the code-tab list runs on this path, so delivery filters them itself.

    it('drops the platform artifacts the pipeline wrote, in BOTH the generated and the user tree', async () => {
        const dropped: Record<string, unknown>[] = [];
        const deps = markerDeps(
            { version: 1, gitRoot: '/app/website', moves: [{ repo: 'frontend', app: 'website' }] },
            {
                // The user's own frontend/, where the preview's dev server ran.
                others: [
                    '.dev-server.cmd',
                    '.dev-server.sup.lock/pid',
                    'vite.config.microdolphin-allowed-hosts.mjs',
                    'src/wired.tsx',
                ].join('\n'),
                // The module we generated, outside the worktree.
                extra: [
                    'mobile-app/.vessel/questions.json',
                    'mobile-app/.vessel-template',
                    'mobile-app/.vessel-motion',
                    'mobile-app/.dev-server.cmd',
                    'mobile-app/.dev-server.sup.lock/pid',
                    'mobile-app/.npmrc',
                    'mobile-app/AGENTS.md',
                    'mobile-app/babel.config.js',
                    'mobile-app/metro.config.js',
                    'mobile-app/index.js',
                    'mobile-app/package-lock.json',
                    'mobile-app/app/index.tsx',
                ].join('\n'),
            },
            {
                'website/.dev-server.cmd': 'npm run dev',
                'website/.dev-server.sup.lock/pid': '42',
                'website/vite.config.microdolphin-allowed-hosts.mjs': 'export default {}',
                'website/src/wired.tsx': 'user code',
                'mobile-app/.vessel/questions.json': '[]',
                'mobile-app/.vessel-template': 'mobile-expo:v1',
                'mobile-app/.vessel-motion': 'standard',
                'mobile-app/.dev-server.cmd': 'npx expo start',
                'mobile-app/.dev-server.sup.lock/pid': '43',
                'mobile-app/.npmrc': 'legacy-peer-deps=true',
                'mobile-app/AGENTS.md': '# harness steering',
                'mobile-app/babel.config.js': 'module.exports = {}',
                'mobile-app/metro.config.js': 'module.exports = {}',
                'mobile-app/index.js': 'registerRootComponent',
                'mobile-app/package-lock.json': '{}',
                'mobile-app/app/index.tsx': 'export default Home',
            },
        );
        const cs = await collectChangeSet('deadbeefcafe1234', {
            ...deps,
            log: {
                warn: () => undefined,
                info: (obj, msg) => {
                    if (msg === 'delivery_excluded_platform_files') dropped.push(obj);
                },
            },
        });

        // The app the run was asked to build ships whole — configs included.
        expect([...cs.files.keys()].sort()).toEqual([
            'frontend/src/wired.tsx',
            'mobile-app/app/index.tsx',
            'mobile-app/babel.config.js',
            'mobile-app/index.js',
            'mobile-app/metro.config.js',
            'mobile-app/package-lock.json',
        ]);
        // Nothing of ours, on either side of the restructure.
        for (const p of [...cs.files.keys()]) {
            expect(p).not.toMatch(/\.vessel|\.dev-server|AGENTS\.md|\.npmrc|allowed-hosts/);
        }
        expect(cs.filesNew).toBe(6);

        // Silent filtering reads to the user as missing files — so it is reported.
        expect(dropped.length).toBe(1);
        expect(dropped[0]?.['count']).toBe(10);
        expect(dropped[0]?.['byRule']).toMatchObject({ 'dev-server-supervisor': 4, 'agents-md': 1 });
        expect(dropped[0]?.['paths']).toContain('mobile-app/.vessel-template');
    });

    it('logs nothing when a delivery carries no platform artifacts', async () => {
        let logged = 0;
        await collectChangeSet('deadbeefcafe1234', {
            ...makeDeps('M\tsrc/page.tsx', 'src/new.ts'),
            log: { warn: () => undefined, info: () => { logged += 1; } },
        });
        expect(logged).toBe(0);
    });

    // The hazard the filter itself creates. Under a layout marker a delete+add
    // pair is the ordinary shape of a MOVED workspace, and the add is what cancels
    // the delete. Dropping the add without dropping the delete would open a PR
    // that REMOVES the user's own AGENTS.md — turning a cosmetic leak into data
    // loss in their repo.
    it('never converts a refused platform file into a DELETION of the user\'s copy', async () => {
        const deps = markerDeps(
            { version: 1, gitRoot: '/app', moves: [{ repo: 'frontend', app: 'website' }] },
            { diff: ['D\tfrontend/AGENTS.md', 'D\tfrontend/gone.ts'].join('\n'), others: 'website/AGENTS.md' },
            { 'website/AGENTS.md': '# still on disk' },
        );
        const cs = await collectChangeSet('deadbeefcafe1234', deps);
        expect(cs.files.has('frontend/AGENTS.md')).toBe(false);
        expect(cs.deletions).toEqual(['frontend/gone.ts']);
    });

    it('refuses a non-hex base sha (no shell injection into git diff)', async () => {
        let execCalled = false;
        const deps = { exec: () => { execCalled = true; return Promise.resolve({ stdout: '' }); }, snapshotZip: () => Promise.resolve(Buffer.from('')) } as unknown as ChangeSetDeps;
        await expect(collectChangeSet("abc; rm -rf / #", deps)).rejects.toThrow(/non-hex/);
        expect(execCalled).toBe(false);
    });
});
