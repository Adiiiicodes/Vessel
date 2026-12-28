// THE EXEC SEAM — how anything in this service reaches inside a container, and
// as WHOM.
//
// The identity is the whole point. `/app` is owned by one uid by DESIGN since
// T042, and nothing in the sandbox can chown, so an exec that runs as the wrong
// user does not fail loudly — it writes a file the dev server cannot read, or
// collects EPERM halfway through a recursive chmod. `detectWorkspaceUser` asks
// the filesystem rather than assuming, because a cloned monorepo is not our
// template.
//
// `timedStep` is here because it wraps the same calls: it records what each step
// of a resume actually cost, which is the only way anyone has ever been able to
// say WHERE a four-minute resume went.

import { detectStack, type StackDetection } from '../sandbox/stack-detector.js';
import { resolveSandboxContainer } from '../sandbox/container-launcher.js';
import { WORKSPACE_USER } from '../sandbox/workspace-user.js';
import { shellCmd } from '../sandbox/exec-env.js';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type ExecDeps = Pick<
  SandboxPipelineService,
  | 'container'
  | 'inspectAppDir'
  | 'log'
  | 'makeExec'
  | 'resumeTimelines'
>;

export function makeExec(deps: ExecDeps, containerId: string, user?: string): (cmd: string) => Promise<string> {
  return async (cmd: string): Promise<string> => {
    const dockerContainer = await resolveSandboxContainer(deps.container.getDockerRef(), containerId);
    const e = await dockerContainer.exec({
      // Scrubbed: this seam launches dev servers, installs and gates — the user's
      // code and whatever packages it pulled — and an exec inherits the container's
      // create-time env, provider key and agent password included (exec-env.ts).
      Cmd: shellCmd(cmd),
      AttachStdout: true,
      AttachStderr: true,
      ...(user ? { User: user } : {}),
    });
    const stream = await e.start({ hijack: false, stdin: false });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const sink = (arr: Buffer[]): NodeJS.WritableStream =>
      ({ write: (c: Buffer) => { arr.push(c); return true; } }) as unknown as NodeJS.WritableStream;
    const modem = dockerContainer.modem as {
      demuxStream: (s: NodeJS.ReadableStream, o: NodeJS.WritableStream, e: NodeJS.WritableStream) => void;
    };
    modem.demuxStream(stream, sink(out), sink(err));
    // Resolve on 'end' OR 'error': when a container dies mid-exec (e.g. it was
    // reaped or the workflow timed out) the hijacked stream emits an EPIPE
    // 'error'. Without this handler that error is unhandled and crashes the
    // whole process. Treat
    // it as end-of-stream and return whatever output was captured.
    await new Promise<void>((resolve) => {
      stream.on('end', () => resolve());
      stream.on('error', () => resolve());
    });
    return Buffer.concat(out).toString('utf8') + Buffer.concat(err).toString('utf8');
  };
}

/**
 * Owner of the generated workspace — the in-container user that wrote the
 * files, which preview-boot execs must run as (see makeExec). In the Astra
 * image this is always `astra` (uid 1100); the legacy `anton`/`dax` engine
 * users no longer exist, so running a preview exec as them fails with
 * "unable to find user anton: no matching entries in passwd file".
 *
 * NOTE: /app itself is root-owned + sticky world-writable (mode 1777), so we
 * stat a file the engine wrote (package.json, else index.html) rather than the
 * /app dir; falling back to the astra default when the workspace is empty.
 */
export async function detectWorkspaceUser(deps: ExecDeps, containerId: string): Promise<string> {
  try {
    const root = deps.makeExec(containerId);
    const owner = (
      await root(
        "stat -c '%U' /app/package.json 2>/dev/null; stat -c '%u' /app/package.json 2>/dev/null; " +
          "stat -c '%U' /app 2>/dev/null; stat -c '%u' /app 2>/dev/null",
      )
    )
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const o of owner) {
      if (o === WORKSPACE_USER) return WORKSPACE_USER;
      // Legacy images, by name and by uid. The workspace user has been `anton`,
      // then `dax`, then `astra`, now `vessel` — all uid 1100 since `astra`.
      // A container built from an older image still reports its own name here,
      // and `docker exec --user` needs a name that exists in ITS passwd file,
      // so these cannot be collapsed into the current one.
      if (o === 'astra' || o === 'anton' || o === 'dax') return o;
      if (o === '1100') return WORKSPACE_USER;
      if (o === '1000') return 'dax';
    }
  } catch {
    /* fall through to default */
  }
  return 'astra';
}

export async function inspectAppDir(
  deps: ExecDeps,
  exec: (cmd: string) => Promise<string>,
  workDir = '/app',
): Promise<{ files: Set<string>; packageJson: { scripts?: Record<string, string> } | null }> {
  let files = new Set<string>();
  try {
    const out = await exec(
      `cd ${workDir} 2>/dev/null && find . -maxdepth 3 -type f -not -path './node_modules/*' -not -path './.git/*' 2>/dev/null | sed 's|^./||' | head -200 || true`,
    );
    files = new Set(
      out.split('\n').map((s) => s.trim()).filter((s) => s.length > 0),
    );
  } catch {
    // Empty file set — chooseDevServer returns label='none'.
  }

  let packageJson: { scripts?: Record<string, string> } | null = null;
  try {
    const raw = await exec(`cat ${workDir}/package.json 2>/dev/null || true`);
    const trimmed = raw.trim();
    if (trimmed) {
      packageJson = JSON.parse(trimmed) as { scripts?: Record<string, string> };
    }
  } catch {
    // Malformed or missing package.json — heuristic falls through to static-html.
  }

  return { files, packageJson };
}

