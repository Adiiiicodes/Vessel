// "There is nothing here to boot", as a typed signal rather than a null.
//
// Split out of `pipeline.service.ts` so `run/boot.ts` - the code that THROWS it
// - can import it without importing the pipeline. Re-exported from there,
// because resume.service.ts and three tests import it from that path.

/**
 * A workspace has nothing this platform knows how to boot.
 *
 * `chooseDevServer` NEVER throws — when no strategy matches it returns the inert
 * `{ command: '', label: 'none' }` shape, and `bootPreviewBestEffort` used to
 * turn that into a bare `null`. The caller could not tell that apart from
 * "the preview is merely slow / this lane has no preview", so it logged a warning
 * and reported SUCCESS: the container was recorded running, no project row ever
 * reached a terminal state, and the client sat on "Starting your preview…"
 * forever (the observed infinite-boot loop on partial/import runs that were
 * killed mid-generation).
 *
 * This error is that missing signal — a discriminable, terminal "there is nothing
 * to boot here". It is thrown on BOTH the resume and the generation path: every
 * generation caller already wraps the boot in a try/catch, and a typed throw
 * carries strictly more information than the silent `null` it replaced.
 */
export class WorkspaceNotBootableError extends Error {
  /** Tag for structural (cross-realm-safe) discrimination, not just `instanceof`. */
  readonly kind = 'workspace_not_bootable' as const;

  constructor(
    readonly projectId: string,
    readonly workDir: string,
  ) {
    super(
      `no dev-server strategy matched in ${workDir} for project ${projectId} — ` +
        `the workspace has nothing bootable (a generation that never produced a runnable app)`,
    );
    this.name = 'WorkspaceNotBootableError';
  }
}

/** True for the tagged unbootable-workspace signal, however it crossed a boundary. */
export function isWorkspaceNotBootableError(err: unknown): err is WorkspaceNotBootableError {
  return (
    err instanceof WorkspaceNotBootableError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { kind?: unknown }).kind === 'workspace_not_bootable')
  );
}
