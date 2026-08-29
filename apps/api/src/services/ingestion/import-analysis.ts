// What we know about a repository we just cloned, and how we came to know it.
// (T108.)
//
// ONE READ. The static analyser takes a `RepoFileSystem` and the production
// implementation of that interface reads one file per `docker exec`
// (container-fs.ts). `analyzeRepository` then asks for every file it listed
// inside a single unbounded `Promise.all` — so analysing a repository is up to
// three thousand concurrent container executions against one gVisor sandbox, to
// fetch text that was sitting in one directory. `readRepoInventory` brings the
// whole tree back in a single execution and this module hands the result to
// BOTH readers of it — the analyser, and `stack-detector` — so the tree is
// walked once and described twice.
//
// TWO DESCRIPTIONS, AND THEY ANSWER DIFFERENT QUESTIONS. `analyzeRepository`
// answers "what is in here" — routes, client calls, tables, auth, and the gaps
// a partial generation could fill. `detectStack` (T101) answers "how do I run
// it" — which stack, which package manager, which scripts, and the dev-server
// strategy the boot path will actually use. An import needs both: the first is
// what the agent is told it is extending, the second is what makes a preview
// appear. Running them off one inventory is also the only way they cannot
// disagree about which files exist.
//
// EVERYTHING HERE IS DEGRADED-SAFE. A repository we cannot read is still a
// workspace somebody can open, and an import that 500s because a `tar` was
// missing would be strictly worse than one that reports an empty analysis.

import { analyzeRepository } from './analyzer.js';
import {
    fileSystemFromInventory,
    readRepoInventory,
    type RepoInventory,
} from './container-fs.js';
import type { ContainerExec } from './repo-clone.util.js';
import { describeStack } from './stack-summary.js';
import type { AnalysisResult, ProjectType } from './types.js';
import {
    detectStack,
    type PackageManifest,
    type StackDetection,
    type WorkspaceSnapshot,
} from '../sandbox/stack-detector.js';

/** A repository this platform is willing to clone. Public HTTPS, GitHub. */
export interface ParsedRepoUrl {
    /** `owner/repo`, which is what `cloneUserRepository` takes. */
    fullName: string;
    /** The canonical https URL, whatever shape the caller wrote. */
    url: string;
}

const REPO_SEGMENT = /^[\w.-]+$/;

/**
 * Accept the three shapes a person actually pastes, and refuse everything else.
 *
 * `https://github.com/owner/repo`, with or without `.git` and a trailing slash;
 * the `git@github.com:owner/repo.git` SSH form, because it is what GitHub's own
 * clone button offers first; and a bare `owner/repo`.
 *
 * NOT A GENERAL URL PARSER, deliberately. The result is interpolated into a
 * shell command inside a container, `cloneUserRepository` validates it a second
 * time against the same charset, and anything this function accepts is
 * something the egress allowlist will let through (`.github.com` is on it;
 * nothing else that serves git is). A parser that accepted arbitrary hosts would
 * be a parser whose failures are network timeouts three minutes into a
 * provision rather than a 400 the user can read.
 */
