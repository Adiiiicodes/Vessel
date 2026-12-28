// container-exec.ts (T109) — one `docker exec` with argv, an identity, an
// environment and optionally stdin.
//
// WHY NOT `ContainerService.execCaptureAsUser`. That helper takes a SHELL STRING
// (`sh -c '<command>'`) and offers no stdin and no environment. This edge needs
// all three of the things it does not have, and needs them for the same reason:
//
//   ARGV, because a branch name and a remote both come from a client. A shell
//   string means quoting, and quoting is where `; rm -rf /` gets in.
//
//   STDIN, because the askpass helper's CONTENT IS THE TOKEN. Passing it as an
//   argument would put a GitHub installation token in `docker exec`'s argv —
//   visible in `ps` inside the container for the life of the exec, and in this
//   process's own memory in a shape a crash dump would carry. Over stdin it
//   never becomes an argument of anything.
//
//   ENV, because `GIT_ASKPASS` and `GIT_TERMINAL_PROMPT=0` are how git is told
//   where to ask and told never to ask a terminal. The env carries the PATH of
//   the helper and never the token itself.
//
// The identity is `vessel` (uid 1100), which owns `/app`. A root `git commit`
// would leave `.git` objects the workspace's own user cannot write, and that
// failure surfaces later as a mystery permissions error in somebody's project.

import type Dockerode from 'dockerode';
import { resolveSandboxContainer } from '../sandbox/container-launcher.js';
import { WORKSPACE_USER } from '../sandbox/workspace-user.js';
import { boundedExec } from '../sandbox/bounded-exec.js';
import { scrubbedArgv } from '../sandbox/exec-env.js';

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** True when stdout hit `maxOutputBytes`. The rest was drained, not read. */
  truncated: boolean;
}

export interface ExecOptions {
  /** The command, one element per argument. NEVER a shell string. */
  argv: string[];
  /** `KEY=value` entries. The push's askpass PATH lives here; a token never does. */
  env?: string[];
  /** Written to the process's stdin and then closed. */
  stdin?: string;
  /** Working directory inside the container. */
  cwd?: string;
  /**
   * Stop accumulating stdout past this many bytes.
   *
   * The stream is still DRAINED — dockerode's exec does not finish until it
   * ends, and abandoning it leaks the connection — but the bytes past the cap
   * are dropped rather than joined into a JavaScript string. A first push of a
   * repository with a checked-in dataset produces a diff nobody wants in memory.
   */
  maxOutputBytes?: number;
  /** Give up after this long. Default {@link DEFAULT_SCM_EXEC_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * ONE COMMAND, RUN SOMEWHERE, as a value.
 *
 * `execInWorkspace` below is the only implementation this platform ships and
 * the only one it constructs — `docker exec` into a workspace container, as the
 * sandbox user. The TYPE exists so the transport can be named in a signature
 * rather than passed as a Dockerode handle that every layer has to forward: the
 * askpass helper and the git commands both need "run this argv over there", and
 * neither of them needs a Docker client to say so.
 *
 * It is also the seam the push path is provable through. See `ScmDeps.exec`.
 */
export type WorkspaceExec = (containerId: string, options: ExecOptions) => Promise<ExecResult>;

/** 12 MiB. A source diff is kilobytes; this is the "somebody committed a CSV"
 *  bound, and hitting it is REPORTED rather than silently absorbed. */
export const DEFAULT_MAX_OUTPUT = 12 * 1024 * 1024;

/** 10 minutes. The slowest legitimate command here is a first push of a large
 *  repository; a git that has said nothing for longer than that is hung. */
export const DEFAULT_SCM_EXEC_TIMEOUT_MS = 600_000;

/**
 * Run one command inside a workspace container as the sandbox user.
 *
 * A NON-ZERO EXIT IS NOT AN EXCEPTION. Every caller here branches on the code —
 * `git diff` exits 1 for "they differ", `git rev-parse` exits 128 for an unborn
 * HEAD — and turning those into throws would mean a try/catch per call and a
 * lost exit code. Only the transport failing throws.
 */
export async function execInWorkspace(
  docker: Dockerode,
  containerId: string,
  options: ExecOptions,
): Promise<ExecResult> {
  // SCRUBBED (exec-env.ts): git in /app runs whatever a tenant-written
  // `.git/config` names — an alias, a hook, `core.fsmonitor` — and an exec
  // inherits the container's create-time env, provider key and agent password
  // included. The askpass `Env` below is added by Docker and survives the scrub.
  //
  // BOUNDED (bounded-exec.ts): a `git push` to a remote that accepts the
  // connection and then says nothing used to hold this request until the
  // process restarted.
  const r = await boundedExec(
    () => resolveSandboxContainer(docker, containerId),
    {
      cmd: scrubbedArgv(options.argv),
      user: WORKSPACE_USER,
      cwd: options.cwd,
      env: options.env,
      stdin: options.stdin,
      maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT,
      // Drained and dropped past the cap, and REPORTED: see `maxOutputBytes`.
      onOverflow: 'truncate',
    },
    { timeoutMs: options.timeoutMs ?? DEFAULT_SCM_EXEC_TIMEOUT_MS },
  );
  return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode ?? -1, truncated: r.truncated };
}
