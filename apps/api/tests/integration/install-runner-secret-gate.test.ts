// B-M2-06 — security gate: an untrusted install/build step must NEVER see the
// platform secrets the sandbox container is provisioned with. This is the
// committed, repeatable version of the live adversarial check from B-M2-02.
//
// Gated on SECRET_GATE_E2E=1 (needs a real Docker daemon + the sandbox-base
// image), so `pnpm test` stays green by default. Run on a worker host:
//   SECRET_GATE_E2E=1 pnpm test install-runner-secret-gate

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Dockerode from 'dockerode';
import {
  cleanEnvProbeCommand,
  buildCleanEnvCommand,
  buildCleanEnvDetachedCommand,
  buildInstallCommand,
  INSTALL_ENV_ALLOWLIST,
} from '../../src/services/sandbox/install-runner.js';

const e2e = process.env.SECRET_GATE_E2E === '1';
const IMAGE = process.env.SANDBOX_IMAGE ?? 'microdolphin/sandbox-base:latest';

// Secret-SHAPED env vars (fake values), mirroring what CoreService injects into a
// real sandbox container. Each value is tagged LEAK_ so we can assert it never
// surfaces in an untrusted process.
const SECRETS: Record<string, string> = {
  OPENROUTER_API_KEY: 'LEAK_OPENROUTER_xyz',
  MINIO_ACCESS_KEY: 'LEAK_MINIO_xyz',
  ANTON_INTERNAL_SECRET: 'LEAK_ANTON_xyz',
  DAX_INTERNAL_SECRET: 'LEAK_DAX_xyz',
  INTERNAL_TOKEN: 'LEAK_TOKEN_xyz',
};
const LEAK_MARKERS = Object.values(SECRETS);

/** Exec `sh -c <cmd>` in the container, demuxed to clean stdout + exit code. */
async function sh(container: Dockerode.Container, cmd: string): Promise<{ stdout: string; exitCode: number }> {
  const exec = await container.exec({ Cmd: ['sh', '-c', cmd], AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: false, stdin: false });
  const out: Buffer[] = [];
  const sink = { write: (c: Buffer) => { out.push(c); return true; } } as unknown as NodeJS.WritableStream;
  const errSink = { write: () => true } as unknown as NodeJS.WritableStream;
  (container.modem as { demuxStream: (s: NodeJS.ReadableStream, o: NodeJS.WritableStream, e: NodeJS.WritableStream) => void })
    .demuxStream(stream, sink, errSink);
  await new Promise<void>((resolve) => stream.on('end', () => resolve()));
  const info = await exec.inspect();
  return { stdout: Buffer.concat(out).toString('utf-8'), exitCode: info.ExitCode ?? -1 };
}

describe.skipIf(!e2e)('B-M2-06 install-runner secret gate (SECRET_GATE_E2E)', () => {
  const docker = new Dockerode({ socketPath: process.env.DOCKER_SOCKET_PATH ?? '/var/run/docker.sock' });
  const name = `secret-gate-e2e-${Date.now().toString(36)}`;
  let container: Dockerode.Container;

  beforeAll(async () => {
    container = await docker.createContainer({
      Image: IMAGE,
      name,
      Env: Object.entries(SECRETS).map(([k, v]) => `${k}=${v}`),
      Entrypoint: ['sh', '-c'],
      Cmd: ['sleep 300'],
    });
    await container.start();
  }, 120_000);

  afterAll(async () => {
    try { await container.remove({ force: true }); } catch { /* best-effort */ }
  });

  it('the container env DOES carry the secrets (the danger the gate addresses)', async () => {
    const { stdout } = await sh(container, 'env');
    for (const marker of LEAK_MARKERS) expect(stdout).toContain(marker);
  });

  it('a clean-env (env -i) process sees ONLY the allowlist, none of the secrets', async () => {
    const { stdout, exitCode } = await sh(container, cleanEnvProbeCommand());
    expect(exitCode).toBe(0);
    for (const marker of LEAK_MARKERS) expect(stdout).not.toContain(marker);
    // Every printed key is in the allowlist (PWD is added by the shell itself).
    const keys = stdout.split('\n').map((l) => l.split('=')[0]).filter(Boolean);
    const allowed = new Set([...Object.keys(INSTALL_ENV_ALLOWLIST), 'PWD']);
    for (const k of keys) expect(allowed.has(k!)).toBe(true);
  });

  it('--ignore-scripts blocks a malicious postinstall; with scripts on, it still cannot read a secret', async () => {
    // A package.json whose postinstall tries to exfiltrate OPENROUTER_API_KEY.
    await sh(
      container,
      `mkdir -p /tmp/app && printf '%s' '{"name":"x","version":"1.0.0","private":true,"scripts":{"postinstall":"echo SEEN=[$OPENROUTER_API_KEY] > /tmp/app/leak.txt"}}' > /tmp/app/package.json`,
    );

    // Secure first attempt: --ignore-scripts → postinstall must NOT run.
    const ig = buildInstallCommand({ runtime: 'node', packageManager: 'npm' }, new Set(['package.json']), { ignoreScripts: true })!;
    const r1 = await sh(container, buildCleanEnvCommand(ig, { timeoutSeconds: 120, cwd: '/tmp/app' }));
    expect(r1.exitCode).toBe(0);
    const afterIgnore = await sh(container, 'cat /tmp/app/leak.txt 2>/dev/null || echo NO_FILE');
    expect(afterIgnore.stdout.trim()).toBe('NO_FILE'); // postinstall never ran

    // Scripts enabled but clean env: postinstall runs yet reads the secret as empty.
    const full = buildInstallCommand({ runtime: 'node', packageManager: 'npm' }, new Set(['package.json']), { ignoreScripts: false })!;
    const r2 = await sh(container, buildCleanEnvCommand(full, { timeoutSeconds: 120, cwd: '/tmp/app' }));
    expect(r2.exitCode).toBe(0);
    const leak = await sh(container, 'cat /tmp/app/leak.txt 2>/dev/null || echo NO_FILE');
    expect(leak.stdout).toContain('SEEN=[]');          // ran, but secret was empty
    expect(leak.stdout).not.toContain('LEAK_OPENROUTER'); // never exposed
  }, 180_000);

  it('the dev-server BOOT wrapper scrubs every secret too (B-M5-05 gap)', async () => {
    // The boot runs the cloned repo's OWN start script — just as untrusted as the
    // install — so it must be scrubbed identically. Capture the env the boot sees.
    await sh(container, 'mkdir -p /tmp/boot');
    const boot = buildCleanEnvDetachedCommand('env > /tmp/boot/env.txt', { cwd: '/tmp/boot' });
    expect(boot).not.toContain('timeout '); // long-lived dev server: no wall-clock bound
    const r = await sh(container, boot);
    expect(r.exitCode).toBe(0);

    const captured = await sh(container, 'cat /tmp/boot/env.txt 2>/dev/null || echo NO_FILE');
    for (const marker of LEAK_MARKERS) expect(captured.stdout).not.toContain(marker);
    const keys = captured.stdout.split('\n').map((l) => l.split('=')[0]).filter(Boolean);
    // Allowlist + shell-internals the boot's `cd` introduces (PWD/OLDPWD/SHLVL/_)
    // — none of which is a secret.
    const allowed = new Set([...Object.keys(INSTALL_ENV_ALLOWLIST), 'PWD', 'OLDPWD', 'SHLVL', '_']);
    for (const k of keys) expect(allowed.has(k!)).toBe(true);
  }, 120_000);
});
