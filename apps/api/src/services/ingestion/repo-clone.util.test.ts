// Unit tests for cloneUserRepository — pure logic (no container), so they always
// run. The security-critical assertion: the token never survives in the remote
// URL after the scrub.

import { describe, it, expect, vi } from 'vitest';
import {
    cloneUserRepository,
    type ContainerExec,
    type ContainerExecResult,
} from './repo-clone.util.js';

function ok(stdout = ''): ContainerExecResult {
    return { stdout, stderr: '', exitCode: 0 };
}

describe('cloneUserRepository', () => {
    it('scrubs the token from the remote URL (private repo)', async () => {
        const TOKEN = 'ghs_secrettoken123';
        const SHA = 'a'.repeat(40);
        const commands: string[] = [];
        let remoteUrl = ''; // simulated git config remote.origin.url

        const exec: ContainerExec = vi.fn(
            async (_id: string, cmd: string): Promise<ContainerExecResult> => {
                commands.push(cmd);
                if (cmd.includes('git clone')) {
                    const m = /(https:\/\/\S+\.git)/.exec(cmd);
                    remoteUrl = m ? m[1] ?? '' : '';
                    return ok();
                }
                if (cmd.includes('remote set-url origin')) {
                    const m = /set-url origin (\S+)/.exec(cmd);
                    remoteUrl = m ? m[1] ?? remoteUrl : remoteUrl;
                    return ok();
                }
                if (cmd.includes('config --get remote.origin.url')) return ok(`${remoteUrl}\n`);
                if (cmd.includes('rev-parse HEAD')) return ok(`${SHA}\n`);
                return ok();
            },
        );
        const getInstallationToken = vi.fn(async () => TOKEN);

        const result = await cloneUserRepository(
            { exec, getInstallationToken },
            { containerId: 'c1', userId: 'u1', repoFullName: 'octocat/hello-world', branch: 'main' },
        );

        expect(result.baseCommitSha).toBe(SHA);
        // The clone command legitimately carried the token...
        expect(commands.some((c) => c.includes('git clone') && c.includes(TOKEN))).toBe(true);
        // ...but a scrub reset the remote to the tokenless URL...
        expect(
            commands.some(
                (c) =>
                    c.includes('remote set-url origin') &&
                    c.includes('https://github.com/octocat/hello-world.git') &&
                    !c.includes(TOKEN),
            ),
        ).toBe(true);
        // ...and the FINAL remote URL holds no token.
        expect(remoteUrl).toBe('https://github.com/octocat/hello-world.git');
        expect(remoteUrl).not.toContain(TOKEN);
        expect(remoteUrl).not.toContain('x-access-token');
        expect(getInstallationToken).toHaveBeenCalledWith('u1');
    });

    it('clones a public repo without resolving a token', async () => {
        const getInstallationToken = vi.fn(async () => 'unused');
        const calls: string[] = [];
        const exec: ContainerExec = vi.fn(
            async (_id: string, cmd: string): Promise<ContainerExecResult> => {
                calls.push(cmd);
                if (cmd.includes('rev-parse HEAD')) return ok(`${'b'.repeat(40)}\n`);
                if (cmd.includes('config --get remote.origin.url'))
                    return ok('https://github.com/octocat/hello-world.git\n');
                return ok();
            },
        );

        await cloneUserRepository(
            { exec, getInstallationToken },
            {
                containerId: 'c1',
                userId: 'u1',
                repoFullName: 'octocat/hello-world',
                branch: 'main',
                isPublic: true,
            },
        );

        expect(getInstallationToken).not.toHaveBeenCalled();
        expect(calls.join('\n')).not.toContain('x-access-token');
    });

    it('fails loudly and redacts the token when git clone fails', async () => {
        const TOKEN = 'ghs_leakytoken';
        const exec: ContainerExec = vi.fn(
            async (_id: string, cmd: string): Promise<ContainerExecResult> => {
                if (cmd.includes('git clone')) {
                    // git often echoes the (tokenized) URL in its error — must be redacted.
                    return {
                        stdout: '',
                        stderr: `fatal: could not read from https://x-access-token:${TOKEN}@github.com/octocat/nope.git`,
                        exitCode: 128,
                    };
                }
                return ok();
            },
        );

        await expect(
            cloneUserRepository(
                { exec, getInstallationToken: vi.fn(async () => TOKEN) },
                { containerId: 'c1', userId: 'u1', repoFullName: 'octocat/nope', branch: 'main' },
            ),
        ).rejects.toThrow(/git clone failed/);

        // The token must NOT appear in the thrown error.
        await cloneUserRepository(
            { exec, getInstallationToken: vi.fn(async () => TOKEN) },
            { containerId: 'c1', userId: 'u1', repoFullName: 'octocat/nope', branch: 'main' },
        ).catch((err: unknown) => {
            expect(err).toBeInstanceOf(Error);
            expect((err as Error).message).not.toContain(TOKEN);
            expect((err as Error).message).toContain('***');
        });
    });

    it('rejects an injection-laden repoFullName before running anything', async () => {
        const exec = vi.fn();
        await expect(
            cloneUserRepository(
                { exec, getInstallationToken: vi.fn() },
                { containerId: 'c1', userId: 'u1', repoFullName: 'octocat/hello;rm -rf /', branch: 'main' },
            ),
        ).rejects.toThrow(/invalid repoFullName/);
        expect(exec).not.toHaveBeenCalled();
    });

    it('rejects an injection-laden branch', async () => {
        const exec = vi.fn();
        await expect(
            cloneUserRepository(
                { exec, getInstallationToken: vi.fn() },
                { containerId: 'c1', userId: 'u1', repoFullName: 'octocat/hello-world', branch: 'main; echo hi' },
            ),
        ).rejects.toThrow(/invalid branch/);
        expect(exec).not.toHaveBeenCalled();
    });
});
