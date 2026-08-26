// Phase B7 — Squid egress proxy end-to-end test.
//
// What it proves (when EGRESS_E2E=1 and the infra in `infra/squid/` is up):
//   1. A container launched through ContainerLauncher with EGRESS_PROXY_ENFORCED
//      can reach an allowlisted host (api.anthropic.com) via the proxy.
//   2. The same container cannot reach a non-allowlisted host (example.com),
//      whether through the proxy (Squid 403/TCP_DENIED) or directly
//      (iptables DROP on the sandbox bridge).
//
// Why it's gated: needs a real Docker daemon, the microdolphin_sandbox network,
// the sandbox-base image, and Squid + iptables installed per
// `infra/README.md`. Running on CI / dev laptops would fail noisily.
// Operators flip EGRESS_E2E=1 on a worker host to exercise the runbook.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Dockerode from 'dockerode';
import { ContainerLauncher } from '../../src/services/sandbox/container-launcher.js';
import type { AppConfig } from '../../src/config/app.config.js';

const e2e = process.env.EGRESS_E2E === '1';

function makeConfig(): AppConfig {
  return {
    docker: {
      socketPath: process.env.DOCKER_SOCKET_PATH ?? '/var/run/docker.sock',
      memoryLimit: 268435456,
      cpuQuota: 50000,
      containerTtlMinutes: 5,
      previewPortMin: 18100,
      previewPortMax: 18200,
      previewHost: 'localhost',
      previewBaseUrl: '',
      maxConcurrency: 1,
      buildTimeoutSeconds: 60,
      cleanupIntervalSeconds: 60,
      previewTokenSecret: '',
      sandboxNetworkName: process.env.SANDBOX_NETWORK_NAME ?? 'microdolphin_sandbox',
      egressProxy: process.env.EGRESS_PROXY ?? 'http://squid:3128',
      egressProxyEnforced: true,
      // B8 profile flags off — this test is about B7 egress only.
      gvisorRuntimeName: process.env.GVISOR_RUNTIME_NAME ?? '',
      seccompProfilePath: '',
      apparmorProfileName: '',
      coreServicesUrl: 'http://host.docker.internal:3000',
      hostAntonPath: process.env.HOST_ANTON_PATH ?? '/opt/microdolphin/anton',
      hostDaxPath: process.env.HOST_DAX_PATH ?? '/opt/microdolphin/dax',
      internalSharedSecret: 'e2e-secret',
      backendPortMin: 19100,
      backendPortMax: 19200,
      warmPoolTargetSize: 0,
      warmPoolRefillPolicy: 'on_demand',
      maxConcurrentRefills: 1,
      poolSafetyCheckIntervalS: 30,
      coldStartFallback: false,
      coldStartMaxWaitMs: 5000,
      inactivityStopMinutes: 5,
    },
  } as AppConfig;
}

// Exec a command inside the container, return { exitCode, output }.
async function execInContainer(
  container: Dockerode.Container,
  cmd: string[],
): Promise<{ exitCode: number; output: string }> {
  const exec = await container.exec({
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  const raw: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on('data', (b: Buffer) => raw.push(b));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  // Docker multiplexed stream: each chunk has an 8-byte header
  // [stream_type(1), pad(3), size(4)] followed by payload. Strip headers.
  const full = Buffer.concat(raw as Uint8Array[]);
  const payloads: Uint8Array[] = [];
  let offset = 0;
  while (offset + 8 <= full.length) {
    const size = full.readUInt32BE(offset + 4);
    payloads.push(new Uint8Array(full.buffer, full.byteOffset + offset + 8, size));
    offset += 8 + size;
  }
  const inspect = await exec.inspect();
  return {
    exitCode: inspect.ExitCode ?? -1,
    output: Buffer.from(payloads.reduce((a, b) => {
      const c = new Uint8Array(a.length + b.length);
      c.set(a); c.set(b, a.length); return c;
    }, new Uint8Array(0))).toString('utf-8').trim(),
  };
}

describe.skipIf(!e2e)('B7 egress — Squid SNI allowlist (EGRESS_E2E)', () => {
  const docker = new Dockerode({ socketPath: makeConfig().docker.socketPath });
  const launcher = new ContainerLauncher(docker, makeConfig());
  const containerId = `egress-e2e-${Date.now().toString(36)}`;
  let launchedId: string | undefined;

  beforeAll(async () => {
    const res = await launcher.launch({
      containerId,
      imageId: process.env.SANDBOX_IMAGE ?? 'microdolphin/sandbox-base:latest',
      previewPort: 18101,
      backendPort: 19101,
    });
    launchedId = res.containerId;
  }, 120_000);

  afterAll(async () => {
    if (launchedId) {
      try {
        await docker.getContainer(launchedId).remove({ force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });

  it('allowlisted host reachable through Squid', async () => {
    const container = docker.getContainer(launchedId!);
    const { exitCode, output } = await execInContainer(container, [
      'curl', '-sS', '-o', '/dev/null', '-w', '%{http_code}',
      '--max-time', '15',
      '-x', process.env.EGRESS_PROXY ?? 'http://squid:3128',
      'https://api.anthropic.com',
    ]);
    expect(exitCode).toBe(0);
    // Anthropic responds 200/4xx (auth) to the GET — anything in the 2xx/4xx
    // range proves the TLS tunnel completed through Squid.
    expect(output).toMatch(/^[24]\d\d$/);
  }, 30_000);

  it('non-allowlisted host blocked through Squid (TCP_DENIED)', async () => {
    const container = docker.getContainer(launchedId!);
    const { exitCode } = await execInContainer(container, [
      'curl', '-sS', '-o', '/dev/null',
      '--max-time', '10',
      '-x', process.env.EGRESS_PROXY ?? 'http://squid:3128',
      'https://example.com',
    ]);
    // curl exit 22 (HTTP > 400) or 56 (recv failure) — both prove deny.
    expect(exitCode).not.toBe(0);
  }, 30_000);

  it('direct (proxy-bypass) egress dropped by iptables', async () => {
    const container = docker.getContainer(launchedId!);
    const { exitCode } = await execInContainer(container, [
      'curl', '-sS', '-o', '/dev/null',
      '--max-time', '5',
      'https://example.com',
    ]);
    // Timeout (exit 28) or could-not-resolve (exit 6) — both prove the DROP
    // policy fired before the request left the bridge.
    expect(exitCode).not.toBe(0);
  }, 30_000);
});
