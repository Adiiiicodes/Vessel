// Per-project workspace persistence (arch-v2 D5).
//
// A warm-pool container is generic and disposable: on 15-min idle it is removed,
// but the project's generated code must survive so a DIFFERENT warm container
// can resume the SAME project later (new container id, same files). The durable
// store is a per-workspace NAMED Docker volume `vsl-ws-<workspaceId>` (ADR-0002).
//
// Docker cannot mount a volume into an already-running warm container, so we
// move bytes between the container's /app and the volume with a throwaway
// `busybox` helper that has the volume mounted and pipes a `tar` stream:
//   hydrate   volume → container /app   (helper tars the volume → putArchive)
//   dehydrate container /app → volume   (getArchive → helper untars into volume)
//
// The helper runs with Tty:FALSE. A Docker TTY pipes stdout through a PTY that
// translates \n -> \r\n, which CORRUPTS a binary tar stream ("archive/tar:
// invalid tar header" on putArchive — the reason resume's restore always
// failed). With Tty:false the stdout is multiplexed with Docker's 8-byte frame
// headers, so we de-multiplex it (modem.demuxStream) back into the raw tar
// before putArchive. (The generation path catches a hydrate failure and lets the
// engine overwrite /app, which is why only resume surfaced the corruption.)

import type Dockerode from 'dockerode';
import { PassThrough } from 'node:stream';
import { resolveSandboxContainer } from './container-launcher.js';
import { APP_LAYOUT_DIRS } from './workspace-layout.js';
import type { FastifyBaseLogger } from 'fastify';

/** Tiny image used to shuttle tar between the volume and a container. */
const HELPER_IMAGE = 'busybox:latest';

/**
 * Where a workspace container carries its volume. Since ADR-0002 `/app` IS the
 * `vsl-ws-<id>` volume, bound at container creation — not a container layer that
 * a copy has to rescue before the container dies.
 */
export const WORKSPACE_MOUNT_DESTINATION = '/app';

/**
 * Does this container's mount table say `/app` IS `volume`?
 *
 * Pure, and exported, so the T106b refusal can be tested against a `docker
 * inspect` Mounts listing rather than a live container — the same shape
 * `motion-gates.ts` and `scene-baseline.ts` use. A bind mount has no `Name`, so
 * only a NAMED volume whose name matches can match here.
 */
export function isLiveWorkspaceVolumeMount(
  mounts: ReadonlyArray<{ Destination?: string; Name?: string }> | undefined,
  volume: string,
): boolean {
  return (mounts ?? []).some(
    (m) => m?.Destination === WORKSPACE_MOUNT_DESTINATION && m?.Name === volume,
  );
}

/**
 * FIX-DD — every workspace root a dehydrate can encounter.
 *
 * A single-engine project puts its app at `/app` (`.`). A DUAL project (engine
 * 'both') has NOTHING at the /app root: its apps live in `/app/website` and
 * `/app/mobile-app`, and a cloned monorepo's own backend workspace is hoisted to
 * the sibling `/app/backend` (see workspace-layout.ts). Both the sentinel and the
 * exclude list used to reason about `/app` only, so a dual workspace (a) failed
 * the sentinel and aborted every dehydrate, and (b) would have dragged
 * `website/node_modules` + `website/.next` into the volume if it ever got past it.
 * The layout is decided the same way FIX-DR's `detectResumeLayout` decides it for
 * boots — by what is on disk, not by the (nullable, stale-able) `projects.engine`
 * row — except here we don't need a probe: checking every root is exact for all
 * layouts, since the extra paths simply don't exist in the single-engine case.
 */
export const DEHYDRATE_APP_DIRS = ['.', ...APP_LAYOUT_DIRS] as const;

/** `file` as seen from app dir `dir`, in the `./`-free shape shell tests use. */
function underAppDir(dir: string, file: string): string {
  return dir === '.' ? file : `${dir}/${file}`;
}

/** `./`-prefixed tar path for app dir `dir` ('.' → '.', 'website' → './website'). */
function tarPrefix(dir: string): string {
  return dir === '.' ? '.' : `./${dir}`;
}

/**
 * Build the dehydrate sentinel shell check: abort the volume swap unless the
 * staged tree carries at least one of `sentinelFiles` (proof it's a real,
 * non-empty/non-corrupt tree) at ANY of the app roots (FIX-DD: a dual workspace
 * has its manifests one level down, never at the root). Greenfield apps always
 * have `package.json` (the default). Partial-gen passes a broader manifest list
 * so Python/Go repos (no package.json) persist instead of silently aborting.
 * `sentinelFiles` is a controlled list; entries are filtered to safe basenames
 * before interpolation, and the dir prefixes are compile-time constants.
 */
export function buildDehydrateSentinelCheck(sentinelFiles: string[]): string {
  const safe = sentinelFiles.filter((f) => /^[\w.-]+$/.test(f));
  const files = safe.length > 0 ? safe : ['package.json'];
  const paths = files.flatMap((f) => DEHYDRATE_APP_DIRS.map((d) => underAppDir(d, f)));
  const conds = paths.map((p) => `[ ! -f /vol/.staging/${p} ]`).join(' && ');
  const list = files.join('|');
  const dirs = DEHYDRATE_APP_DIRS.join('|');
  return (
    `if ${conds}; then ` +
    `echo "dehydrate: staging missing sentinel (${list} under ${dirs}); aborting (volume untouched)" 1>&2; ` +
    `rm -rf /vol/.staging; exit 3; fi; `
  );
}

/**
 * FIX-R — Next's dev compile cache is the single biggest resume cost.
 *
 * Measured resume: 89.2s total, of which `devserver_ready` was 83.4s while
 * deps/hydrate/db were all under 2s. That 83s is Next's COLD first compile: the
 * dehydrate excluded `.next` wholesale (it is build output, and the running dev
 * server writes it during the read-side tar), so every resume threw away
 * `.next/cache/webpack`, the on-disk filesystem cache whose whole purpose is to
 * make the next compile incremental. Nothing else in the resume path can move an
 * 83s number — the readiness gate deliberately waits for a REAL compile (GET /
 * alone is a proven false-ready), so the only honest lever is to compile less.
 *
 * We preserve `.next/cache` ONLY — never `.next/server`, `.next/static` or the
 * manifests, which are actual build output that a stale copy could make Next
 * serve wrongly. The cache is pure derived state keyed by content hashes, and the
 * restored app lives at the SAME absolute path (/app), so webpack revalidates and
 * reuses what is still good and recompiles what changed.
 */
