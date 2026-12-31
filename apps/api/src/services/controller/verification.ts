// verification.ts — the harness's verify-before-stop gate, as the host sees it.
//
// The gate (packages/astra/src/guard/verify.ts, `guard.verify` in the sealed
// config) runs the workspace's typecheck and build AFTER the model stops, and
// sends it back to fix what failed. It reports each round as one `astra.verify`
// event, and the host-checklist variant as `astra.acceptance`. Until this file
// the driver dropped both, so a turn that gave up on a broken build and a turn
// that passed first time were the same `completed`.

import type { AstraEvent, AstraVerification } from './types.js';

export function emptyVerification(): AstraVerification {
  return {
    verify: { runs: 0, passed: 0, failed: 0, maxRound: 0, giveUps: 0, failedChecks: [], autofixResolved: 0, autofixReverted: 0 },
    acceptance: { runs: 0, passed: 0, failed: 0, maxRound: 0, giveUps: 0, unmet: 0, firsts: [] },
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

/** Is this one of the two round-result events? (Not `.started`/`.heartbeat`/`.finished`.) */
export function isVerificationEvent(ev: AstraEvent): boolean {
  return ev.type === 'astra.verify' || ev.type === 'astra.acceptance';
}

/** Fold one round result into the turn's tally. Any other event is ignored. */
export function foldVerificationEvent(v: AstraVerification, ev: AstraEvent): void {
  if (!isVerificationEvent(ev)) return;
  const p = ev.properties;
  const t = ev.type === 'astra.verify' ? v.verify : v.acceptance;
  t.runs++;
  // `passed` must be literally true: a payload that lost the field is a round
  // we cannot vouch for, and counting it as a pass is the lie this tally exists
  // to stop telling.
  if (p['passed'] === true) t.passed++;
  else t.failed++;
  if (typeof p['round'] === 'number') t.maxRound = Math.max(t.maxRound, p['round']);
  if (p['giveUp'] === true) t.giveUps++;
  if (ev.type === 'astra.verify') {
    const check = str(p['check']);
    if (check && !v.verify.failedChecks.includes(check)) v.verify.failedChecks.push(check);
    const fix = (p['autofix'] ?? {}) as Record<string, unknown>;
    if (typeof fix['resolved'] === 'number') v.verify.autofixResolved += fix['resolved'];
    if (typeof fix['reverted'] === 'number') v.verify.autofixReverted += fix['reverted'];
  } else {
    if (typeof p['unmet'] === 'number') v.acceptance.unmet = p['unmet'];
    const first = str(p['first']);
    if (first && !v.acceptance.firsts.includes(first)) v.acceptance.firsts.push(first);
  }
}

/** The `phase` of the `status` frame a finished round goes out as. */
export const VERIFY_STATUS_PHASE = 'verifying';

/**
 * One finished round, as the contract's `status {phase, text}` payload.
 *
 * The check NAME is the only harness-supplied text that crosses to a client —
 * never the check's output, which is a compiler log that can quote file
 * contents and environment values.
 *
 * "No problems found", not "all checks passed": the gate reports `passed` for a
 * round in which every check was SKIPPED (a workspace with no `typecheck`
 * script), and the event does not say which. The text claims only what it knows.
 */
export function verificationStatus(ev: AstraEvent): { phase: string; text: string } {
  const p = ev.properties;
  const what = str(p['check']) ?? str(p['first']) ?? 'a check';
  const text =
    p['passed'] === true
      ? 'Checked its work — no problems found'
      : p['giveUp'] === true
        ? `Checked its work — ${what} is still failing`
        : `Checking its work — ${what} failed, fixing it`;
  return { phase: VERIFY_STATUS_PHASE, text };
}

/**
 * The gate STARTING, so the panel is not silent for the length of a build.
 * Check names only, as above; anything else on the event stays here.
 */
export function verifyStartedStatus(ev: AstraEvent): { phase: string; text: string } {
  const raw = ev.properties['checks'];
  const names = Array.isArray(raw) ? raw.filter((c): c is string => typeof c === 'string').map((c) => c.slice(0, 60)) : [];
  return { phase: VERIFY_STATUS_PHASE, text: `Checking its work — running ${names.length > 0 ? names.join(', ') : 'its checks'}` };
}
