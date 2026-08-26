// Engine process-kill helpers (arch-v2 Task 4).
//
// The docker-exec ENGINE-RUN paths this file used to own (`runEngine`:
// `docker exec`-ing /anton/bin/run.sh or /dax/bin/run.sh as the unprivileged
// engine user) were deleted in the Astra migration (P4) — generation is now
// driven entirely over HTTP against opencode (see runOneEngineAstra in
// pipeline.service.ts / the Controller's runAstraOverHttp). What remains is
// the process-kill machinery still used by SandboxPipelineService's cancel
// escalation backstop (cancelEnginePipeline → escalateCancelIfStillRunning →
// reapStrayEngineProcesses), which is unrelated to how a generation is
// launched — it force-kills anything still running under the legacy
// anton/dax uids on a (re)claimed warm container.

import type Dockerode from 'dockerode';
import { resolveSandboxContainer } from './container-launcher.js';
import type { FastifyBaseLogger } from 'fastify';

export type Engine = 'anton' | 'dax';

export class PipelineLauncher {
  constructor(
    private readonly docker: Dockerode,
    private readonly log?: FastifyBaseLogger,
  ) {}

  /**
   * Force-kill an engine's in-container process tree by uid, via a SEPARATE
   * `docker exec` running as root. Used on cancellation: destroying the run's
   * I/O stream does NOT terminate the exec'd process, so the engine would keep
   * burning LLM tokens until startToCloseTimeout otherwise.
   *
   * `pkill -KILL -U <user>` (procps, baked into the image) is the right blunt
   * instrument here — the run is being abandoned, the workspace is reset on the
   * next claim, so there is nothing for the engine to flush; SIGKILL avoids the
   * TERM→KILL re-fork race. Best-effort and fully non-throwing: pkill exits 1
   * when the process already finished (no match) and dockerode throws if the
   * container was already reaped — neither should propagate. Bounded by a 10s
   * race so a wedged kill exec can never outlive the activity.
   */
  private async killEngineProcesses(containerId: string, engine: Engine): Promise<void> {
    try {
      const container = await resolveSandboxContainer(this.docker, containerId);
      const killExec = await container.exec({
        // engine ('anton' | 'dax') is also the in-container username.
        Cmd: ['pkill', '-KILL', '-U', engine],
        User: 'root',
        AttachStdout: false,
        AttachStderr: false,
        Tty: false,
      });
      const killStream = await killExec.start({ hijack: false, stdin: false });
      await new Promise<void>((resolve) => {
        let settled = false;
        const timers: NodeJS.Timeout[] = [];
        const done = (): void => {
          if (settled) return;
          settled = true;
          for (const h of timers) clearTimeout(h);
          resolve();
        };
        // No stdout/stderr is attached, so the stream never emits 'end' — poll the
        // exec state so this resolves when pkill actually exits (ms) instead of
        // burning the full 10s timeout on every claim.
        timers.push(setTimeout(done, 10_000));
        timers.push(setInterval(() => {
          killExec.inspect().then((i) => { if (!i.Running) done(); }).catch(() => undefined);
        }, 200));
        killStream.on('end', done);
        killStream.on('close', done);
        killStream.on('error', done);
      });

      const info = await killExec.inspect();
      // pkill exit codes: 0 = matched + signalled, 1 = no match (already gone),
      // 127 = pkill missing from the image (procps not installed).
      if (info.ExitCode === 127) {
        this.log?.warn(
          { op: 'pipeline.killEngine', engine, containerId },
          'pipeline_kill_pkill_missing',
        );
      } else {
        this.log?.info(
          { op: 'pipeline.killEngine', engine, containerId, killExitCode: info.ExitCode },
          'pipeline_kill_done',
        );
      }
    } catch (err) {
      if (/no such container|not running|is not running|no such exec/i.test(String(err))) {
        this.log?.warn({ engine, containerId }, 'pipeline_kill_skipped_container_gone');
        return;
      }
      this.log?.warn({ err, engine, containerId }, 'pipeline_kill_failed');
    }
  }

  /**
   * Best-effort sweep of any stray engine processes left on a (re)claimed warm
   * container — e.g. an orphan from a worker that crashed mid-run before its
   * cancellation kill could fire. A freshly-built warm container has none, so
   * this is defence-in-depth; it is cheap (`pkill` returns immediately on no
   * match) and never throws.
   */
  async reapStrayEngineProcesses(containerId: string): Promise<void> {
    // Parallel: the two users are independent, so don't serialise their (up to
    // 10s each) kill timeouts onto the container-claim critical path.
    await Promise.all([
      this.killEngineProcesses(containerId, 'anton'),
      this.killEngineProcesses(containerId, 'dax'),
    ]);
  }
}
