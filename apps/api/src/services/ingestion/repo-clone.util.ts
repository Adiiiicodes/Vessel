// Repo clone util — clone a user's GitHub repo into /app inside a sandbox
// container, record the base commit, and SCRUB the auth token from git config.
//
// Security: the GitHub App installation token authenticates the clone, then the
// remote is reset to a tokenless https URL so it never persists in .git/config.
// (Token-in-argv hardening via GIT_ASKPASS is deferred to B-M5-05.) Any error
// message is token-redacted before it propagates. Public repos clone with no token.
//
// Decoupled from ContainerService via an injected `exec` fn (the production wiring
// in pipeline.service.ts passes the container exec primitive); keeps this unit
// testable without a real container.
//
// Ownership: the clone runs as the workspace owner (astra, uid 1100 — FIX-P3b),
// but /app itself is baked ROOT-owned, so every git command AFTER the clone has to
// carry the safe.directory exception or git rejects the repo with exit 128. That
// is what `sandboxGit` is for — see its file for the full root cause.

import { sandboxGit } from '../../utils/sandbox-git.util.js';

const APP_DIR = '/app';
const GITHUB_HOST = 'github.com';
const CLONE_DEPTH = 50;

export interface ContainerExecResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

/** Runs a shell command inside the given container, capturing output. */
export type ContainerExec = (
    containerId: string,
    command: string,
) => Promise<ContainerExecResult>;

export interface RepoCloneDeps {
    exec: ContainerExec;
    /** Resolves a GitHub App installation token for the user (private repos). */
    getInstallationToken: (userId: string) => Promise<string>;
}

export interface CloneUserRepositoryArgs {
    containerId: string;
    userId: string;
    /** "owner/repo". */
    repoFullName: string;
    branch: string;
    /** Public repos clone without a token. */
    isPublic?: boolean;
}

export interface CloneResult {
    baseCommitSha: string;
}

const REPO_FULL_NAME_RE = /^[\w.-]+\/[\w.-]+$/;
const BRANCH_RE = /^[\w./-]+$/;

function tokenlessUrl(repoFullName: string): string {
    return `https://${GITHUB_HOST}/${repoFullName}.git`;
}

function authedUrl(repoFullName: string, token: string): string {
    return `https://x-access-token:${token}@${GITHUB_HOST}/${repoFullName}.git`;
}

async function run(
    exec: ContainerExec,
    containerId: string,
    command: string,
    context: string,
): Promise<ContainerExecResult> {
    const result = await exec(containerId, command);
    if (result.exitCode !== 0) {
        const detail = (result.stderr.trim() || result.stdout.trim() || 'no output').slice(0, 2000);
        throw new Error(`repo-clone: ${context} failed (exit ${result.exitCode}): ${detail}`);
    }
    return result;
}

/**
 * Clone `repoFullName`@`branch` into /app inside `containerId`, returning the
 * base commit SHA. Scrubs the token from the remote afterward. Fails loudly on
 * any git error (token-redacted).
 */
export async function cloneUserRepository(
    deps: RepoCloneDeps,
    args: CloneUserRepositoryArgs,
): Promise<CloneResult> {
    const { exec } = deps;
    const { containerId, userId, repoFullName, branch, isPublic = false } = args;

    // Validate inputs — these are interpolated into a shell command, so reject
    // anything outside the safe charset (defense against injection).
    if (!REPO_FULL_NAME_RE.test(repoFullName)) {
        throw new Error(`repo-clone: invalid repoFullName '${repoFullName}'`);
    }
    if (!BRANCH_RE.test(branch)) {
        throw new Error(`repo-clone: invalid branch '${branch}'`);
    }

    const tokenless = tokenlessUrl(repoFullName);
    let token: string | null = null;
    let cloneUrl = tokenless;
    if (!isPublic) {
        token = await deps.getInstallationToken(userId);
        cloneUrl = authedUrl(repoFullName, token);
    }

    try {
        // Shallow-clone the requested branch directly: a shallow single-branch
        // clone can't `git checkout` an unfetched branch, so fetch it at clone time.
        await run(
            exec,
            containerId,
            sandboxGit(
                `clone --depth ${CLONE_DEPTH} --branch ${branch} --single-branch ${cloneUrl} ${APP_DIR}`,
            ),
            'git clone',
        );

        // SCRUB: reset the remote to the tokenless URL so the token never persists.
        // First command that DISCOVERS the repo, hence the first to hit git's
        // ownership check — production died exactly here before the guard existed.
        await run(
            exec,
            containerId,
            sandboxGit(`-C ${APP_DIR} remote set-url origin ${tokenless}`),
            'scrub remote',
        );

        // Defense-in-depth: confirm the token is gone from the remote URL.
        const remote = await run(
            exec,
            containerId,
            sandboxGit(`-C ${APP_DIR} config --get remote.origin.url`),
            'read remote',
        );
        if (remote.stdout.includes('x-access-token') || (token !== null && remote.stdout.includes(token))) {
            throw new Error('repo-clone: token still present in remote URL after scrub');
        }

        const head = await run(
            exec,
            containerId,
            sandboxGit(`-C ${APP_DIR} rev-parse HEAD`),
            'rev-parse HEAD',
        );
        const baseCommitSha = head.stdout.trim();
        if (!/^[0-9a-f]{40}$/.test(baseCommitSha)) {
            throw new Error(`repo-clone: unexpected base commit sha '${baseCommitSha}'`);
        }

        return { baseCommitSha };
    } catch (err) {
        // Never let the token leak through an error (git may echo the clone URL).
        if (token !== null && err instanceof Error && err.message.includes(token)) {
            err.message = err.message.split(token).join('***');
        }
        throw err;
    }
}
