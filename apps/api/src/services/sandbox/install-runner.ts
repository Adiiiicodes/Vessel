// B-M2-02 — secure dependency-install / build runner for a CLONED user repo.
//
// A cloned repo's install step runs UNTRUSTED code: npm/pnpm/yarn `postinstall`
// hooks, pip `setup.py`, a Gemfile's native extensions — all author-controlled.
// The sandbox container is provisioned with the platform's secrets in its env
// (OPENROUTER_API_KEY, MINIO_ACCESS_KEY, INTERNAL_SHARED_SECRET, INTERNAL_TOKEN, …
// — the engines need them), so a naive `docker exec npm install` would hand every
// one of those to arbitrary author code. This module runs the install in a CLEAN
// environment (`env -i` + a tiny allowlist), under a hard per-step timeout, with
// `--ignore-scripts` on the first attempt so a malicious hook can't even fire
// before a scripts-free install has been tried. This is the key security gate.

import type { ClonedRepoRunner } from './dev-server.strategy.js';

/**
 * The ONLY environment variables an untrusted install/build step may see. Every
 * platform secret the container was provisioned with is stripped by `env -i`; we
 * re-add only these operational, non-secret vars. NONE of these is a credential —
 * keep it that way (the security test asserts no key looks secret-like).
 */
export const INSTALL_ENV_ALLOWLIST: Readonly<Record<string, string>> = Object.freeze({
  // System bin dirs only — deliberately NOT the container's full PATH (which
  // prepends engine-private venvs). Covers npm / node / python3 / pip / go / etc.
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/root', // a writable HOME so npm/pip caches resolve (matches the image user)
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  TERM: 'xterm',
});

/** POSIX single-quote a value for safe inclusion in a shell command. */
function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wrap an untrusted command so it runs with a CLEAN environment and a hard
 * wall-clock timeout. `env -i` empties the inherited env (dropping every platform
 * secret), the allowlist is re-added, `timeout` bounds the step, and the command
 * runs under an inner `sh -c`. `env` resolves `timeout` via the allowlisted PATH
 * it just set, so no platform PATH leaks in.
 */
export function buildCleanEnvCommand(
  command: string,
  opts: { timeoutSeconds: number; cwd?: string; allowlist?: Readonly<Record<string, string>> },
): string {
  const env = opts.allowlist ?? INSTALL_ENV_ALLOWLIST;
  const assignments = Object.entries(env)
    .map(([k, v]) => `${k}=${shSingleQuote(v)}`)
    .join(' ');
  const inner = opts.cwd ? `cd ${shSingleQuote(opts.cwd)} && ${command}` : command;
  const secs = Math.max(1, Math.floor(opts.timeoutSeconds));
  return `env -i ${assignments} timeout ${secs} sh -c ${shSingleQuote(inner)}`;
}

/**
 * Wrap a self-backgrounding dev-server boot command (`nohup … &`) so it starts
 * with a CLEAN environment — every platform secret stripped by `env -i`, only
 * the allowlist re-added. Unlike {@link buildCleanEnvCommand} there is NO
 * `timeout`: the dev server is long-lived and disowns itself, so a wall-clock
 * bound would either kill it or be meaningless. The boot is just as untrusted as
 * the install (it runs the cloned repo's own start script), so it MUST be
 * scrubbed too — otherwise the running user app inherits OPENROUTER_API_KEY,
 * MINIO_*, ANTON/DAX/IC secrets, POSTGRES_DSN, INTERNAL_TOKEN, … from the
 * container env.
 */
export function buildCleanEnvDetachedCommand(
  command: string,
  opts: { cwd?: string; allowlist?: Readonly<Record<string, string>> } = {},
): string {
  const env = opts.allowlist ?? INSTALL_ENV_ALLOWLIST;
  const assignments = Object.entries(env)
    .map(([k, v]) => `${k}=${shSingleQuote(v)}`)
    .join(' ');
  const inner = opts.cwd ? `cd ${shSingleQuote(opts.cwd)} && ${command}` : command;
  return `env -i ${assignments} sh -c ${shSingleQuote(inner)}`;
}

/** A throwaway probe command: print the clean env. Used to assert no secret leaks. */
export function cleanEnvProbeCommand(): string {
  return buildCleanEnvCommand('env', { timeoutSeconds: 5 });
}

