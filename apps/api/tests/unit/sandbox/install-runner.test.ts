import { describe, it, expect, vi } from 'vitest';
import {
  INSTALL_ENV_ALLOWLIST,
  buildCleanEnvCommand,
  buildCleanEnvDetachedCommand,
  cleanEnvProbeCommand,
  buildInstallCommand,
  runDependencyInstall,
  type ContainerExecFn,
} from '../../../src/services/sandbox/install-runner.js';

describe('INSTALL_ENV_ALLOWLIST', () => {
  it('contains no secret-like keys (the whole point of the gate)', () => {
    for (const key of Object.keys(INSTALL_ENV_ALLOWLIST)) {
      expect(key).not.toMatch(/SECRET|TOKEN|KEY|PASSWORD|OPENROUTER|MINIO|ANTON|DAX|AWS|CREDENTIAL/i);
    }
  });
  it('is exactly the operational vars (PATH/HOME/LANG/LC_ALL/TERM)', () => {
    expect(Object.keys(INSTALL_ENV_ALLOWLIST).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH', 'TERM']);
  });
  it('PATH does not include engine-private venvs', () => {
    expect(INSTALL_ENV_ALLOWLIST.PATH).not.toContain('/opt/dax');
    expect(INSTALL_ENV_ALLOWLIST.PATH).not.toContain('/opt/anton');
  });
});

describe('buildCleanEnvCommand', () => {
  it('strips inherited env with env -i and re-adds only the allowlist', () => {
    const cmd = buildCleanEnvCommand('npm install', { timeoutSeconds: 600 });
    expect(cmd.startsWith('env -i ')).toBe(true);
    expect(cmd).toContain("PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'");
    expect(cmd).toContain("HOME='/root'");
    expect(cmd).toContain("LANG='C.UTF-8'");
    // No inherited/secret var names appear anywhere.
    expect(cmd).not.toMatch(/OPENROUTER|MINIO|ANTON|SECRET|TOKEN/i);
  });
  it('bounds the step with timeout (floored, min 1s)', () => {
    expect(buildCleanEnvCommand('x', { timeoutSeconds: 600 })).toContain('timeout 600 sh -c');
    expect(buildCleanEnvCommand('x', { timeoutSeconds: 0.4 })).toContain('timeout 1 sh -c');
  });
  it('runs the command under an inner sh -c, single-quoted', () => {
    const cmd = buildCleanEnvCommand('npm install && echo done', { timeoutSeconds: 5 });
    expect(cmd).toContain(`sh -c 'npm install && echo done'`);
  });
  it('prepends cd <cwd> inside the clean shell when cwd is given', () => {
    const cmd = buildCleanEnvCommand('npm install', { timeoutSeconds: 5, cwd: '/app' });
    expect(cmd).toContain(`sh -c 'cd '\\''/app'\\''`);
  });
  it('escapes single quotes in the command (no shell breakout)', () => {
    const cmd = buildCleanEnvCommand(`echo 'hi'`, { timeoutSeconds: 5 });
    // the inner single-quote is escaped as '\'' — the outer wrapper stays intact
    expect(cmd).toContain(`'\\''`);
    expect(cmd.startsWith('env -i ')).toBe(true);
  });
  it('cleanEnvProbeCommand probes the env under the clean wrapper', () => {
    const p = cleanEnvProbeCommand();
    expect(p.startsWith('env -i ')).toBe(true);
    expect(p).toContain(`sh -c 'env'`);
  });
});

describe('buildCleanEnvDetachedCommand (dev-server boot scrub)', () => {
  const boot = 'nohup npm run dev > /app/.dev.log 2>&1 &';

  it('strips inherited env with env -i and re-adds only the allowlist', () => {
    const cmd = buildCleanEnvDetachedCommand(boot, { cwd: '/app' });
    expect(cmd.startsWith('env -i ')).toBe(true);
    expect(cmd).toContain("PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'");
    expect(cmd).toContain("HOME='/root'");
    // SECURITY: no platform secret name may appear in the boot command.
    expect(cmd).not.toMatch(/OPENROUTER|MINIO|ANTON|DAX|POSTGRES|SECRET|TOKEN|REDIS/i);
  });

  it('does NOT add a timeout (the dev server is long-lived)', () => {
    expect(buildCleanEnvDetachedCommand(boot, { cwd: '/app' })).not.toContain('timeout ');
  });

  it('prepends cd <cwd> and keeps the self-backgrounding command intact', () => {
    const cmd = buildCleanEnvDetachedCommand(boot, { cwd: '/app' });
    expect(cmd).toContain(`sh -c 'cd '\\''/app'\\''`);
    expect(cmd).toContain('nohup npm run dev');
    expect(cmd.trimEnd().endsWith(`&'`)).toBe(true);
  });
});

describe('buildInstallCommand', () => {
  const node = (pm: 'npm' | 'yarn' | 'pnpm' | 'bun') => ({ runtime: 'node' as const, packageManager: pm });

  it('npm → legacy-peer-deps + ignore-scripts on first attempt', () => {
    expect(buildInstallCommand(node('npm'), new Set(), { ignoreScripts: true }))
      .toBe('npm install --no-audit --no-fund --legacy-peer-deps --ignore-scripts');
    expect(buildInstallCommand(node('npm'), new Set(), { ignoreScripts: false }))
      .toBe('npm install --no-audit --no-fund --legacy-peer-deps');
  });
  it('pnpm / yarn / bun install with the flag toggled', () => {
    expect(buildInstallCommand(node('pnpm'), new Set(), { ignoreScripts: true })).toBe('pnpm install --ignore-scripts');
    expect(buildInstallCommand(node('yarn'), new Set(), { ignoreScripts: false })).toBe('yarn install');
    expect(buildInstallCommand(node('bun'), new Set(), { ignoreScripts: true })).toBe('bun install --ignore-scripts');
  });
  it('python requirements.txt → pip install -r', () => {
    expect(buildInstallCommand({ runtime: 'python-fastapi', packageManager: null }, new Set(['requirements.txt']), { ignoreScripts: true }))
      .toBe('pip install --no-input -r requirements.txt');
  });
  it('python pyproject (no requirements) → pip install .', () => {
    expect(buildInstallCommand({ runtime: 'python-generic', packageManager: null }, new Set(['pyproject.toml']), { ignoreScripts: true }))
      .toBe('pip install --no-input .');
  });
  it('go → go mod download; rails → bundle install', () => {
    expect(buildInstallCommand({ runtime: 'go', packageManager: null }, new Set(), { ignoreScripts: true })).toBe('go mod download');
    expect(buildInstallCommand({ runtime: 'ruby-rails', packageManager: null }, new Set(), { ignoreScripts: true })).toBe('bundle install');
  });
  it('static-html / unknown / node-without-pm → null (nothing to install)', () => {
    expect(buildInstallCommand({ runtime: 'static-html', packageManager: null }, new Set(), { ignoreScripts: true })).toBeNull();
    expect(buildInstallCommand({ runtime: 'unknown', packageManager: null }, new Set(), { ignoreScripts: true })).toBeNull();
    expect(buildInstallCommand({ runtime: 'node', packageManager: null }, new Set(), { ignoreScripts: true })).toBeNull();
  });
});

describe('runDependencyInstall', () => {
  const okExec = (): ContainerExecFn => vi.fn(async () => ({ stdout: 'added 5 packages', stderr: '', exitCode: 0 }));

  it('no install step (static) → ran=false, exec never called', async () => {
    const exec = okExec();
    const r = await runDependencyInstall(exec, { runner: { runtime: 'static-html', packageManager: null }, files: new Set() });
    expect(r.ran).toBe(false);
    expect(r.reason).toBe('no-install-step');
    expect(exec).not.toHaveBeenCalled();
  });

  it('first attempt succeeds → attempts=1, uses --ignore-scripts, wrapped in env -i', async () => {
    const exec = okExec();
    const r = await runDependencyInstall(exec, { runner: { runtime: 'node', packageManager: 'npm' }, files: new Set() });
    expect(r).toMatchObject({ ran: true, ok: true, attempts: 1 });
    expect(exec).toHaveBeenCalledTimes(1);
    const sent = (exec as unknown as { mock: { calls: string[][] } }).mock.calls[0]![0];
    expect(sent.startsWith('env -i ')).toBe(true);          // SECURITY: clean env
    expect(sent).toContain('--ignore-scripts');              // scripts-free first
    expect(sent).toContain("cd '\\''/app'\\''");             // runs in the workspace (escaped inside sh -c)
  });

  it('scripts-free attempt fails → retries WITHOUT --ignore-scripts (still clean env)', async () => {
    let call = 0;
    const exec: ContainerExecFn = vi.fn(async () => {
      call += 1;
      return call === 1
        ? { stdout: '', stderr: 'needs build script', exitCode: 1 }
        : { stdout: 'added 5 packages', stderr: '', exitCode: 0 };
    });
    const r = await runDependencyInstall(exec, { runner: { runtime: 'node', packageManager: 'pnpm' }, files: new Set() });
    expect(r).toMatchObject({ ran: true, ok: true, attempts: 2 });
    const calls = (exec as unknown as { mock: { calls: string[][] } }).mock.calls;
    expect(calls[0]![0]).toContain('--ignore-scripts');
    expect(calls[1]![0]).not.toContain('--ignore-scripts');
    expect(calls[1]![0].startsWith('env -i ')).toBe(true);   // retry is STILL clean-env
  });

  it('both attempts fail → ok=false, attempts=2', async () => {
    const exec: ContainerExecFn = vi.fn(async () => ({ stdout: '', stderr: 'boom', exitCode: 1 }));
    const r = await runDependencyInstall(exec, { runner: { runtime: 'node', packageManager: 'npm' }, files: new Set() });
    expect(r).toMatchObject({ ran: true, ok: false, attempts: 2 });
  });

  it('python (no --ignore-scripts variant) does not double-run on failure', async () => {
    const exec: ContainerExecFn = vi.fn(async () => ({ stdout: '', stderr: 'pip boom', exitCode: 1 }));
    const r = await runDependencyInstall(exec, {
      runner: { runtime: 'python-fastapi', packageManager: null },
      files: new Set(['requirements.txt']),
    });
    // pip command is identical with/without ignoreScripts → only ONE attempt.
    expect(r).toMatchObject({ ran: true, ok: false, attempts: 1 });
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
