// What the host and the containers were doing while a step was held, and the
// rails that stop the ramp before the laptop does.
//
// THE RAILS ARE CHECKED BEFORE EVERY STEP, NOT AFTER. A step that starts with
// 2.6 GB available and ends with 300 MB has already made the machine unusable by
// the time a post-hoc check notices; the ceiling this test is looking for is the
// last step that was HEALTHY, so the interesting number is always the one from
// before the step that would have broken it.
//
// `docker stats --no-stream` costs about a second per container and is the only
// way to attribute memory to a service rather than to Docker as a whole. The
// workspace containers are reported as a GROUP because there are N of them by
// design and the per-container numbers are near-identical; the group total is
// the number that competes with the platform for the machine's 16 GB.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

const PLATFORM = [
  'vessel-api-1',
  'vessel-hub-1',
  'vessel-auth-1',
  'vessel-edge-1',
  'vessel-postgres-1',
  'vessel-redis-1',
  'vessel-minio-1',
  'vessel-docker-proxy-1',
  'vessel-web-1',
];

async function sh(cmd, args, timeout = 60_000) {
  try {
    const { stdout } = await run(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    return err?.stdout ?? '';
  }
}

function toMiB(s) {
  const m = /^([\d.]+)\s*([KMGT]?i?B)$/i.exec(s.trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  if (unit.startsWith('K')) return n / 1024;
  if (unit.startsWith('M')) return n;
  if (unit.startsWith('G')) return n * 1024;
  if (unit.startsWith('T')) return n * 1024 * 1024;
  return n / (1024 * 1024);
}

/** `free -m`, `uptime`, `df -h /` — the three rails, in one shot. */
export async function host() {
  const free = await sh('free', ['-m']);
  const mem = /Mem:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/.exec(free);
  const swap = /Swap:\s+(\d+)\s+(\d+)\s+(\d+)/.exec(free);
  const up = await sh('uptime', []);
  const load = /load average:\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(up);
  const df = await sh('df', ['-BM', '--output=avail', '/']);
  const availM = /(\d+)M/.exec(df.split('\n').slice(1).join('\n'));
  return {
    memTotalMB: mem ? +mem[1] : null,
    memUsedMB: mem ? +mem[2] : null,
    memFreeMB: mem ? +mem[3] : null,
    memAvailMB: mem ? +mem[6] : null,
    swapUsedMB: swap ? +swap[2] : null,
    load1: load ? +load[1] : null,
    load5: load ? +load[2] : null,
    load15: load ? +load[3] : null,
    diskAvailMB: availM ? +availM[1] : null,
  };
}

/**
 * Per-service CPU% and memory, plus the workspace containers as a group.
 *
 * A workspace container is anything running the sandbox image that is not a
 * compose service — the launcher does not give them a stable name prefix, so the
 * image is the discriminator.
 */
export async function dockerStats() {
  const out = await sh(
    'docker',
    ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}'],
    120_000,
  );
  const services = {};
  const workspaces = [];
  for (const line of out.split('\n')) {
    const [name, cpu, memUsage] = line.split('|');
    if (!name || !cpu) continue;
    const cpuPct = parseFloat(cpu);
    const memMB = toMiB((memUsage ?? '').split('/')[0] ?? '');
    if (PLATFORM.includes(name)) services[name] = { cpuPct, memMB };
    else if (name !== 'vessel-backup-1') workspaces.push({ name, cpuPct, memMB });
  }
  const wsTotal = workspaces.reduce(
    (a, w) => ({ cpuPct: a.cpuPct + (w.cpuPct || 0), memMB: a.memMB + (w.memMB || 0) }),
    { cpuPct: 0, memMB: 0 },
  );
  return { services, workspaces: { count: workspaces.length, ...wsTotal, each: workspaces } };
}

/**
 * Errors, panics, evictions and 429s in the window just held.
 *
 * `--since <seconds>s` rather than a timestamp: the containers and this process
 * do not necessarily agree about the clock, and a relative window cannot skew.
 *
 * The three services log in three formats — pino JSON on the API (`"level":50`),
 * Go slog on the hub (`level=ERROR`), Caddy JSON on the edge — so the patterns
 * are per-container and not one clever regex.
 */
export async function scanLogs(sinceSeconds) {
  const since = `${Math.max(5, Math.round(sinceSeconds))}s`;
  const grab = async (name) => {
    const out = await sh('docker', ['logs', '--since', since, name], 90_000);
    return out;
  };
  const [api, hub, edge] = await Promise.all([grab('vessel-api-1'), grab('vessel-hub-1'), grab('vessel-edge-1')]);
  const count = (text, re) => (text.match(re) ?? []).length;
  return {
    apiErrors: count(api, /"level":(50|60)/g),
    apiFatal: count(api, /"level":60/g),
    api5xx: count(api, /"statusCode":5\d\d/g),
    api429: count(api, /"statusCode":429/g),
    hubErrors: count(hub, /level=ERROR|"level":"ERROR"/g),
    hubEvictions: count(hub, /evicting slow consumer/g),
    hubClose4429: count(hub, /4429/g),
    // T115 put haproxy in front of the Docker socket, and `HUB_FS_READ_SOURCE`
    // defaults to `auto` = EXEC FIRST — so a `file:read` is a `docker exec`
    // through that proxy. These two counters say when the agent path was tried
    // and when it was abandoned, which is the difference between "the workspace
    // is slow" and "the workspace stopped answering".
    hubExecFallback: count(hub, /falling back to docker exec|docker exec unusable/g),
    hubAgentUnreachable: count(hub, /agent pty unreachable|TERMINAL FALLBACK ACTIVE/g),
    edgeErrors: count(edge, /"level":"error"/g),
    edge5xx: count(edge, /"status":5\d\d/g),
    edge429: count(edge, /"status":429/g),
    panics: count(api, /panic:|FATAL|Unhandled/g) + count(hub, /panic:|goroutine \d+ \[running\]/g),
  };
}

/**
 * @param {{memAvailMB:number|null, load1:number|null, diskAvailMB:number|null}} h
 * @returns {string[]} the rails this sample breaks, empty when healthy
 */
export function railBreaches(h, limits) {
  const out = [];
  if (h.memAvailMB !== null && h.memAvailMB < limits.minMemAvailMB) {
    out.push(`memory available ${h.memAvailMB} MB < ${limits.minMemAvailMB} MB`);
  }
  if (h.load1 !== null && h.load1 > limits.maxLoad1) {
    out.push(`load1 ${h.load1} > ${limits.maxLoad1}`);
  }
  if (h.diskAvailMB !== null && h.diskAvailMB < limits.minDiskAvailMB) {
    out.push(`disk available ${Math.round(h.diskAvailMB / 1024)} GB < ${Math.round(limits.minDiskAvailMB / 1024)} GB`);
  }
  return out;
}
