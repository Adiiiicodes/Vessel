// Phase B2 — Boot Anton inside a running project container.
//
// Two operations:
//
//   bindProject  — writes `/tmp/microdolphin/project.json` inside the
//                  container so Anton's entrypoint can resolve the project
//                  + user + generation IDs on start. Base64-encoded to
//                  avoid shell escaping issues.
//
//   startAnton   — detached exec of `/anton/bin/run.sh`. Returns when the
//                  exec has been dispatched; Anton continues booting
//                  asynchronously (B5's ReadinessService polls /health).
//
// Both operations also kick off a *non-detached* exec to capture the first
// chunks of stdout/stderr into the DiagnosticBuffer for failure debugging.

import type Dockerode from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import { resolveSandboxContainer } from './container-launcher.js';
import { AppError } from '@vessel/shared';
import { DiagnosticBuffer } from './diagnostic-buffer.js';

export interface BindProjectInput {
  containerId: string;
  projectId: string;
  userId: string;
  generationId: string;
}

const PROJECT_JSON_PATH = '/tmp/microdolphin/project.json';
const ANTON_BOOT_SCRIPT = '/anton/bin/run.sh';

export class AntonLauncher {
  constructor(
    private readonly docker: Dockerode,
    public readonly diagnostics: DiagnosticBuffer,
    private readonly log?: FastifyBaseLogger,
  ) {}

  /**
   * Write project.json into the running container. Failure to bind is
   * fatal — Anton's entrypoint requires this file to exist.
   */
  async bindProject(input: BindProjectInput): Promise<void> {
    const payload = JSON.stringify({
      projectId: input.projectId,
      userId: input.userId,
      generationId: input.generationId,
      createdAt: new Date().toISOString(),
    });
    const b64 = Buffer.from(payload, 'utf8').toString('base64');
    // base64-decode into the target file and lock down permissions.
    const cmd = [
      'sh',
      '-c',
      `mkdir -p $(dirname ${PROJECT_JSON_PATH}) && echo '${b64}' | base64 -d > ${PROJECT_JSON_PATH} && chmod 600 ${PROJECT_JSON_PATH}`,
    ];
    const { exitCode, output } = await this.execAndWait(input.containerId, cmd);
    if (exitCode !== 0) {
      this.diagnostics.append(input.containerId, `bindProject failed:\n${output}`);
      throw new AppError(`Failed to bind project ${input.projectId} into container`, {
        code: 'BIND_FAILED',
        statusCode: 500,
      });
    }
    this.log?.info(
      { op: 'anton.bind', containerId: input.containerId, projectId: input.projectId },
      'anton_bind_ok',
    );
  }

  /**
   * Spawn the Anton boot script in the background. Returns once the exec
   * has been dispatched; readiness is observed via Anton's /health endpoint
   * (B5).
   *
   * Also captures up to ~5 seconds of bootup logs into the DiagnosticBuffer
   * — best-effort; any I/O failure here is logged but does not block the
   * provision flow.
   */
  async startAnton(containerId: string): Promise<void> {
    const started = Date.now();
    // Detached exec — fire-and-forget. Anton continues running after this
    // call returns. Wrapping the shell command with `nohup ... &` makes
    // sure the child outlives the exec session.
    try {
      const exec = await (await resolveSandboxContainer(this.docker, containerId)).exec({
        Cmd: ['sh', '-c', `nohup sh ${ANTON_BOOT_SCRIPT} >/tmp/anton.log 2>&1 &`],
        AttachStdout: false,
        AttachStderr: false,
      });
      // Detach via the start options; the stream returned is discarded.
      await exec.start({ Detach: true, hijack: false });
    } catch (err) {
      this.log?.error({ err, containerId }, 'anton_start_dispatch_failed');
      throw new AppError('Failed to dispatch Anton boot exec', {
        code: 'ANTON_START_FAILED',
        statusCode: 500,
      });
    }

    // Best-effort diagnostic capture: a separate exec that tails the Anton
    // log file. Wrapped in catch so a missing log path doesn't break boot.
    this.captureBootLogs(containerId).catch((err: unknown) => {
      this.log?.warn({ err, containerId }, 'anton_diagnostic_capture_failed');
    });

    this.log?.info(
      { op: 'anton.start', containerId, durationMs: Date.now() - started },
      'anton_start_dispatched',
    );
  }

  /**
   * Spawn a short-lived `tail -F` against Anton's log file and stream its
   * output into the diagnostic buffer. The tail process is terminated
   * after ~5 seconds; longer-lived diagnostics come from /sandbox/diagnostics.
   */
  private async captureBootLogs(containerId: string): Promise<void> {
    const exec = await (await resolveSandboxContainer(this.docker, containerId)).exec({
      Cmd: ['sh', '-c', 'timeout 5 tail -n +1 -F /tmp/anton.log 2>&1 || true'],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    return new Promise<void>((resolve) => {
      let buf = '';
      stream.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        // Docker may multiplex stdout/stderr headers; strip non-printable
        // bytes from the leading frame headers (8-byte frame prefix).
        // eslint-disable-next-line no-control-regex
        const cleaned = buf.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]+/g, '');
        this.diagnostics.append(containerId, cleaned);
        buf = '';
      });
      stream.on('end', () => resolve());
      stream.on('error', () => resolve());
    });
  }

  /**
   * Helper: synchronous exec with output capture. Returns the exit code
   * and concatenated stdout/stderr.
   */
  private async execAndWait(
    containerId: string,
    cmd: string[],
  ): Promise<{ exitCode: number; output: string }> {
    const exec = await (await resolveSandboxContainer(this.docker, containerId)).exec({
      Cmd: cmd,
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', resolve);
      stream.on('error', reject);
    });
    const info = await exec.inspect();
    const output = Buffer.concat(chunks)
      .toString('utf8')
      // Strip docker multiplex frame headers (8 bytes per frame).
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]+/g, '');
    return { exitCode: info.ExitCode ?? -1, output };
  }
}