export function parseRepoUrl(input: string): ParsedRepoUrl | null {
    const raw = input.trim();
    if (!raw) return null;

    let path = raw;
    const lower = raw.toLowerCase();
    if (lower.startsWith('git@github.com:')) {
        path = raw.slice('git@github.com:'.length);
    } else if (lower.startsWith('http://') || lower.startsWith('https://')) {
        const withoutScheme = raw.replace(/^https?:\/\//i, '');
        const slash = withoutScheme.indexOf('/');
        if (slash === -1) return null;
        const host = withoutScheme.slice(0, slash).toLowerCase();
        if (host !== 'github.com' && host !== 'www.github.com') return null;
        path = withoutScheme.slice(slash + 1);
    }

    // A query string or a fragment is not part of a repository's name, and
    // `?tab=readme` pasted off an address bar is the common case.
    path = path.split('?')[0] ?? '';
    path = path.split('#')[0] ?? '';
    path = path.replace(/\.git$/i, '').replace(/\/+$/, '');

    const parts = path.split('/').filter(Boolean);
    if (parts.length !== 2) return null;
    const [owner, repo] = parts;
    if (!owner || !repo) return null;
    if (!REPO_SEGMENT.test(owner) || !REPO_SEGMENT.test(repo)) return null;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;

    return { fullName: `${owner}/${repo}`, url: `https://github.com/${owner}/${repo}` };
}

/**
 * Something the workspace is missing that its owner will want to know about
 * before they wonder why a button does nothing.
 *
 * Every one of these is a fact read off the repository, never an opinion about
 * it: "there is no dev script" is a gap, "this project should use pnpm" is not.
 */
export interface ImportGap {
    code:
        | 'unknown_stack'
        | 'no_manifest'
        | 'no_dev_script'
        | 'no_lockfile'
        | 'no_typecheck'
        | 'no_build'
        | 'no_tests'
        | 'archive_truncated';
    detail: string;
}

/** `workspaces.import_analysis`, and the body of `GET /workspaces/:id/analysis`. */
export interface WorkspaceImportAnalysis {
    repo: {
        url: string;
        fullName: string;
        branch: string;
        /** The commit the clone landed on, or null when it could not be read. */
        commit: string | null;
    };
    /** Every file the tree walk saw, before the body cap. */
    fileCount: number;
    /** How many container executions the read cost. */
    execCount: number;
    readMs: number;
    analysisMs: number;
    stack: {
        /** `stack-detector`'s answer: what to RUN. */
        id: StackDetection['stack'];
        /** `describeStack`'s answer: what it IS, in a sentence. */
        label: string;
        reason: string;
        languages: string[];
        frameworks: string[];
        packageManager: string | null;
        database: string | null;
        styling: string | null;
    };
    projectType: ProjectType;
    scripts: StackDetection['scripts'];
    devServer: StackDetection['devServer'];
    present: {
        routes: number;
        clientCalls: number;
        dbTables: number;
        auth: string | null;
        modules: string[];
    };
    gaps: ImportGap[];
    /** The whole static analysis, as the extend pipeline's context builder wants it. */
    analysis: AnalysisResult;
}

const LOCKFILES = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb'] as const;

/** Parse a manifest we may not have, without letting a bad one throw. */
function parseJson<T>(text: string | undefined): T | null {
    if (!text) return null;
    try {
        return JSON.parse(text) as T;
    } catch {
        return null;
    }
}

/**
 * The snapshot `stack-detector` reads, built from the inventory we already have.
 *
 * `files` is a Set of workspace-RELATIVE paths and it is allowed to be
 * truncated — the detector's own header says so, and says why: absence of a
 * deep path is never treated as evidence of anything.
 */
export function snapshotFromInventory(inventory: RepoInventory): WorkspaceSnapshot {
    const get = (p: string): string | null => inventory.contents.get(p) ?? null;
    return {
        files: new Set(inventory.files),
        packageJson: parseJson<PackageManifest>(inventory.contents.get('package.json')),
        manifests: {
            requirementsTxt: get('requirements.txt'),
            pyprojectToml: get('pyproject.toml'),
            goMod: get('go.mod'),
            appJson: get('app.json') ?? get('app.config.json'),
        },
    };
}

/**
 * What is missing, named so a person can act on it.
 *
 * Read off `stack-detector`'s recipe rather than re-derived, because the recipe
 * is what the GATES will actually run — a gap reported here and a gate skipped
 * later have to be the same fact or one of them is lying. The detector never
 * invents a command it cannot find (it will not synthesize `npx tsc --noEmit`),
 * and every skip it records carries its own reason, verbatim.
 */
export function gapsFor(detection: StackDetection, inventory: RepoInventory): ImportGap[] {
    const gaps: ImportGap[] = [];
    const files = new Set(inventory.files);

    if (detection.stack === 'unknown') {
        gaps.push({
            code: 'unknown_stack',
            detail:
                `Nothing here identifies a framework this platform knows how to boot ` +
                `(${detection.reason}). The workspace opens and the agent can work in it; ` +
                `the preview will not come up until there is a dev server to start.`,
        });
    }
    if (!files.has('package.json') && detection.packageManager === null) {
        gaps.push({
            code: 'no_manifest',
            detail: 'No package.json at the repository root, so there is no script list to read.',
        });
    }
    if (!detection.scripts.dev) {
        gaps.push({
            code: 'no_dev_script',
            detail:
                detection.devServer.label === 'none'
                    ? 'No dev or start script, and no static entry point either — nothing to boot.'
                    : `No dev or start script. The preview falls back to \`${detection.devServer.label}\`.`,
        });
    }
    if (files.has('package.json') && !LOCKFILES.some((l) => files.has(l))) {
        gaps.push({
            code: 'no_lockfile',
            detail:
                'No lockfile, so the install resolves whatever the registry serves today. ' +
                'What boots here may not be what boots on your machine.',
        });
    }
    for (const [gate, code] of [
        ['typecheck', 'no_typecheck'],
        ['build', 'no_build'],
        ['test', 'no_tests'],
    ] as const) {
        const plan = detection.verification.gates[gate];
        if (!plan.applicable && plan.skippedReason) {
            gaps.push({ code, detail: `${gate}: ${plan.skippedReason}` });
        }
    }
    if (inventory.truncated) {
        gaps.push({
            code: 'archive_truncated',
            detail:
                'The repository is larger than the read budget, so the analysis is based on ' +
                'a prefix of its files. The file list is complete; the contents are not.',
        });
    }
    return gaps;
}

export interface AnalyseImportedRepositoryArgs {
    containerId: string;
    exec: ContainerExec;
    repo: { url: string; fullName: string; branch: string; commit: string | null };
    appDir?: string;
}

/**
 * Clone already done, container still warm: read it once and describe it twice.
 *
 * Never throws. The failure mode that matters is the quiet one — an inventory
 * that comes back empty produces the analyser's own degraded result, a
 * `stack: 'unknown'` detection and an `unknown_stack` gap, which is exactly what
 * a caller should show a user whose repository could not be read.
 */
export async function analyseImportedRepository(
    args: AnalyseImportedRepositoryArgs,
): Promise<WorkspaceImportAnalysis> {
    const appDir = args.appDir ?? '/app';

    const readStart = Date.now();
    const inventory = await readRepoInventory(args.containerId, args.exec, appDir);
    const readMs = Date.now() - readStart;

    const analysisStart = Date.now();
    const analysis = await analyzeRepository(fileSystemFromInventory(inventory));
    const detection = detectStack(snapshotFromInventory(inventory));
    const analysisMs = Date.now() - analysisStart;

    return {
        repo: args.repo,
        fileCount: inventory.files.length,
        execCount: inventory.execCount,
        readMs,
        analysisMs,
        stack: {
            id: detection.stack,
            label: describeStack(analysis),
            reason: detection.reason,
            languages: analysis.stack.languages,
            frameworks: analysis.stack.frameworks,
            packageManager: detection.packageManager,
            database: analysis.stack.database,
            styling: analysis.stack.styling,
        },
        projectType: analysis.project_type,
        scripts: detection.scripts,
        devServer: detection.devServer,
        present: {
            routes: analysis.present.routes.length,
            clientCalls: analysis.present.client_calls.length,
            dbTables: analysis.present.db_schema.length,
            auth: analysis.present.auth?.scheme ?? null,
            modules: analysis.present.modules,
        },
        gaps: gapsFor(detection, inventory),
        analysis,
    };
}
