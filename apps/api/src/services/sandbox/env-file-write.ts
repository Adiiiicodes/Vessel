// env-file-write.ts — the ONE way core-services mutates a generated app's
// `.env.local`, and the reason the write is now provable rather than assumed.
//
// ── THE BUG THIS EXISTS TO KILL ──────────────────────────────────────────────
//
// Production, project 6e418111 (2026-08-05). The delivered site rendered but
// every database read failed ("We could not load the menu right now"), while
// `preview_step provision_app_db ok:true` was logged, the schema was verifiably
// applied to Neon (11 DDL statements, 5 tables) and the admin panel seeded 49
// fields. The DSN simply never reached the app: `/app/.env.local` still held
// ONLY the three keys the credentials swap had written 28 minutes earlier, and
// a full, correct `/app/.env.local.next` — creds + DATABASE_URL + NEON_URL +
// AUTH_SECRET — sat next to it, never renamed into place.
//
// Two independent defects produced that, and this module closes both.
//
// 1. THE `mv` COULD NOT SUCCEED, AND HAD NOT SINCE 2026-08-02.
//
//    `/app` in the sandbox is `drwxrwxrwt root root` — mode 1777, STICKY. In a
//    sticky directory `rename(2)` over an existing file requires the caller to
//    own that file, or own the directory, or hold CAP_FOWNER. The container
//    runs CapDrop:ALL, so nobody holds CAP_FOWNER, not even uid 0.
//
//    `app-credentials`' swap (shipped 2a7d7710, 2026-08-02) runs as ROOT at the
//    very start of every web build, so from that commit on `/app/.env.local` is
//    ROOT-owned on every generation. `provisionAppDatabase` runs its execs as
//    the WORKSPACE user (`astra`) — deliberately, so the dev server can read
//    what it writes. astra owns neither `.env.local` nor `/app`, so its
//    `mv .env.local.next .env.local` returned EPERM every single time, leaving
//    the temp file behind. This was never a race and never intermittent: EVERY
//    DB-backed web generation since 2026-08-02 shipped without its DSN.
//
//    The fix is not a `chown` — `chown` needs CAP_CHOWN, which is also dropped
//    (see the warning in `bootPreviewBestEffort`). It is to run env writes as
//    ROOT, whose fsuid matches `/app`'s owner and therefore passes the sticky
//    check unconditionally. The file lands 0644 root-owned, which is exactly
//    what the credentials swap has always produced and what `next dev` (running
//    as astra) has always successfully READ.
//
// 2. NOTHING CHECKED. `makeExec` returns stdout+stderr and never inspects the
//    exit code, so the `.catch()` on the write could not fire for a shell
//    failure — `db_provision_envwrite_failed` was unloggable by construction and
//    the step reported `ok:true` on a write that had not happened.
//
//    So the command now PROVES itself: after the move it greps the live file for
//    every key it was supposed to land and echoes a marker only if they are all
//    there. Absence of that marker is a provisioning FAILURE, not a warning.
//
// ── AND ONE HAZARD THAT HAD NOT BITTEN YET ───────────────────────────────────
//
// Both writers used the SAME temp path, `.env.local.next`. The credentials swap
// and the DSN injection therefore had a window in which each could truncate the
// other's half-built file and move the result into place, losing whichever set
// of keys lost the race. Every write now uses `.env.local.next.<tag>.$$` — the
// writer's name plus the shell's PID — so two writers cannot collide even when
// they genuinely overlap.
//
// Pure string construction: the contract is testable without a container, which
// is the only reason the shape above can be pinned by unit tests at all.

/**
 * Echoed by the built command if — and only if — every key it was asked to
 * write is present in `.env.local` AFTER the atomic move.
 *
 * Deliberately noisy and unlikely to occur in a dotenv file or in `mv`/`grep`
 * stderr, because the caller's whole judgement rests on a substring match
 * against the combined stdout+stderr of a docker exec.
 */
export const ENV_WRITE_VERIFIED_MARKER = '__MD_ENV_WRITE_VERIFIED__';

