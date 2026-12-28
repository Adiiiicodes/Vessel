// Has the dev server caught up with what the turn just wrote? (ported from an earlier
// version's preview-settle)
//
// A dev server that answers on its port is not proof it serves the revision a
// turn just wrote: Next recompiles AFTER the file watcher fires, so a check
// taken the moment the turn returns judges the old files — or a half-compiled
// page, which reads as broken and sends a healthy preview up the restart
// ladder. The served HTML carries the compile stamp (chunk hashes, class
// names), so "the same fingerprint for a quiet period, after a minimum wait" is
// the revision-bound signal. Pure; the caller supplies the I/O.
import { createHash } from 'node:crypto';

/**
 * The hash of a served document with its per-request noise removed. Next's dev
 * server stamps every stylesheet/chunk URL with `?v=<Date.now()>` of THAT
 * request (and repeats the URLs inside the RSC payload), and a CSP adds a fresh
 * nonce: a stable page then hashed differently on every fetch and the wait ran
 * its whole ceiling every time (v2 run 17a9e8f5). Real edits still change
 * the markup, class names or chunk file names, which stay in the hash.
 */
export function servedHtmlFingerprint(html: string): string {
  const stable = html.replace(/([?&])v=\d{9,}/g, '$1v=0').replace(/\bnonce="[^"]*"/g, 'nonce=""');
  return createHash('sha1').update(stable).digest('hex');
}

export interface SettleOptions {
  /** A fingerprint of what the preview serves now; null when it does not answer. */
  fingerprint: () => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  aborted?: () => boolean;
  /** Never settle earlier than this: the watcher may not have fired yet when the turn returned. */
  minWaitMs?: number;
  /** The fingerprint must stay unchanged this long. */
  quietMs?: number;
  timeoutMs?: number;
  intervalMs?: number;
}

export async function waitForServedRevision(o: SettleOptions): Promise<'settled' | 'timeout' | 'aborted'> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const minWaitMs = o.minWaitMs ?? 2_000;
  const quietMs = o.quietMs ?? 1_500;
  const timeoutMs = o.timeoutMs ?? 20_000;
  const intervalMs = o.intervalMs ?? 500;
  const start = now();
  let last: string | null = null;
  let since = start;
  for (;;) {
    if (o.aborted?.()) return 'aborted';
    const fp = await o.fingerprint().catch(() => null);
    const t = now();
    if (fp !== last) {
      last = fp;
      since = t;
    }
    if (fp !== null && t - since >= quietMs && t - start >= minWaitMs) return 'settled';
    if (t - start >= timeoutMs) return 'timeout';
    await sleep(intervalMs);
  }
}