/**
 * Build the dependency-install command for a detected runner, or null when the
 * runtime has nothing to install (static HTML / unknown). `ignoreScripts` adds
 * the package manager's flag where one exists (npm/yarn/pnpm/bun); pip/go/bundle
 * have no equivalent author-script vector at install time.
 */
export function buildInstallCommand(
  runner: Pick<ClonedRepoRunner, 'runtime' | 'packageManager'>,
  files: Set<string>,
  opts: { ignoreScripts: boolean },
): string | null {
  const ig = opts.ignoreScripts ? ' --ignore-scripts' : '';
  if (runner.runtime === 'node' && runner.packageManager) {
    switch (runner.packageManager) {
      case 'npm':
        // --legacy-peer-deps for the same ERESOLVE reason as the generated-app
        // install (cloned repos mix conflicting peer ranges just as often).
        return `npm install --no-audit --no-fund --legacy-peer-deps${ig}`;
      case 'yarn':
        return `yarn install${ig}`;
      case 'pnpm':
        return `pnpm install${ig}`;
      case 'bun':
        return `bun install${ig}`;
    }
  }
  if (
    runner.runtime === 'python-django' ||
    runner.runtime === 'python-fastapi' ||
    runner.runtime === 'python-flask' ||
    runner.runtime === 'python-generic'
  ) {
    if (files.has('requirements.txt')) return 'pip install --no-input -r requirements.txt';
    if (files.has('Pipfile')) return 'pip install --no-input pipenv && pipenv install --deploy --system';
    if (files.has('pyproject.toml')) return 'pip install --no-input .';
    return null;
  }
  if (runner.runtime === 'go') return 'go mod download';
  if (runner.runtime === 'ruby-rails') return 'bundle install';
  // static-html / unknown — nothing to install.
  return null;
}

/** Exec primitive: run a shell command in the container, capturing output + exit. */
export type ContainerExecFn = (
  shellCommand: string,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export interface InstallResult {
  /** False when the runtime has no install step (static HTML / unknown). */
  ran: boolean;
  ok: boolean;
  /** 1 = --ignore-scripts only; 2 = retried without --ignore-scripts. */
  attempts: number;
  exitCode: number;
  /** The command actually run on the LAST attempt (without the env-i wrapper), or null. */
  command: string | null;
  /** Tail of combined stdout+stderr (capped). Safe to log — produced under the clean env. */
  outputTail: string;
  reason?: 'no-install-step';
}

function tailOf(r: { stdout: string; stderr: string }, n = 2000): string {
  return `${r.stdout}\n${r.stderr}`.trim().slice(-n);
}

/**
 * Run the dependency install for a cloned repo securely. First attempt is
 * scripts-free (`--ignore-scripts`); if that fails — some native deps genuinely
 * need their build script — retry ONCE with scripts enabled, still in the clean
 * env + timeout. The exec primitive is injected so this is unit-testable without
 * a container.
 */
export async function runDependencyInstall(
  exec: ContainerExecFn,
  args: {
    runner: Pick<ClonedRepoRunner, 'runtime' | 'packageManager'>;
    files: Set<string>;
    cwd?: string;
    timeoutSeconds?: number;
  },
): Promise<InstallResult> {
  const timeoutSeconds = args.timeoutSeconds ?? 600;
  const cwd = args.cwd ?? '/app';

  const firstCmd = buildInstallCommand(args.runner, args.files, { ignoreScripts: true });
  if (!firstCmd) {
    return { ran: false, ok: false, attempts: 0, exitCode: 0, command: null, outputTail: '', reason: 'no-install-step' };
  }

  const r1 = await exec(buildCleanEnvCommand(firstCmd, { timeoutSeconds, cwd }));
  if (r1.exitCode === 0) {
    return { ran: true, ok: true, attempts: 1, exitCode: 0, command: firstCmd, outputTail: tailOf(r1) };
  }

  const secondCmd = buildInstallCommand(args.runner, args.files, { ignoreScripts: false });
  // Nothing new to try (no --ignore-scripts flag was added, or no command) → done.
  if (!secondCmd || secondCmd === firstCmd) {
    return { ran: true, ok: false, attempts: 1, exitCode: r1.exitCode, command: firstCmd, outputTail: tailOf(r1) };
  }

  const r2 = await exec(buildCleanEnvCommand(secondCmd, { timeoutSeconds, cwd }));
  return { ran: true, ok: r2.exitCode === 0, attempts: 2, exitCode: r2.exitCode, command: secondCmd, outputTail: tailOf(r2) };
}