export interface EnvMergeSpec {
  /** Directory holding the `.env.local` to merge into (e.g. `/app`). */
  workDir: string;
  /**
   * Short identifier for the WRITER, not the write — `dsn`, `creds`.
   *
   * Combined with the shell's PID to name the temp file, so two writers running
   * at once cannot clobber each other's staging file. Restricted to a safe
   * charset because it lands verbatim in a shell word.
   */
  tempTag: string;
  /**
   * Keys this write OWNS: stripped from the existing file, then appended fresh.
   * Order is preserved. Every one of these is verified after the move.
   */
  set: ReadonlyArray<readonly [string, string]>;
  /**
   * Keys appended ONLY when the merged file does not already carry them.
   *
   * This is how `AUTH_SECRET` survives a resume: it signs live session cookies,
   * so re-generating it on every boot would log every user out of their own app.
   * Verified after the move too — the file must end up with a value either way.
   */
  preserve?: ReadonlyArray<readonly [string, string]>;
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TAG_RE = /^[a-z0-9-]+$/;

/**
 * Strip the four characters that turn a single-quoted shell value into a
 * corrupted file or an injected command.
 *
 * The callers' values cannot currently contain them (a Neon DSN has no quote, a
 * generated password is alphanumeric by construction, a hex secret is hex) — the
 * escaping is here so that a future change to any of those generators cannot
 * silently become a shell injection.
 */
function shellSafe(value: string): string {
  return value.replace(/['\\\r\n]/g, '');
}

/**
 * A single `sh -c` command that merges keys into `<workDir>/.env.local`
 * atomically and then PROVES the result.
 *
 * Shape, in order:
 *   1. `cd` into the workspace, or exit quietly (no workspace = nothing to do).
 *   2. Stage into a writer-unique temp file, `trap`ped so an interrupted chain
 *      cleans up after itself instead of leaving the litter that first exposed
 *      this bug.
 *   3. Copy every line of the old file EXCEPT the keys we own, append ours,
 *      then add the `preserve` keys only if still absent.
 *   4. `chmod 0644` — the mode `.env.local` ends up with is inherited from the
 *      temp file, and the dev server (a different user) has to read it.
 *   5. `mv -f` — one rename, so a reader never sees a half-written file.
 *   6. Re-read the LIVE file and echo the marker only if every key is there.
 *
 * Chained with `&&` throughout: any failing link stops the chain before the
 * marker, which is precisely how the caller learns the write did not happen.
 * The command's own exit code is deliberately NOT the signal — `makeExec` does
 * not surface it — but stderr IS returned, so a caller logging the output on a
 * missing marker gets the real errno (`mv: ... Permission denied`) for free.
 *
 * MUST be run as ROOT. See this file's header: the workspace user physically
 * cannot rename over a root-owned `.env.local` in a sticky `/app`.
 */
export function buildEnvMergeCommand(spec: EnvMergeSpec): string {
  if (!TAG_RE.test(spec.tempTag)) {
    throw new Error(`buildEnvMergeCommand: unsafe tempTag ${JSON.stringify(spec.tempTag)}`);
  }
  const set = spec.set;
  const preserve = spec.preserve ?? [];
  for (const [key] of [...set, ...preserve]) {
    if (!KEY_RE.test(key)) {
      throw new Error(`buildEnvMergeCommand: unsafe env key ${JSON.stringify(key)}`);
    }
  }
  if (set.length === 0) throw new Error('buildEnvMergeCommand: nothing to set');

  const ownedKeys = set.map(([k]) => k).join('|');
  const setFormat = set.map(([k]) => `${k}=%s\\n`).join('');
  const setValues = set.map(([, v]) => `'${shellSafe(v)}'`).join(' ');
  // Every key the file must carry when this is done — owned and preserved alike.
  const verify = [...set, ...preserve]
    .map(([k]) => `grep -q '^${k}=' .env.local`)
    .join(' && ');

  const preserveSteps = preserve
    .map(
      ([k, v]) =>
        `{ grep -q '^${k}=' "$T" || printf '${k}=%s\\n' '${shellSafe(v)}' >> "$T"; } && `,
    )
    .join('');

  return (
    `cd ${JSON.stringify(spec.workDir)} 2>/dev/null || exit 0; ` +
    `T=".env.local.next.${spec.tempTag}.$$"; ` +
    `trap 'rm -f "$T"' EXIT INT TERM; ` +
    `{ grep -vE '^(${ownedKeys})=' .env.local 2>/dev/null || true; } > "$T" && ` +
    `printf '${setFormat}' ${setValues} >> "$T" && ` +
    preserveSteps +
    `chmod 0644 "$T" && ` +
    `mv -f "$T" .env.local && ` +
    `${verify} && ` +
    `echo ${ENV_WRITE_VERIFIED_MARKER}`
  );
}

/**
 * Did the write actually land?
 *
 * The ONLY honest reading of a `buildEnvMergeCommand` exec, because the exec
 * helper discards exit codes. `false` means the keys are not in the file — treat
 * it as a failure of whatever step asked for the write, never as a warning.
 */
export function envWriteVerified(execOutput: string): boolean {
  return execOutput.includes(ENV_WRITE_VERIFIED_MARKER);
}
