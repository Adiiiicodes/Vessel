// Sandbox git guard — build a git command that works inside a sandbox container
// no matter WHICH uid the docker exec runs as.
//
// ── ROOT CAUSE (prod 03:49 IST, session 3b85849c, partial_gen_analyze_failed) ──
// `git -C /app remote set-url origin …` (repo-clone's SCRUB step) died with
//   fatal: detected dubious ownership in repository at '/app'
// The clone right before it SUCCEEDED, and both ran as the same user (astra, uid
// 1100 — FIX-P3b, 040a5e3). That is not a contradiction: `git clone` creates its
// destination and never runs git's ownership check, while every command that has
// to DISCOVER the repo does. Git validates the gitfile, the WORKTREE and the
// gitdir, and refuses if any of them belongs to another uid.
//
// /app is baked by the image as ROOT-owned mode 1777 (sandbox-base/Dockerfile:
// `mkdir -p /app && chmod 1777 /app`) and nothing in the sandbox can chown it
// (CapDrop: ALL — no CAP_CHOWN, no CAP_FOWNER). So after an astra clone the
// worktree /app is root-owned while /app/.git is astra-owned, and the ownership
// check fails in BOTH directions:
//   • astra (clone, scrub, rev-parse)          → worktree /app is root's  → exit 128
//   • root  (collectChangeSet's diff/ls-files) → gitdir /app/.git is astra's
// The root side is worse than loud: those reads end in `|| true`, so a rejected
// repo silently yields an EMPTY delivered PR.
//
// ── WHY THE EXISTING GUARD MISSED IT ──
// 040a5e3 registered the exception with `git config --global --add safe.directory
// '*'` executed as ROOT. `--global` means $HOME/.gitconfig, and a `docker exec`
// that sets `User` does NOT re-resolve HOME — it inherits the container's env,
// where HOME=/root (the sandbox's PID 1 runs as root; sandbox-base/agent-server.sh
// documents exactly the same trap for setpriv: "does NOT reset HOME (it stays
// /root …)"). The exception therefore landed in /root/.gitconfig, mode 0700, which
// astra cannot even read — and git ignores an unreadable config file silently.
// The identity that actually runs the clone never saw it.
//
// ── SHAPE ──
// Carry the exception in the ENVIRONMENT of each git command, via GIT_CONFIG_GLOBAL
// pointing at a per-uid file the prefix creates on demand:
//   • HOME-independent   — GIT_CONFIG_GLOBAL replaces $HOME/.gitconfig outright, so
//     it cannot land in the wrong home.
//   • identity-independent — the filename carries `id -u` and /tmp is a
//     world-writable tmpfs (container-launcher HostConfig.Tmpfs), so every uid
//     writes and reads its own copy; the sticky bit never gets in the way.
//   • stateless — nothing has to be registered per container first, so this still
//     holds on a RESUMED container, where the delivery path reads /app in a
//     container that never ran the clone.
//   • narrower than what it replaces — it applies to the git commands WE issue
//     instead of persisting a trust-everything config in the container.
//
// NOT `git -c safe.directory=…`: that shape looks cleaner but does not work.
// safe.directory is read through git's read_very_early_config(), which sets
// ignore_cmdline — deliberately, so an untrusted repo cannot smuggle the exception
// in — and git's own t0033-safe-directory.sh pins it with the cases "ignoring
// safe.directory on the command line" and "… in the environment" (GIT_CONFIG_KEY_*
// counts as command scope too). Only system and global scope are honoured, and
// GIT_CONFIG_GLOBAL is global scope.

/** Per-uid git config file holding the safe.directory exception (uid appended). */
export const SANDBOX_GIT_CONFIG_BASE = '/tmp/.md-git-safe';

/**
 * Shell statements that create the running uid's exception file (once) and export
 * GIT_CONFIG_GLOBAL at it, so EVERY git command later in the same `sh -c` string
 * inherits it. Use this for a multi-git chain; use `sandboxGit` for a single one.
 *
 * Ends in `; ` so it can be prepended to any command. It never fails the chain: a
 * config file that cannot be written just leaves git with an empty global config
 * (today's behaviour) instead of breaking the command outright.
 */
export function sandboxGitEnv(): string {
    return (
        `MD_GIT_CONFIG="${SANDBOX_GIT_CONFIG_BASE}-$(id -u)"; ` +
        `[ -s "$MD_GIT_CONFIG" ] || printf '[safe]\\n\\tdirectory = *\\n' > "$MD_GIT_CONFIG" 2>/dev/null; ` +
        `export GIT_CONFIG_GLOBAL="$MD_GIT_CONFIG"; `
    );
}

/**
 * Wrap `git <args>` so it trusts the sandbox workspace whatever uid runs it.
 *
 * Every git command core-services runs against a container's /app must go through
 * this — the clone, the scrub, the base-SHA read and the delivery-time diff — so a
 * mixed-ownership workspace can never reject one of them. The exit status of the
 * result is the git command's own (the setup statements are `;`-separated), so
 * callers that check exitCode still see git's.
 */
export function sandboxGit(args: string): string {
    return `${sandboxGitEnv()}git ${args}`;
}
