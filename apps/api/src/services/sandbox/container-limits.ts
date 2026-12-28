// Resource limits of a workspace container beyond memory and CPU (audit 2026-12-28, item 5).
//
// Without them a fork bomb in generated code is bounded only by the container's
// memory, one runaway write or a core dump is as large as the disk, and —
// because Docker's default MemorySwap is twice Memory — a container at its
// memory cap pushes the HOST into swap instead of being OOM-killed.
//
// > [!warning] OPEN: a deliberate disk fill is NOT bounded by anything here.
// > `fsize` caps the size of ONE file, not the number of files, and StorageOpt
// > (off by default) covers only the container's writable layer. The workspace
// > volume at /app — where every tenant write goes — has no quota, so
// > `while :; do head -c 4000M /dev/zero > /app/f$i; ...` fills /var/lib/docker
// > and takes down every workspace and whatever shares that disk. There is no
// > in-process fix: it needs a quota-capable volume per workspace (xfs project
// > quota, or a size-limited volume driver) or a host-side watchdog that stops
// > a workspace whose volume passes a cap. The container's log stream, the
// > other host-side write a tenant can drive, is capped by the launcher's
// > LogConfig.
//
// Every knob is a typed config key (config/env/sandbox.ts); 0 switches that one
// limit off:
//   SANDBOX_PIDS_LIMIT      max tasks (threads count). Default 4096 — a Next dev
//                           server, a type-check, esbuild and headless Chromium
//                           together peak well below that.
//   SANDBOX_FSIZE_LIMIT_MB  largest single file a process may write. Default 4096.
//   SANDBOX_NOFILE_LIMIT    open files per process. Default 65536; 0 = the daemon default.
//   SANDBOX_DISK_QUOTA      size of the container's writable layer (`StorageOpt.size`,
//                           e.g. `10G`). Default unset. Opt-in, because Docker REJECTS
//                           container creation when the storage driver cannot enforce
//                           it (it needs overlay2 on xfs with pquota).

export interface ContainerLimits {
  PidsLimit?: number;
  MemorySwap?: number;
  Ulimits: Array<{ Name: string; Soft: number; Hard: number }>;
  StorageOpt?: Record<string, string>;
}

export interface ContainerLimitsConfig {
  memoryLimit?: number;
  pidsLimit?: number;
  fsizeLimitMb?: number;
  nofileLimit?: number;
  diskQuota?: string;
}

export const DEFAULT_PIDS_LIMIT = 4096;
export const DEFAULT_FSIZE_LIMIT_MB = 4096;
export const DEFAULT_NOFILE_LIMIT = 65536;

// A typo'd env value parses to NaN. Falling back to the default keeps the limit
// ON; treating NaN as 0 would silently switch it off.
function intOr(n: number | undefined, fallback: number): number {
  return n !== undefined && Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function resolveContainerLimits(cfg: ContainerLimitsConfig): ContainerLimits {
  const pids = intOr(cfg.pidsLimit, DEFAULT_PIDS_LIMIT);
  const fsizeMb = intOr(cfg.fsizeLimitMb, DEFAULT_FSIZE_LIMIT_MB);
  const nofile = intOr(cfg.nofileLimit, DEFAULT_NOFILE_LIMIT);
  const memory = intOr(cfg.memoryLimit, 0);
  const quota = (cfg.diskQuota ?? '').trim();
  // No core dumps, ever: one is a multi-GiB write of a process's memory, keys included.
  const ulimits: ContainerLimits['Ulimits'] = [{ Name: 'core', Soft: 0, Hard: 0 }];
  if (nofile > 0) ulimits.push({ Name: 'nofile', Soft: nofile, Hard: nofile });
  if (fsizeMb > 0) ulimits.push({ Name: 'fsize', Soft: fsizeMb * 1024 * 1024, Hard: fsizeMb * 1024 * 1024 });
  return {
    ...(pids > 0 ? { PidsLimit: pids } : {}),
    // MemorySwap is memory PLUS swap, so equal to Memory means "no swap at all".
    ...(memory > 0 ? { MemorySwap: memory } : {}),
    Ulimits: ulimits,
    ...(/^\d+[KMGT]?$/i.test(quota) ? { StorageOpt: { size: quota.toUpperCase() } } : {}),
  };
}
