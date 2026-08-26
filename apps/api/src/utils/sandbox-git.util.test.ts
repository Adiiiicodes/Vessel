// The sandbox git guard. These pin the SHAPE of the emitted shell, because the
// production failure (session 3b85849c, partial_gen_analyze_failed:
// "repo-clone: scrub remote failed (exit 128): fatal: detected dubious ownership
// in repository at '/app'") was caused entirely by the shape of the previous
// guard: `git config --global --add safe.directory '*'` run as root, whose
// $HOME/.gitconfig the astra exec could not read.

import { describe, it, expect } from 'vitest';

import { sandboxGit, sandboxGitEnv, SANDBOX_GIT_CONFIG_BASE } from './sandbox-git.util.js';

describe('sandboxGit', () => {
    it('runs the requested git command, guard first', () => {
        const cmd = sandboxGit('-C /app rev-parse HEAD');
        expect(cmd.endsWith('git -C /app rev-parse HEAD')).toBe(true);
        expect(cmd.indexOf('GIT_CONFIG_GLOBAL')).toBeLessThan(cmd.indexOf('git -C /app'));
    });

    // The whole point: the exception must not depend on WHOSE home directory the
    // exec happens to inherit. `docker exec --user astra` keeps HOME=/root, so a
    // $HOME-based config is written where the running identity cannot read it.
    it('is HOME-independent — GIT_CONFIG_GLOBAL, never `git config --global`', () => {
        const cmd = sandboxGit('-C /app remote set-url origin https://github.com/o/r.git');
        expect(cmd).toContain('GIT_CONFIG_GLOBAL=');
        expect(cmd).not.toContain('--global');
        expect(cmd).not.toContain('$HOME');
        expect(cmd).not.toContain('~/');
    });

    // Every uid that touches the workspace (astra for the clone, root for the
    // delivery diff) needs its OWN readable copy — /tmp is a sticky world-writable
    // tmpfs, so one shared file would be unwritable for the second identity.
    it('gives each uid its own exception file under /tmp', () => {
        const cmd = sandboxGit('-C /app diff --name-status abc123');
        expect(cmd).toContain(`${SANDBOX_GIT_CONFIG_BASE}-$(id -u)`);
        expect(SANDBOX_GIT_CONFIG_BASE.startsWith('/tmp/')).toBe(true);
    });

    it('writes the safe.directory exception into that file, once', () => {
        const cmd = sandboxGit('-C /app rev-parse HEAD');
        expect(cmd).toContain('[safe]');
        expect(cmd).toContain('directory = *');
        // Idempotent: only written when missing/empty.
        expect(cmd).toContain('[ -s "$MD_GIT_CONFIG" ] ||');
        // A failed write degrades to "no global config", it never breaks the command.
        expect(cmd).toContain('2>/dev/null');
    });

    // `git -c safe.directory=…` reads like the tidiest fix and silently does
    // nothing: safe.directory is resolved through read_very_early_config(), which
    // ignores command-line and env-var config on purpose (git's own
    // t0033-safe-directory.sh: "ignoring safe.directory on the command line").
    it('does NOT rely on `-c safe.directory` (git ignores that scope for this key)', () => {
        const cmd = sandboxGit('-C /app ls-files --others');
        expect(cmd).not.toContain('-c safe.directory');
        expect(cmd).not.toContain('GIT_CONFIG_KEY');
    });

    // repo-clone's `run()` fails loudly on a non-zero exit; the setup statements
    // are `;`-separated so the status the caller sees is git's own.
    it('leaves git as the last command so its exit code is the one observed', () => {
        const cmd = sandboxGit('-C /app config --get remote.origin.url');
        const tail = cmd.slice(cmd.lastIndexOf(';') + 1).trim();
        expect(tail).toBe('git -C /app config --get remote.origin.url');
    });
});

describe('sandboxGitEnv', () => {
    it('exports the guard for a multi-git chain and ends ready to prepend', () => {
        const prefix = sandboxGitEnv();
        expect(prefix).toContain('export GIT_CONFIG_GLOBAL="$MD_GIT_CONFIG"');
        expect(prefix.endsWith('; ')).toBe(true);
        // Prepending must not swallow the caller's own chain semantics.
        expect(`${prefix}cd /app && git init`).toContain('cd /app && git init');
    });

    it('is the same guard sandboxGit uses', () => {
        expect(sandboxGit('status')).toBe(`${sandboxGitEnv()}git status`);
    });
});
