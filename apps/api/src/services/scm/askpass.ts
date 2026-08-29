// askpass.ts (T109) — how a GitHub token reaches `git push` without ever being
// an argument, an environment value, or a line in the repository.
//
// ── THE FOUR PLACES A TOKEN NORMALLY LEAKS, AND WHAT IS DONE ABOUT EACH ──────
//
// 1. THE URL. `git push https://x-access-token:<TOKEN>@github.com/o/r` is the
//    common recipe and it is the worst one: the token is in `docker exec`'s
//    argv (readable in `ps` inside the container), in git's own trace output, in
//    any error message git prints about the remote, and — if the URL is ever
//    written with `git remote set-url` — in `.git/config`, from which it is
//    pushed to the remote on the next commit that touches it. T108's clone path
//    already has to SCRUB `.git/config` afterwards for exactly this reason.
//    Nothing here builds such a URL.
//
// 2. THE ENVIRONMENT. `GIT_PASSWORD` is not a thing, but people invent
//    equivalents. The env here carries `GIT_ASKPASS=<path>` — a PATH, not a
//    secret — plus two flags. `/proc/<pid>/environ` inside the container is
//    readable by the process's own user, so a token there would be readable by
//    every process the sandbox user runs, including the agent.
//
// 3. THE LOG. Nothing on this path logs a command line. `git push --porcelain`'s
//    stdout is machine output about refs; its stderr is progress. Neither can
//    contain the token, because git never saw it as text it holds — it read it
//    from a helper's stdout and handed it to the transport.
//
// 4. THE FILE, LEFT BEHIND. The helper is written into `/tmp` — NOT into `/app`,
//    which is the git worktree and the thing being pushed — with `umask 077` so
//    it is `0700` from the instant it exists (never a window at 0644), owned by
//    the `vessel` user because that is who the exec runs as, and it is removed
//    in a `finally` that runs on success, on failure and on a thrown transport
//    error alike. `/tmp` is inside the container and the container is per
//    workspace, so the blast radius of a leaked helper is the workspace whose
//    token it is.
//
// ── WHY A SCRIPT AND NOT `GIT_CONFIG` CREDENTIALS ────────────────────────────
//
// `GIT_ASKPASS` is git's own supported seam: git runs the named program once per
// prompt, passes the prompt TEXT as argv[1], and reads the answer off stdout.
// The alternative — a `credential.helper` — writes to a store and is a thing
// that persists; askpass is asked and forgotten. `GIT_TERMINAL_PROMPT=0` is what
// stops git falling back to a tty when the helper answers nothing: without it, a
// misconfigured push hangs until the exec times out rather than failing.

import { randomBytes } from 'node:crypto';
import type Dockerode from 'dockerode';
import { execInWorkspace } from './container-exec.js';

/** The username half of a GitHub App installation token's basic auth. Not a
 *  secret — GitHub documents it — and it is what makes the token the password. */
export const ASKPASS_USERNAME = 'x-access-token';

export interface AskpassHandle {
  /** The in-container path, which is what goes in `GIT_ASKPASS`. */
  path: string;
  /** The env for the git command that will use it. Carries no credential. */
  env: string[];
}

/**
 * The helper's own text.
 *
 * git calls it with the PROMPT as `$1`. Two prompts are possible over https:
 * `Username for 'https://github.com': ` and `Password for '…': `, so the script
 * answers both — matching on `Username` rather than on `Password`, because the
 * password prompt's text varies with the URL and the username prompt's does not.
 * Anything unrecognised gets the token, which is the safe default: an
 * unanswered prompt with `GIT_TERMINAL_PROMPT=0` is a hang, not a refusal.
 *
 * Exported for its test. The test asserts the token is in the SCRIPT and in no
 * argv and no env, which is the whole property this module exists to have.
 */
export function askpassScript(token: string): string {
  return [
    '#!/bin/sh',
    '# Written by Vessel for one push and deleted immediately after it.',
    'case "$1" in',
    `  *[Uu]sername*) printf '%s\\n' '${ASKPASS_USERNAME}' ;;`,
    `  *) printf '%s\\n' '${token}' ;;`,
    'esac',
  ].join('\n');
}

/**
 * The command that writes the helper.
 *
 * `umask 077` BEFORE the redirect, so the file is 0700 from creation — a
 * `chmod` afterwards leaves a window, however short, in which the token is
 * world-readable inside the container. The `chmod` is still there because umask
 * cannot ADD the execute bit and git has to be able to run the file.
 *
 * The path is `$1`, passed as an argument to `sh`, rather than interpolated into
 * the script text. The nonce is hex and could not be hostile, and doing it the
 * safe way costs nothing and cannot rot into the unsafe way.
 *
 * Exported so the test can read the argv without a docker daemon.
 */
export function writeHelperArgv(path: string): string[] {
  return ['sh', '-c', 'umask 077; cat > "$1" && chmod 700 "$1"', 'sh', path];
}

/** The command that removes it. `-f` so a helper that was never written is not
 *  an error on the failure path. */
export function removeHelperArgv(path: string): string[] {
  return ['rm', '-f', '--', path];
}

/**
 * Write a per-push askpass helper into the container.
 *
 * A NONCE PER PUSH, never a fixed name. Two people pushing the same workspace at
 * the same moment would otherwise share one file: the second write would replace
 * the first's token mid-push, and the first's `finally` would delete the
 * second's helper out from under a live push.
 */
export async function createAskpass(
  docker: Dockerode,
  containerId: string,
  token: string,
): Promise<AskpassHandle> {
  const path = `/tmp/vessel-askpass-${randomBytes(12).toString('hex')}`;

  const res = await execInWorkspace(docker, containerId, {
    argv: writeHelperArgv(path),
    // THE TOKEN TRAVELS ON STDIN. It is never an argument of `sh`, of `cat`, or
    // of `docker exec`.
    stdin: askpassScript(token),
  });
  if (res.exitCode !== 0) {
    throw new Error(`could not write the askpass helper (exit ${res.exitCode})`);
  }

  return {
    path,
    env: [
      `GIT_ASKPASS=${path}`,
      // Never fall back to a terminal. Without this a push whose helper answered
      // nothing HANGS until the exec times out instead of failing in a second.
      'GIT_TERMINAL_PROMPT=0',
      // Ignore any credential store the image or the user's `.gitconfig` names,
      // so this push authenticates with THIS token and nothing else — and so it
      // cannot accidentally write one into a store.
      'GIT_CONFIG_NOSYSTEM=1',
    ],
  };
}

/**
 * Remove the helper.
 *
 * BEST EFFORT AND NEVER THROWS, because it is called from a `finally`: an
 * exception here would replace the real error — the reason the push failed —
 * with "could not delete a temporary file", and the caller would lose the only
 * information worth having. The failure is returned so the caller can log it
 * loudly, which it does: a helper left behind is a token on a filesystem.
 */
export async function destroyAskpass(
  docker: Dockerode,
  containerId: string,
  handle: AskpassHandle,
): Promise<{ removed: boolean; error?: unknown }> {
  try {
    const res = await execInWorkspace(docker, containerId, { argv: removeHelperArgv(handle.path) });
    return { removed: res.exitCode === 0 };
  } catch (error) {
    return { removed: false, error };
  }
}