/** Cap on the preserved cache per app dir. Above it the copy is skipped: a huge
 *  cache costs more in tar/untar on both ends than the compile it would save. */
export const MAX_PRESERVED_NEXT_CACHE_MB = 400;
/** App roots that can carry a `.next`: the single-engine root and the web half of
 *  a DUAL (web+mobile) layout. `mobile-app` never has one. */
export const NEXT_CACHE_APP_DIRS = ['.', 'website'] as const;

/**
 * Copy each app dir's `.next/cache` into the dehydrate snapshot at its OWN
 * relative path, so it rides the existing tar → volume → hydrate putArchive path
 * and lands back at `<app>/.next/cache` with no hydrate-side change at all.
 *
 * Done as a separate `cp` rather than by relaxing the snapshot tar's
 * `--exclude=./.next`: tar has no way to re-include a subtree of an excluded one,
 * and enumerating everything in `.next` that must stay OUT would silently start
 * persisting whatever a future Next version adds there.
 *
 * `.next/cache/images` is dropped — the optimized-image cache is regenerable, is
 * often the largest thing in there, and saves no compile time.
 */
export function buildNextCachePreserveScript(snapDir: string, capMb = MAX_PRESERVED_NEXT_CACHE_MB): string {
  const dirs = NEXT_CACHE_APP_DIRS.join(' ');
  return (
    `for d in ${dirs}; do ` +
    `c="/app/$d/.next/cache"; [ -d "$c" ] || continue; ` +
    `sz=$(du -sm "$c" 2>/dev/null | cut -f1); ` +
    `case "$sz" in ''|*[!0-9]*) echo "NEXTCACHE_SKIP $d unmeasured"; continue;; esac; ` +
    `if [ "$sz" -gt ${capMb} ]; then echo "NEXTCACHE_SKIP $d $sz MB over ${capMb}MB"; continue; fi; ` +
    `mkdir -p "${snapDir}/$d/.next" && cp -a "$c" "${snapDir}/$d/.next/" 2>/dev/null && ` +
    `rm -rf "${snapDir}/$d/.next/cache/images" && echo "NEXTCACHE_KEPT $d $sz MB"; ` +
    `done; true`
  );
}

/**
 * FIX-1b — Metro's transform cache is the mobile-lane analog of FIX-R above.
 *
 * By default Metro caches transformed modules under `os.tmpdir()/metro-cache`
 * (Metro's own `FileStore` default — the mobile-expo template's metro.config.js
 * never overrides `cacheStores`), and a fresh container gets a fresh, empty
 * `/tmp` on every resume. So unlike `.next/cache` (which Next already writes
 * INSIDE the project dir, making it a dehydrate/hydrate candidate for free),
 * Metro's cache was never on the persisted side of the fence at all — no
 * exclude-list change could have kept it, because it never lived under `/app`.
 *
 * The fix is on the LAUNCH side, not here: `bootPreviewBestEffort`'s mobile
 * lane now launches `expo start --web` with `TMPDIR=<mobileDir>/.metro-cache`,
 * which redirects Node's `os.tmpdir()` (and so Metro's default FileStore root)
 * into the project tree for that process only. This is what actually makes the
 * directory below worth preserving; without that launch-side change `.metro-cache`
 * would simply never exist. `.metro-cache` is EXCLUDED from the default
 * dehydrate/snapshot tar (like `.next` is) and re-added here, capped, exactly
 * like buildNextCachePreserveScript.
 */
export const MAX_PRESERVED_METRO_CACHE_MB = 400;
/** Only the mobile half of a layout can have a Metro cache — Next apps never do. */
export const METRO_CACHE_APP_DIRS = ['mobile-app'] as const;

export function buildMetroCachePreserveScript(snapDir: string, capMb = MAX_PRESERVED_METRO_CACHE_MB): string {
  const dirs = METRO_CACHE_APP_DIRS.join(' ');
  return (
    `for d in ${dirs}; do ` +
    `c="/app/$d/.metro-cache"; [ -d "$c" ] || continue; ` +
    `sz=$(du -sm "$c" 2>/dev/null | cut -f1); ` +
    `case "$sz" in ''|*[!0-9]*) echo "METROCACHE_SKIP $d unmeasured"; continue;; esac; ` +
    `if [ "$sz" -gt ${capMb} ]; then echo "METROCACHE_SKIP $d $sz MB over ${capMb}MB"; continue; fi; ` +
    `mkdir -p "${snapDir}/$d" && cp -a "$c" "${snapDir}/$d/" 2>/dev/null && ` +
    `echo "METROCACHE_KEPT $d $sz MB"; ` +
    `done; true`
  );
}

/**
 * The dehydrate helper's untar exclude list — a second, independent guard so the
 * FALLBACK archive path (`/app/.` straight off the live container, used when the
 * static snapshot could not be built) cannot dump heavy regenerable trees into
 * the volume either.
 *
 * `.next` is enumerated by CHILD instead of excluded whole, because
 * `./.next/cache` must now survive (see buildNextCachePreserveScript). On the
 * primary snapshot path nothing else under `.next` is even present, so these are
 * only load-bearing for the fallback.
 */