/**
 * Inspect /app inside the container to feed the file-heuristic dev-server
 * picker. Only used when the code.generated event has no techStack — e.g.
 * older runs or refinement paths that pre-date that field.
 *
 * Returns the data shape `chooseDevServer` expects. Failures collapse to
 * empty inputs so the picker falls through to label='none' rather than
 * exploding here.
 */
/**
 * Read the workspace once and ask `stack-detector.ts` what it is (T101).
 *
 * The extra manifests on top of `inspectAppDir`'s file list and package.json
 * are the ones that identify a project with no npm surface at all — a Python
 * service, a Go module, an Expo app whose package.json we could not parse.
 * Each is a `cat` that costs nothing when the file is absent, and skipping
 * them would make every non-Node workspace `unknown`, which is the answer
 * that turns the whole detector off.
 *
 * Best-effort and non-throwing: `null` means "we could not look", which the
 * caller must treat as "keep doing what you did before" and never as "this
 * project has no checks".
 */
export async function detectWorkspaceStack(
  deps: ExecDeps,
  exec: (cmd: string) => Promise<string>,
  workDir: string,
): Promise<StackDetection | null> {
  try {
    const app = await deps.inspectAppDir(exec, workDir);
    const read = async (name: string): Promise<string | null> => {
      try {
        const raw = await exec(`cat ${workDir}/${name} 2>/dev/null || true`);
        return raw.trim() ? raw : null;
      } catch {
        return null;
      }
    };
    const [requirementsTxt, pyprojectToml, goMod, appJson] = await Promise.all([
      read('requirements.txt'),
      read('pyproject.toml'),
      read('go.mod'),
      read('app.json'),
    ]);
    return detectStack({
      files: app.files,
      packageJson: app.packageJson,
      manifests: { requirementsTxt, pyprojectToml, goMod, appJson },
    });
  } catch {
    return null;
  }
}

/**
 * Resume a project's live preview FROM ITS PERSISTED VOLUME into an
 * already-provisioned warm container: restore /app from the vsl-ws-<id>
 * volume (the same source the generation flow dehydrates to), boot the dev
 * server, and record the running project_containers row. Returns the preview
 * URL (or null if no dev-server strategy matched).
 *
 * This is the volume-faithful resume path: a resumed preview reflects exactly
 * the code the last generation persisted, not a divergent Anton snapshot.
 */
/**
 * Time one preview/resume phase and log it as a single structured line.
 *
 * WHY: the resume path is a chain of ~6 phases and, until now, logged only
 * `resume_complete` with no durations — so "resume is slow" could not be
 * attributed to a phase without guessing. Every phase emits
 * `{op:'preview.step', step, resume, durationMs}`, which makes one grep over a
 * VPS log a full breakdown. The timing wrapper never swallows: it re-throws
 * after logging, so a failing phase is still timed.
 */
export async function timedStep<T>(
  deps: ExecDeps,
  projectId: string,
  step: string,
  resume: boolean,
  fn: () => Promise<T>,
  /**
   * Whether the step's RESULT counts as a success, for steps where "did not
   * throw" is not the same thing as "worked".
   *
   * Added for `provision_app_db`, which logged `ok:true` for a run that
   * applied a schema to Neon and then failed to put the DSN anywhere the app
   * could read it (project 6e418111) — the step returned a value describing
   * that failure and nothing looked at it. Omitted everywhere else, where a
   * throw remains the only failure mode, so those lines are unchanged.
   */
  okOf?: (result: T) => boolean,
): Promise<T> {
  const startedAt = Date.now();
  let ok = true;
  try {
    const result = await fn();
    ok = okOf ? okOf(result) : true;
    return result;
  } catch (err) {
    ok = false;
    throw err;
  } finally {
    const durationMs = Date.now() - startedAt;
    deps.log.info(
      { op: 'preview.step', projectId, step, resume, ok, durationMs },
      'preview_step',
    );
    // Feed the resume timeline when one is open for this project. These same
    // per-step lines have always been logged; what was missing was anything
    // that put them side by side with a total, so "which step is the slow
    // one?" could actually be answered. See resume-timeline.ts.
    deps.resumeTimelines.get(projectId)?.push({ step, durationMs, ok });
  }
}

/**
 * Download a single file from a container via docker archive (tar).
 * The tar from getArchive contains exactly one entry when given a file path.
 * Tar format: 512-byte header (size at offset 124, 12 bytes octal) + file content.
 */
export async function downloadFileFromContainer(
  containerId: string,
  docker: import('dockerode'),
  remotePath: string,
): Promise<Buffer> {
  const container = await resolveSandboxContainer(docker, containerId);
  const tarStream = await container.getArchive({ path: remotePath });
  const chunks: Uint8Array[] = [];
  await new Promise<void>((resolve, reject) => {
    tarStream.on('data', (c: Uint8Array) => chunks.push(c));
    tarStream.on('end', resolve);
    tarStream.on('error', reject);
  });
  const tarBuf = Buffer.concat(chunks);
  // Parse POSIX tar header: file size is at offset 124, 12-byte null-padded octal string
  const sizeOctal = tarBuf.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim();
  const size = parseInt(sizeOctal, 8);
  // File content begins at byte 512
  return tarBuf.subarray(512, 512 + size);
}
