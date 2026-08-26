// Test-only port allocation for the preview-proxy suites.
//
// The previous per-file helper opened a listener on port 0, read the assigned
// port, CLOSED it, and handed the number to the proxy — which then bound it a
// few milliseconds later. That is a time-of-check/time-of-use race: with vitest
// running one worker per core, two workers regularly received the same port and
// the second bind failed with EADDRINUSE. It surfaced as an intermittent,
// unattributable suite failure roughly one run in five.
//
// This allocator gives each worker process a disjoint band derived from its pid,
// remembers what it has already handed out, and probes each candidate before
// returning it. Cross-worker collisions are therefore structurally impossible
// unless two pids land in the same band, and same-worker reuse is impossible.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const BAND_SIZE = 200;
const BAND_START = 20000 + (process.pid % 150) * BAND_SIZE;
const handedOut = new Set<number>();
let cursor = 0;

function isBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/** A port this worker has not used before and that is currently bindable. */
export async function freePort(): Promise<number> {
  for (let i = 0; i < BAND_SIZE; i++) {
    const candidate = BAND_START + ((cursor++) % BAND_SIZE);
    if (handedOut.has(candidate)) continue;
    if (await isBindable(candidate)) {
      handedOut.add(candidate);
      return candidate;
    }
  }
  // Band exhausted (many proxies in one file): fall back to the kernel's choice.
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}