/**
 * Regenerable trees, relative to ONE app dir. Applied under every app dir (a tar
 * `--exclude` pattern is matched against the whole member name, so a root
 * `./node_modules` pattern never matches `./website/node_modules`).
 *
 * SINCE ADR-0002 THIS LIST GOVERNS BACKUPS ONLY — and since T106b there is no
 * generation, refine, cancel or stop caller left for it to govern. `/app` is the
 * workspace volume, so everything below — `node_modules` included — persists
 * across stop, resume and container death regardless of what this list says. Waking a workspace has
 * not reinstalled dependencies since T038, and nothing here can change that.
 *
 * `.git` was removed from this list: a repository's history is the one thing
 * here that cannot be regenerated, so a backup without it is not a backup.
 *
 * `node_modules` deliberately STAYS excluded. It is fully reproducible from the
 * lockfile and runs to several hundred MB per workspace; carrying it would make
 * every snapshot an order of magnitude larger to protect nothing. (The task list
 * asked for its removal to stop wakes reinstalling — that goal is already met by
 * the volume, and removing it here would only inflate backups.)
 */
const DEHYDRATE_EXCLUDE_SUBPATHS = [
  'node_modules',
  // Build OUTPUT under .next — never restored; only <app>/.next/cache is kept.
  '.next/server',
  '.next/static',
  '.next/types',
  '.next/trace',
  '.next/cache/images',
  // Expo/Metro regenerable artifacts. The running `expo start --web` server
  // writes these during the read-side tar, which is what makes a mobile
  // dehydrate error where a web one does not — keep them out of the volume.
  '.expo',
  // Metro's redirected transform cache (FIX-1b, see buildMetroCachePreserveScript)
  // — excluded whole here for the same reason `.next` is, and re-added capped.
  '.metro-cache',
  'web-build',
  'dist',
  '.turbo',
  '.cache',
  '.figma',
  // FIX-H2 staged conversion source data — generation-scoped reference
  // material, never part of the built app. Same disposal as .figma.
  '.source',
  // Verification-build output (`npm run build:verify` sets NEXT_DIST_DIR). Disposable
  // by construction: it exists only so a post-turn build cannot overwrite the live
  // dev server's .next. Same disposal as .source.
  '.next-verify',
] as const;

export function buildDehydrateExcludes(): string {
  const parts: string[] = [];
  for (const dir of DEHYDRATE_APP_DIRS) {
    const p = tarPrefix(dir);
    for (const d of DEHYDRATE_EXCLUDE_SUBPATHS) {
      parts.push(`--exclude="${p}/${d}" --exclude="${p}/${d}/*"`);
    }
    // Our expo-web boot log (a file, so no `/*` companion).
    parts.push(`--exclude="${p}/.expo-web.log"`);
  }
  return parts.join(' ');
}

/** Regenerable trees the STATIC snapshot copy skips, relative to one app dir.
 *  `.next` is excluded WHOLE here (unlike the untar list) because the one part
 *  worth keeping is re-added afterwards by buildNextCachePreserveScript. */
const SNAPSHOT_EXCLUDE_SUBPATHS = [
  'node_modules', '.next', '.next-verify', '.expo', '.expo-web.log', '.metro-cache', 'web-build', 'dist',
  '.turbo', '.cache', '.figma', '.source',
  // '.git' deliberately absent — see DEHYDRATE_EXCLUDE_SUBPATHS. The snapshot is
  // the tar's SOURCE, so excluding history here would drop it from the backup no
  // matter what the tar excludes say.
] as const;

/**
 * Excludes for the `tar -C /app` snapshot copy, applied under EVERY app dir
 * (FIX-DD). Root-only patterns meant a dual workspace copied `website/node_modules`
 * and `website/.next` into the snapshot — hundreds of MB duplicated onto the
 * container overlay, and a pre-existing `.next` that the FIX-R cache copy would
 * then nest inside itself. The snapshot dir itself is excluded once, at the root
 * where it lives, so the copy cannot recurse into its own output.
 */
export function buildDehydrateSnapshotExcludes(snapshotName: string): string {
  const parts: string[] = [];
  for (const dir of DEHYDRATE_APP_DIRS) {
    const p = tarPrefix(dir);
    for (const d of SNAPSHOT_EXCLUDE_SUBPATHS) parts.push(`--exclude=${p}/${d}`);
  }
  parts.push(`--exclude=./${snapshotName}`);
  return parts.join(' ');
}

/**
 * Shell condition proving the snapshot is usable: the sentinel manifest exists at
 * the root OR at either dual app dir (FIX-DD). When it fails, dehydrate degrades
 * to tarring the live `/app` — which for a dual project was the permanent state,
 * so every dual dehydrate raced the running dev servers instead of reading a
 * static tree. Used verbatim by both the in-script echo and the verify exec.
 */
export function buildSnapshotSentinelTest(snapDir: string, sentinelFile = 'package.json'): string {
  const file = /^[\w.-]+$/.test(sentinelFile) ? sentinelFile : 'package.json';
  return DEHYDRATE_APP_DIRS.map((d) => `test -f ${snapDir}/${underAppDir(d, file)}`).join(' || ');
}

/**
 * Bound a docker await so a wedged daemon call (a hijacked Tty attach stream
 * that never signals end, a putArchive that never flushes, an exec whose demux
 * never ends) fails FAST and LOUD instead of hanging the whole generation
 * pipeline forever. The error names the step so the culprit is obvious in logs.
 */
