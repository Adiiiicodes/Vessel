// Scrub secrets out of the pipeline's host `docker exec`s (audit 2026-12-28, item 4).
//
// > [!warning] DEFENCE IN DEPTH ONLY — this does not close the audit item.
// > COVERED:
// >   - `makeExec` (services/run/exec.ts), the seam the run pipeline's installs,
// >     gates and dev-server starts go through.
// >   - container.service.ts `execInContainer` / `execInContainerCheck` /
// >     `execAsUser` / `execCapture` / `execCaptureAsUser` / `execDetached`
// >     (restartDevServer runs the user's dev script; clone and analysis of an
// >     imported repo; the introspector boots a cloned repo's dev server).
// >   - scm/container-exec.ts `execInWorkspace` (git in /app, where a
// >     tenant-written .git/config runs arbitrary code) — argv form, `scrubbedArgv`.
// > DELIBERATELY NOT SCRUBBED: `restartOpencode`'s exec. It is the platform's own
// >   command against the agent process, which needs its key and password.
// > SCRUBBED AGAINST `env` ONLY, by their own copies of this list:
// >   - the workbench terminal: the harness PTY (packages/astra/src/pty) and the
// >     hub's docker-exec fallback (apps/hub/internal/pty). The shell's own
// >     environment is clean; the secrets are still one read away, because the
// >     shell runs as the same uid as the harness and as PID 1's children:
// >     `tr '\0' '\n' < /proc/<harness pid>/environ` prints them.
// > NOT CLOSED BY ANY OF THE ABOVE: every scrub here cleans the environment a
// > command STARTS with, never what it can read from a neighbour's /proc. With
// > the model gateway on, the provider key in the container is only a
// > container-bound token, but EXA_API_KEY is still the platform's real key and
// > ASTRA_SERVER_PASSWORD still drives the agent. A secret that is never in the
// > container cannot be read from it by any path: web search has to be proxied
// > through the API the way the provider key now is, or the harness has to run
// > under a uid the terminals and dev servers do not share.
//
// WHY A COMMAND PREFIX. Docker merges an exec's `Env` onto the container's
// create-time env and can only ADD names, never remove them, so a `-e` allowlist
// scrubs nothing. And the container env is what every exec inherits (PID 1's
// later `unset` does not matter to an exec). The only thing that works without
// touching the image is to unset the names inside the exec's own shell, before
// the command runs.
//
// A DENYLIST, not `env -i` + allowlist: image ENV (PATH, the proxy variables,
// the harness's own settings) must survive, and a dev server that boots with a
// stripped PATH fails in a way nothing here would notice.
//
// The list is the secret names the launcher injects today PLUS the names older
// containers still carry. A test in container-launcher.test.ts fails when the
// launcher injects a secret-shaped name that is missing here.
//
// NOT isolation: the agent runs as the workspace user, like the dev servers, so
// a process that reads /proc/<agent pid>/environ still sees the keys. Closing
// that needs the key-hiding model gateway, which keeps the provider key out of
// the container altogether.

export const EXEC_SCRUBBED_ENV_NAMES: readonly string[] = [
  // injected today (container-launcher.ts buildEnvVars)
  'OPENROUTER_API_KEY',
  'DEEPINFRA_API_KEY',
  'EXA_API_KEY',
  'ASTRA_SERVER_PASSWORD',
  // the harness's other provider-key names and its gateway token: not injected
  // by this launcher, listed so a route change cannot leak one through an exec
  'DEEPSEEK_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'MOONSHOT_API_KEY',
  'ASTRA_BROKER_TOKEN',
  // removed in T043, still present in containers created before it
  'INTERNAL_TOKEN',
  'INTERNAL_SHARED_SECRET',
  'REDIS_URL',
  'POSTGRES_DSN',
  'MINIO_ACCESS_KEY',
  'MINIO_SECRET_KEY',
  'EXPO_TOKEN',
  'NGROK_AUTHTOKEN',
];

const UNSET_PREFIX = `unset ${EXEC_SCRUBBED_ENV_NAMES.join(' ')} 2>/dev/null; `;

/** `shellCommand` preceded by an `unset` of every secret. Keeps the `['sh', '-c', x]` exec shape. */
export function scrubbedShell(shellCommand: string): string {
  return UNSET_PREFIX + shellCommand;
}

/** The `Cmd` for a scrubbed `sh -c` exec. */
export function shellCmd(shellCommand: string): string[] {
  return ['sh', '-c', scrubbedShell(shellCommand)];
}

/**
 * The argv-form scrub, for execs that must not go through a shell (the SCM edge:
 * a branch name in a shell string is where `; rm -rf /` gets in). `env -u NAME …
 * argv` unsets the same names and then execs the command; an exec's own `Env`
 * (GIT_ASKPASS) is applied by Docker before `env` runs and survives, because
 * only the listed names are removed. `-u` is in both coreutils and busybox.
 */
export function scrubbedArgv(argv: readonly string[]): string[] {
  return ['env', ...EXEC_SCRUBBED_ENV_NAMES.flatMap((name) => ['-u', name]), ...argv];
}