async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`hydrate step "${label}" timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class VolumeService {
  constructor(
    private readonly docker: Dockerode,
    private readonly log?: FastifyBaseLogger,
  ) {}

  /**
   * Stable, collision-free volume name for a workspace (ADR-0002).
   *
   * `vsl-ws-` rather than the old `md-proj-`: this host also runs the
   * separate Microdolphin deployment, whose volumes carry the `md-` prefix. A
   * shared prefix means a prune or a prefix-matched sweep on either side can
   * take the other's workspaces — the same class of collision T019 removed for
   * container labels and networks.
   */
  volumeName(projectId: string): string {
    return `vsl-ws-${projectId}`;
  }

  /** Create the project volume if it does not already exist. Idempotent. */
  async ensureProjectVolume(projectId: string): Promise<string> {
    const name = this.volumeName(projectId);
    try {
      await this.docker.getVolume(name).inspect();
    } catch {
      await this.docker.createVolume({
        Name: name,
        Labels: {
          'vessel.workspace_id': projectId,
          'vessel.project_id': projectId,
          'vessel.kind': 'workspace',
        },
      });
      this.log?.info({ projectId, volume: name }, 'project_volume_created');
    }
    return name;
  }

  /**
   * Ensure the busybox helper image is present locally. Without it
   * createContainer below fails with a 404 ("No such image") that, when
   * swallowed, looks like a silent dehydrate/hydrate no-op. Pull it once on
   * first miss; if the pull itself fails (offline / registry down) throw a
   * clear, actionable error instead of letting the helper-create fail opaquely.
   */
  private async ensureHelperImage(): Promise<void> {
    try {
      await this.docker.getImage(HELPER_IMAGE).inspect();
      return;
    } catch {
      // Not present — pull it.
    }
    try {
      const stream = await this.docker.pull(HELPER_IMAGE);
      // pull returns a progress stream; followProgress drains it to completion.
      // Bounded: a stalled registry pull must fail fast (with the actionable
      // message below) instead of hanging the first generation forever.
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          this.docker.modem.followProgress(
            stream,
            (err: Error | null) => (err ? reject(err) : resolve()),
          );
        }),
        120_000,
        'pull busybox',
      );
      this.log?.info({ image: HELPER_IMAGE }, 'volume_helper_image_pulled');
    } catch (err) {
      throw new Error(
        `Volume helper image "${HELPER_IMAGE}" is missing and could not be pulled ` +
          `(${err instanceof Error ? err.message : String(err)}). ` +
          `Pre-pull it on the sandbox host (\`docker pull ${HELPER_IMAGE}\`) so ` +
          `workspace hydrate/dehydrate can run.`,
      );
    }
  }

  /** Delete the project volume — only on project deletion, never on idle stop. */
  async removeProjectVolume(projectId: string): Promise<void> {
    try {
      await this.docker.getVolume(this.volumeName(projectId)).remove({ force: true });
      this.log?.info({ projectId }, 'project_volume_removed');
    } catch (err) {
      this.log?.warn({ err, projectId }, 'project_volume_remove_failed');
    }
  }

  /**
   * Restore the project volume's contents into the container's /app.
   *
   * A brand-new project has an EMPTY volume — that is a legitimate no-op, not a
   * failure (`{ hydrated: true, fileCount: 0 }`). The distinction the callers
   * care about:
   *   • generation (prepareForGeneration) tolerates an empty restore — it is
   *     about to write a fresh /app anyway.
   *   • resume (hydrateAndBootPreview) must NOT boot a preview over an empty
   *     /app — it surfaces `fileCount === 0` as a hard error so the caller rolls
   *     back instead of showing a blank preview.
   * A real INFRA failure (helper crash, broken pipe, missing helper image) now
   * THROWS rather than silently returning { hydrated: false }: swallowing it
   * made a corrupt/empty restore look like a clean resume. `fileCount` is the
   * number of top-level entries the volume tar carried, so the caller can tell
   * "empty volume" apart from "restored real code".
   */
  /**
   * Restore a workspace volume's contents INTO a container's /app.
   *
   * > [!warning] NOT ON THE RESUME PATH SINCE T046, and it must not go back.
   * > `/app` is the volume (ADR-0002), so calling this on a normally-bound
   * > container copies the volume onto itself — measured at 17.4 s for a
   * > workspace whose files were already in place. Resume asks
   * > `countAppEntries` instead.
   *
   * Kept as the restore primitive for a container whose /app is NOT the
   * workspace volume — a backup restore, or a rebuild onto a fresh volume.
   */
  async hydrateWorkspace(
    containerId: string,
    projectId: string,
  ): Promise<{ hydrated: boolean; fileCount: number }> {
    await this.ensureHelperImage();
    const volume = await this.ensureProjectVolume(projectId);
    let helper: Dockerode.Container | null = null;
    try {
      helper = await this.docker.createContainer({
        Image: HELPER_IMAGE,
        // Raw tar of the volume contents to stdout; stderr suppressed so the
        // Tty stream is a clean archive. Count the volume's top-level entries on
        // stderr is unavailable (Tty), so the caller derives emptiness from the
        // explicit fileCount probe below instead.
        //
        // `-p` (preserve permissions): the volume stores node_modules/.bin/* with
        // their exec bits, and the create-side tar MUST stamp those modes into the
        // archive headers so putArchive restores them into /app — otherwise the
        // dev-server shims (node_modules/.bin/next, vite, expo) land non-executable
        // and `npm run dev` dies with `next: Permission denied` (EACCES). Without
        // -p, busybox tar emits headers with default modes and the exec bit is lost
        // through the copy. (The post-hydrate chmod below is a second guard.)
        //
        // OWNERSHIP REMAP (astra uid 1100): the volume stores /app as root:root, so
        // a plain restore lands a root-owned tree into the sandbox. But the engine
        // runs as `astra` (uid 1100) and /app is 1777-sticky — astra can CREATE new
        // files but CANNOT write or delete the root-owned restored ones, so a REFINE
        // engine can't edit the very code it's iterating on, and a restarted
        // opencode-astra crashes writing the root-owned session DB. The sandbox
        // can't fix this itself (CAP_CHOWN is dropped: CapDrop:ALL + only
        // SETUID/SETGID). This helper is full-cap (no cap-drop), so remap ownership
        // HERE: copy the :ro volume into a writable scratch tree, chown it to astra
        // (numeric 1100 — busybox has no `astra` passwd entry), then tar THAT so
        // putArchive lands an astra-owned, editable /app. Fixes existing root-owned
        // volumes on restore without mutating the (still :ro) volume.
        Cmd: [
          'sh',
          '-c',
          'cp -a /vol /volc 2>/dev/null; chown -R 1100:1100 /volc 2>/dev/null; tar -C /volc -cpf - . 2>/dev/null',
        ],
        Tty: false,
        HostConfig: {
          Binds: [`${volume}:/vol:ro`],
          AutoRemove: false,
          NetworkMode: 'none',
        },
      });
      const raw = (await helper.attach({
        stream: true,
        stdout: true,
        stderr: true,
        hijack: true,
      })) as unknown as NodeJS.ReadableStream;
      // Tty:false multiplexes stdout/stderr with Docker's 8-byte frame headers,
      // so de-multiplex back into the RAW tar (stdout) before putArchive; stderr
      // (tar runs 2>/dev/null anyway) drains into a sink. Streaming the helper's
      // stdout as a TTY instead — the old approach — corrupted the binary tar.
      const tarStream = new PassThrough();
      const errSink = new PassThrough();
      errSink.resume();
      // Defensive: a broken hijacked socket must surface as a caught rejection,
      // not an unhandled 'error' event that crashes the worker (see dehydrate).
      let pipeError: unknown = null;
      raw.on('error', (err: unknown) => {
        pipeError = err;
        this.log?.warn({ err, projectId, containerId }, 'hydrate_pipe_error');
        tarStream.destroy(err instanceof Error ? err : new Error(String(err)));
      });
      raw.on('end', () => tarStream.end());
      this.docker.modem.demuxStream(raw, tarStream, errSink);
      await helper.start();
      this.log?.info({ projectId, containerId }, 'hydrate_helper_started');
      // putArchive consumes the (de-muxed) tar stream to completion under /app.
      // Bounded: the hijacked attach stream can fail to signal end after the
      // helper exits, leaving this await hung forever (a silent pipeline wedge).
      const targetForPut = await resolveSandboxContainer(this.docker, containerId);
      await withTimeout(
        targetForPut.putArchive(tarStream, { path: '/app' }),
        60_000,
        'putArchive',
      );
      this.log?.info({ projectId, containerId }, 'hydrate_putarchive_done');
      await withTimeout(helper.wait(), 30_000, 'helper.wait');
      this.log?.info({ projectId, containerId }, 'hydrate_helper_waited');
      if (pipeError) throw pipeError;
      // Belt-and-suspenders for the exec bit: even with `tar -cpf` on the create
      // side, re-arm every node_modules/.bin shim after the restore so a stale
      // volume tarred before the -p fix (or any mode-dropping path) still boots a
      // dev server. chmod follows the .bin symlinks to their real targets; a
      // harmless no-op when the bits are already set. Non-fatal and best-effort —
      // the targeted preview-boot chmod in pipeline.service is the final backstop.
      await this.restoreBinExecBits(containerId).catch((err: unknown) => {
        this.log?.warn({ err, projectId, containerId }, 'hydrate_chmod_bin_failed');
      });
      // Probe how much code actually landed in /app: an empty volume restores
      // nothing, which resume must treat as a failure (not a blank preview).
      const fileCount = await this.countAppEntries(containerId);
      this.log?.info({ projectId, containerId, fileCount }, 'workspace_hydrated');
      return { hydrated: true, fileCount };
    } catch (err) {
      // Loud, not silent: a hydrate failure that the caller ignored is exactly
      // how resume ended up booting an empty/garbage /app.
      this.log?.error({ err, projectId, containerId }, 'hydrate_workspace_failed');
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      if (helper) await helper.remove({ force: true }).catch(() => undefined);
    }
  }

  /**
   * Count the top-level entries under /app inside the container (excluding `.`
   * and `..`). Best-effort: a probe failure returns 0 (treated as empty), which
   * is the safe/conservative reading for resume.
   *
   * Public since T046: it used to be hydrate's own way of telling an empty
   * restore from a real one, and it is now what the resume path asks INSTEAD of
   * restoring. See the note on hydrateWorkspace.
   */
  async countAppEntries(containerId: string): Promise<number> {
    try {
      const exec = await (await resolveSandboxContainer(this.docker, containerId)).exec({
        Cmd: ['sh', '-c', 'ls -A /app 2>/dev/null | wc -l'],
        AttachStdout: true,
        AttachStderr: false,
      });
      const stream = await exec.start({ hijack: false, stdin: false });
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve) => {
        // Bound the wait: a wedged exec demux must degrade to "empty" (0), not
        // hang the hydrate path.
        const t = setTimeout(() => resolve(), 15_000);
        const done = (): void => {
          clearTimeout(t);
          resolve();
        };
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', done);
        stream.on('error', done);
      });
      // Strip Docker's 8-byte multiplex frame header(s) defensively, then parse
      // the trailing integer.
      const text = Buffer.concat(chunks).toString('utf8').replace(/[^\d]/g, ' ').trim();
      const n = parseInt(text.split(/\s+/).pop() || '0', 10);
      return Number.isFinite(n) ? n : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Re-arm the exec bit on every node_modules/.bin shim under /app after a
   * hydrate, so a dev-server binary (next/vite/expo/metro) restored through a
   * mode-dropping copy is still executable. Recurses one level so a monorepo /
   * BOTH layout (/app/website, /app/mobile-app) is covered as well as the
   * single-engine /app/node_modules/.bin. Runs as root (the helper-restored tree
   * may be root-owned); `|| true` swallows no-match / not-owner noise.
   */
  private async restoreBinExecBits(containerId: string): Promise<void> {
    const exec = await (await resolveSandboxContainer(this.docker, containerId)).exec({
      // CRITICAL: the entries in node_modules/.bin (next, vite, expo, …) are
      // SYMLINKS to their real targets (e.g. node_modules/next/dist/bin/next).
      // `chmod -R` does NOT dereference symlinks during traversal, so a plain
      // `chmod -R +x .bin` no-ops on every shim and the real binary keeps its
      // dropped exec bit — the exact `next: Permission denied` (rc 126/127) seen
      // on resume over a stale volume. `find -L … -type f` FOLLOWS the symlinks
      // so chmod lands on the actual target files. Cover both the root app and
      // any nested workspace package (`/app/*/node_modules/.bin`).
      Cmd: [
        'sh',
        '-c',
        'for b in /app/node_modules/.bin /app/*/node_modules/.bin; do ' +
          '[ -d "$b" ] && find -L "$b" -type f -exec chmod +x {} + 2>/dev/null; ' +
          'done; true',
      ],
      AttachStdout: false,
      AttachStderr: false,
    });
    const stream = await exec.start({ hijack: false, stdin: false });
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
      // exec state so this resolves when chmod actually finishes (ms) instead of
      // burning the full 15s timeout, which is a chunk of the per-claim latency.
      timers.push(setTimeout(done, 15_000));
      timers.push(setInterval(() => {
        exec.inspect().then((i) => { if (!i.Running) done(); }).catch(() => undefined);
      }, 200));
      stream.on('end', done);
      stream.on('close', done);
      stream.on('error', done);
    });
  }

  /** Run a shell command in the container and resolve when it exits (poll-based,
   *  no stdio attach). Best-effort — swallows errors; used for the dehydrate snapshot. */
  private async runExecAndWait(containerId: string, cmd: string, timeoutMs = 30_000): Promise<void> {
    try {
      const exec = await (await resolveSandboxContainer(this.docker, containerId)).exec({
        Cmd: ['sh', '-c', cmd],
        AttachStdout: false,
        AttachStderr: false,
      });
      const stream = await exec.start({ hijack: false, stdin: false });
      await new Promise<void>((resolve) => {
        let settled = false;
        const timers: NodeJS.Timeout[] = [];
        const done = (): void => {
          if (settled) return;
          settled = true;
          for (const h of timers) clearTimeout(h);
          resolve();
        };
        timers.push(setTimeout(done, timeoutMs));
        timers.push(
          setInterval(() => {
            exec.inspect().then((i) => { if (!i.Running) done(); }).catch(() => undefined);
          }, 200),
        );
        (stream as unknown as NodeJS.ReadableStream).on('end', done);
        (stream as unknown as NodeJS.ReadableStream).on('close', done);
        (stream as unknown as NodeJS.ReadableStream).on('error', done);
      });
    } catch {
      /* best-effort */
    }
  }

  /**
   * Build a STATIC snapshot of /app under /tmp so the getArchive tar reads a tree
   * that isn't being written to. Without it, the still-running dev server (Expo
   * `expo start --web`, and to a lesser extent Next) writes .expo/.next/metro
   * caches DURING the read-side tar, which breaks the stream mid-flight
   * (dehydrate_pipe_error) and aborts the volume swap — the reason a mobile
   * dehydrate fails where a settled web one usually doesn't. The snapshot excludes
   * the same heavy/regenerable dirs the volume already omits, so it's small
   * (source only) and fits the /tmp tmpfs. Returns the path to getArchive, or
   * '/app/.' if the snapshot couldn't be built (degrade to the old behavior).
   */
  // Under /app (same overlay fs /app/. archives from) — NOT /tmp: docker getArchive
  // can't read the tmpfs mount ("Could not find the file /tmp/... in container").
  // Non-hidden name; excluded from its own source tar so it doesn't recurse, and
  // removed from the volume by the dehydrate exclude list + cleaned up after.
  private readonly DEHYDRATE_SNAPSHOT_NAME = '__astra_dehydrate_snap__';
  private readonly DEHYDRATE_SNAPSHOT_DIR = `/app/__astra_dehydrate_snap__`;
  private async buildDehydrateSnapshot(containerId: string): Promise<string> {
    const snap = this.DEHYDRATE_SNAPSHOT_DIR;
    const excludes = buildDehydrateSnapshotExcludes(this.DEHYDRATE_SNAPSHOT_NAME);
    const sentinelTest = buildSnapshotSentinelTest(snap);
    // tar-pipe /app -> snapshot dir. 2>/dev/null swallows "file changed as we read
    // it" warnings (tar still captures the file's pre-change bytes and continues);
    // `true` keeps the exec green. The COPY is a one-shot read that tolerates churn
    // far better than a streamed getArchive whose broken pipe kills the whole swap.
    //
    // Then re-add the things inside the excluded dirs that are worth carrying:
    // the Next dev compile cache (FIX-R) and, for a dual project's mobile half,
    // the redirected Metro transform cache (FIX-1b). See buildNextCachePreserveScript
    // / buildMetroCachePreserveScript.
    const cmd =
      `rm -rf ${snap}; mkdir -p ${snap}; ` +
      `tar -C /app ${excludes} -cpf - . 2>/dev/null | tar -C ${snap} -xpf - 2>/dev/null; ` +
      buildNextCachePreserveScript(snap) +
      `; ` +
      buildMetroCachePreserveScript(snap) +
      `; if ${sentinelTest}; then echo SNAP_OK; else echo SNAP_EMPTY; fi; true`;
    await this.runExecAndWait(containerId, cmd, 60_000);
    // Verify the snapshot carries the sentinel; if the copy produced nothing
    // usable, fall back to tarring /app directly (old behavior).
    let ok = false;
    try {
      const check = await (await resolveSandboxContainer(this.docker, containerId)).exec({
        Cmd: ['sh', '-c', `if ${sentinelTest}; then echo yes; else echo no; fi`],
        AttachStdout: true,
        AttachStderr: false,
      });
      const stream = await check.start({ hijack: false, stdin: false });
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve) => {
        (stream as unknown as NodeJS.ReadableStream).on('data', (c: Buffer) => chunks.push(c));
        (stream as unknown as NodeJS.ReadableStream).on('end', () => resolve());
        (stream as unknown as NodeJS.ReadableStream).on('error', () => resolve());
        setTimeout(resolve, 5_000);
      });
      ok = Buffer.concat(chunks).toString('utf8').includes('yes');
    } catch {
      ok = false;
    }
    return ok ? `${snap}/.` : '/app/.';
  }

  /**
   * Copy a container's /app INTO the project volume — the explicit BACKUP
   * primitive (ADR-0002), not a step in generation, refine, cancel or stop.
   *
   * > [!warning] NOT ON THE GENERATION PATH SINCE T106b, and it must not go
   * > back. `/app` IS the workspace volume (ADR-0002), so on a normally-bound
   * > container this copies the volume ONTO ITSELF — and the swap below parks
   * > every top-level entry of the volume into `/vol/.old` and promotes a staged
   * > tree that deliberately EXCLUDES `.next`. On a LIVE workspace that deletes
   * > `.next/static` out from under the running `next dev`, which then keeps
   * > answering `GET /` with a 200 whose every client chunk 404s — no hydration,
   * > no 3D, and every host-side probe still reporting the preview healthy.
   * > Measured on the first real generation: `workspace_dehydrated` 21:40:10,
   * > `/app/.next` re-created 21:40:20, `main-app.js` 404 forever after (see
   * > `.agent/logs.md` `## T106`). `assertNotLiveWorkspaceVolume` now REFUSES
   * > that shape, so the next missed call site throws instead of quietly
   * > breaking the preview it just finished building.
   *
   * Still the right primitive where `/app` is NOT the workspace volume: an
   * explicit backup onto a fresh volume, or a rebuild. The exclude list and the
   * sentinel machinery below govern BACKUPS only.
   *
   * NON-DESTRUCTIVE ON FAILURE (the core fix). The OLD path cleared the volume
   * (`rm -rf /vol/*`) and THEN untarred /app in one shot, with tar stderr piped
   * to /dev/null and all errors swallowed. So a FAILED generation — or a tar
   * stream that broke mid-pipe — would wipe a previously-good volume and leave
   * it empty/half-written; resume then hydrated that garbage. No caller gates
   * this on a successful generation any more, because no generation calls it,
   * but we defend in depth here regardless:
   *
   *   1. Untar the incoming /app stream into a FRESH STAGING DIR (`/vol/.staging`)
   *      — the live volume contents are NOT touched yet.
   *   2. Verify the staged tree is real: a `package.json` sentinel must exist
   *      (every generated app has one). If the tar errored, was empty, or is
   *      corrupt, the sentinel is absent → ABORT and leave the live volume
   *      exactly as it was. No clear, no clobber.
   *   3. Only on a verified staging dir do we atomically swap: move the old
   *      contents aside, promote staging to the volume root, then delete the
   *      old. A failure mid-swap still leaves either the new or the old tree —
   *      never an empty volume.
   *
   * Heavy regenerable dirs are excluded (node_modules reinstalled on resume;
   * .next/.turbo/.cache are build output; .git is internal) — aligned with the
   * S3-zip exclude list in container.service.ts extractWorkspace. The staged
   * design context is generation-scoped and must never survive: the pipeline
   * removes /app/.figma before dehydrating, and we also exclude it here.
   *
   * THROWS on failure (it no longer silently swallows) — including the T106b
   * refusal above. The caller must not report the backup as taken; the existing
   * volume is intact either way, which is the property that matters.
   */
  async dehydrateWorkspace(
    containerId: string,
    projectId: string,
    sentinelFiles: string[] = ['package.json'],
  ): Promise<void> {
    await this.ensureHelperImage();
    const volume = await this.ensureProjectVolume(projectId);
    let helper: Dockerode.Container | null = null;
    try {
      // T106b — refuse a self-copy before touching anything. Inside the try on
      // purpose: the catch below logs `dehydrate_workspace_failed` at error level
      // and re-throws, which is exactly the loudness this guard exists for.
      await this.assertNotLiveWorkspaceVolume(containerId, projectId, volume);
      // Snapshot /app to a static tree first so the read-side tar never races the
      // running dev server (the dehydrate_pipe_error root cause). Falls back to
      // '/app/.' if the snapshot couldn't be built.
      const archivePath = await this.buildDehydrateSnapshot(containerId);
      // Contents of the snapshot (entries relative to it, no leading "app/").
      // If the snapshot path can't be archived for any reason, fall back to
      // tarring /app directly so a snapshot bug never regresses a working
      // (settled) dehydrate.
      let tarStream: NodeJS.ReadableStream;
      try {
        tarStream = (await (await resolveSandboxContainer(this.docker, containerId)).getArchive({
          path: archivePath,
        })) as unknown as NodeJS.ReadableStream;
      } catch (err) {
        if (archivePath === '/app/.') throw err;
        this.log?.warn({ err, projectId, containerId, archivePath }, 'dehydrate_snapshot_archive_failed_fallback_app');
        tarStream = (await (await resolveSandboxContainer(this.docker, containerId)).getArchive({
          path: '/app/.',
        })) as unknown as NodeJS.ReadableStream;
      }
      // The helper:
      //   1. extracts the incoming tar into a clean /vol/.staging,
      //   2. verifies /vol/.staging/package.json exists (the sentinel) — if it
      //      does NOT, exits NON-ZERO without touching the live volume, so a
      //      failed/empty/corrupt tar can never clobber good code,
      //   3. atomically swaps staging into the volume root: park the existing
      //      top-level entries under /vol/.old, move every staged entry up to
      //      /vol, then drop /vol/.old. tar stderr is kept (helper is non-Tty,
      //      demux-free stdin pipe) and surfaced on failure instead of /dev/null.
      helper = await this.docker.createContainer({
        Image: HELPER_IMAGE,
        Cmd: [
          'sh', '-c',
          'set -e; ' +
            'rm -rf /vol/.staging /vol/.old; mkdir -p /vol/.staging; ' +
            // `-p` (preserve permissions) on extract so the source /app's mode
            // bits — notably node_modules/.bin/* exec bits — survive into the
            // staged tree and therefore into the volume. The hydrate side tars
            // with `-cpf`, so a future restore re-reads executable shims and the
            // dev server boots clean instead of `next: Permission denied`.
            'tar -C /vol/.staging -xpf - ' +
            buildDehydrateExcludes() +
            '; ' +
            // Sentinel: a real generated /app carries one of the manifest files.
            // Its absence means the tar was empty/corrupt/aborted — bail WITHOUT
            // having destroyed anything. Default = package.json (greenfield);
            // partial-gen passes a broader list so non-Node repos persist too.
            buildDehydrateSentinelCheck(sentinelFiles) +
            // Atomic-ish swap: move current top-level entries aside, promote
            // staged entries to the root, then remove the parked old tree. Done
            // with mv (rename within the same volume) so there is no window where
            // the volume is empty if the process dies — at any instant the data
            // is in /vol, /vol/.old, or /vol/.staging.
            'mkdir -p /vol/.old; ' +
            'for e in /vol/* /vol/.[!.]*; do ' +
            'case "$e" in /vol/.staging|/vol/.old) continue;; esac; ' +
            '[ -e "$e" ] && mv "$e" /vol/.old/ 2>/dev/null || true; done; ' +
            'for e in /vol/.staging/* /vol/.staging/.[!.]*; do ' +
            '[ -e "$e" ] && mv "$e" /vol/ 2>/dev/null || true; done; ' +
            'rm -rf /vol/.staging /vol/.old',
        ],
        AttachStdin: true,
        OpenStdin: true,
        StdinOnce: true,
        Tty: false,
        HostConfig: {
          Binds: [`${volume}:/vol`],
          AutoRemove: false,
          NetworkMode: 'none',
        },
      });
      const stream = await helper.attach({
        stream: true,
        stdin: true,
        stdout: true,
        stderr: true,
        hijack: true,
      });
      await helper.start();
      // Pump the workspace tar into the helper's stdin. `.pipe()` does NOT
      // forward destination 'error' events, and the hijacked attach socket can
      // break (the source container gets reaped, or the helper's StdinOnce stdin
      // closes) mid-write — the resulting EPIPE is emitted as an 'error' event
      // on the socket. With no listener that becomes an *unhandled* 'error'
      // event, which the surrounding try/catch CANNOT catch (it is an
      // EventEmitter error, not a rejected promise) — and it crashes the whole
      // process, taking every other in-flight generation with
      // it. Listen on both ends and resolve so a broken pipe degrades to a
      // captured error we re-throw below (NOT a swallowed warning — a half-piped
      // tar must abort the swap, which the sentinel check above enforces).
      const src = tarStream as unknown as NodeJS.ReadableStream;
      const dest = stream as unknown as NodeJS.WritableStream;
      let pipeError: unknown = null;
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = (err?: unknown): void => {
          if (settled) return;
          settled = true;
          if (err) {
            pipeError = err;
            this.log?.warn({ err, projectId, containerId }, 'dehydrate_pipe_error');
          }
          resolve();
        };
        src.on('error', (err: unknown) => done(err));
        dest.on('error', (err: unknown) => done(err));
        src.on('end', () => done());
        dest.on('finish', () => done());
        dest.on('close', () => done());
        src.pipe(dest);
      });
      const result = (await helper.wait()) as { StatusCode?: number };
      const exitCode = result.StatusCode ?? 0;
      // Surface the helper's stderr (no longer /dev/null'd) so a real failure is
      // diagnosable instead of a silent no-op.
      const stderr = await this.collectLogs(helper).catch(() => '');
      if (pipeError) {
        throw new Error(
          `dehydrate tar pipe broke (volume left intact): ` +
            `${pipeError instanceof Error ? pipeError.message : String(pipeError)}`,
        );
      }
      if (exitCode !== 0) {
        throw new Error(
          `dehydrate helper exited ${exitCode} (volume left intact)` +
            (stderr ? `: ${stderr.trim().slice(0, 500)}` : ''),
        );
      }
      this.log?.info({ projectId, containerId }, 'workspace_dehydrated');
    } catch (err) {
      // Loud, not silent. The volume is non-destructively preserved by the
      // staging+sentinel scheme above, so a thrown failure here means "not
      // persisted" — never "persisted as garbage".
      this.log?.error({ err, projectId, containerId }, 'dehydrate_workspace_failed');
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      if (helper) await helper.remove({ force: true }).catch(() => undefined);
    }
  }

  /**
   * Refuse a dehydrate whose target container's `/app` IS the volume we are
   * about to write. The T106b guard.
   *
   * `dehydrateWorkspace` is a copy INTO `vsl-ws-<projectId>`. If that volume is
   * also the SOURCE, the copy is a self-copy, and its staging swap transiently
   * empties the directory a live `next dev` is serving — permanently, for the
   * chunks the excluded `.next` took with it. Since ADR-0002 that is the shape
   * of every workspace container, so the only containers this primitive may
   * legitimately run against are the ones whose `/app` is something else.
   *
   * Fails LOUD rather than degrading. This defect survived three separate call-
   * site removals (T039 removed three paths, T046 the resume and the stop) and
   * cost the project its first real generation's preview, because the fourth
   * call site did not fail — it succeeded, and returned a workspace whose page
   * served 200 with no JavaScript. A missed call site must now throw where it is
   * written.
   *
   * An UNINSPECTABLE container does not block: the same daemon that cannot
   * answer `inspect` cannot answer the `getArchive` two lines later either, so
   * nothing proceeds on an unknown container anyway, and turning a transient
   * daemon hiccup into a hard refusal would break the backup path for a reason
   * that has nothing to do with this defect.
   */
  private async assertNotLiveWorkspaceVolume(
    containerId: string,
    projectId: string,
    volume: string,
  ): Promise<void> {
    let mounts: Array<{ Destination?: string; Name?: string }> | undefined;
    try {
      const info = (await (
        await resolveSandboxContainer(this.docker, containerId)
      ).inspect()) as { Mounts?: Array<{ Destination?: string; Name?: string }> };
      mounts = info.Mounts;
    } catch (err) {
      this.log?.warn(
        { err, projectId, containerId, volume },
        'dehydrate_live_volume_check_inconclusive',
      );
      return;
    }
    if (!isLiveWorkspaceVolumeMount(mounts, volume)) return;
    throw new Error(
      `dehydrateWorkspace refused: container ${containerId} has the workspace volume ` +
        `"${volume}" mounted at ${WORKSPACE_MOUNT_DESTINATION}, so this would copy the ` +
        `volume onto itself and transiently delete .next from under the live dev server ` +
        `(ADR-0002, T106b). ${WORKSPACE_MOUNT_DESTINATION} IS the durable store — there ` +
        `is nothing to persist. Use this primitive only on a container whose ` +
        `${WORKSPACE_MOUNT_DESTINATION} is NOT the workspace volume.`,
    );
  }

  /** Drain a finished helper container's combined logs (stdout+stderr). */
  private async collectLogs(helper: Dockerode.Container): Promise<string> {
    const buf = (await helper.logs({
      stdout: true,
      stderr: true,
      follow: false,
    })) as unknown as Buffer;
    return Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  }
}
