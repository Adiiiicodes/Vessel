/**
 * "The agent wants to run `rm -rf node_modules`. Once, Always, or no?"
 *
 * INLINE, AT THE POINT IT ARRIVED. Not a modal, and not a tray at the bottom of
 * the panel. An ask is about the tool call directly above it — `permission_asked`
 * carries the `callId` it is blocking — and moving it away from that row means
 * the user has to reconstruct which of eleven `bash` calls is the one being
 * asked about. The timeline already puts events in the order they happened; the
 * card is one of them.
 *
 * THREE ANSWERS, AND THE THIRD IS NOT A CANCEL. `once` unblocks this call.
 * `always` writes a rule into the session that outlives it — § 6.4 is emphatic
 * that this is a choice a machine has no basis for and a user does, and that the
 * frame carries the `always` patterns for exactly that reason: answering
 * "always" to `{patterns:['app/.env.local'], always:['*']}` approves every read
 * for the rest of the session, and nobody can consent to that without being
 * shown it. So the patterns are on the card, beside the button.
 * `reject` refuses the call and the turn CONTINUES — the model is told what was
 * refused and goes on. Stopping the turn is Stop.
 *
 * THE COUNTDOWN IS REAL AND IT IS THE HOST'S. § 6.3: opencode parks an ask on a
 * Deferred with no timeout of its own, so the only deadline that exists is the
 * driver's watchdog — ten minutes for a user ask
 * (`VESSEL_AGENT_USER_PERMISSION_ASK_TIMEOUT_MS`), and when it blows the run ends
 * with `termination_reason: 'unanswered_permission'`. `deadlineAt` is that
 * instant, server-authoritative, and what the clock on this card counts down to
 * is the moment the turn gets reaped. That is worth showing precisely because it
 * is not a UI affordance.
 *
 * THE CARD SETTLES ON `permission_resolved`, NOT ON THE POST. § 6.4: there is no
 * path from an HTTP handler back into a running turn, deliberately — the route
 * replies to the AGENT, opencode publishes `permission.replied`, and the DRIVER
 * writes the frame. So the answer is the same whether it came from this tab,
 * another tab, a TUI, or the host's own responder on a headless run, and this
 * card cannot know which until the stream says. Pressing a button therefore
 * disables the row and waits; it does not draw a decision it has not seen.
 *
 * KEYBOARD: Enter is `once`, Escape is `reject`, on the OLDEST pending ask.
 * Window-level, because the ask arrives while the user is reading rather than
 * tabbing, and there is no element they can be assumed to have focused. It
 * stands down for anything typed into a field — a question card's free-text box
 * is on the same screen — and the composer cannot be competing for Enter,
 * because the composer refuses to send while a run is live and an ask only
 * exists while one is.
 */

'use client';

import { useEffect, useMemo, useState } from 'react';

import { ShieldAlert, ShieldCheck } from 'lucide-react';

import type { PermissionReply } from '@/lib/agent-api';
import { cn } from '@/lib/utils';
import { useAgentStore, type PermissionAsk } from '@/stores/agent';

/** Is the keystroke somebody typing rather than answering? */
export function typingInto(target: EventTarget | null): boolean {
  const node = target as HTMLElement | null;
  if (!node || typeof node.tagName !== 'string') return false;
  const tag = node.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || node.isContentEditable;
}

/** `m:ss` remaining, or null once there is nothing left to count. */
export function countdown(deadlineAt: string | null, now: number): string | null {
  if (!deadlineAt) return null;
  const at = Date.parse(deadlineAt);
  if (!Number.isFinite(at)) return null;
  const left = Math.max(0, Math.round((at - now) / 1000));
  const minutes = Math.floor(left / 60);
  const seconds = left % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** The one line that says what is being asked, from whichever field carries it. */
export function askSubject(ask: PermissionAsk): string {
  return (
    ask.command ??
    ask.path ??
    ask.url ??
    ask.summary ??
    (ask.resources.length ? ask.resources.join(', ') : ask.action)
  );
}

const DECISION_WORD: Record<string, string> = {
  allowed: 'Allowed',
  denied: 'Refused',
  timeout: 'Timed out — nobody answered',
};

export function PermissionCard({ runId, ask }: { runId: string; ask: PermissionAsk }) {
  const answer = useAgentStore((s) => s.answerPermission);
  const [now, setNow] = useState(() => Date.now());

  const pending = ask.decision === null;

  // One interval per PENDING card. A settled one has nothing to count and a
  // timer per finished ask in a long transcript is a timer per finished ask.
  useEffect(() => {
    if (!pending || !ask.deadlineAt) return;
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [pending, ask.deadlineAt]);

  const left = useMemo(() => countdown(ask.deadlineAt, now), [ask.deadlineAt, now]);
  const subject = askSubject(ask);
  const busy = ask.sending !== null;

  const reply = (decision: PermissionReply): void => {
    if (!pending || busy) return;
    void answer(runId, ask.permissionId, decision);
  };

  return (
    <div
      data-testid="agent-permission"
      data-permission-id={ask.permissionId}
      data-state={pending ? (busy ? 'sending' : 'pending') : 'resolved'}
      data-decision={ask.decision ?? ''}
      data-action={ask.action}
      className={cn(
        'rounded-lg border px-2 py-1.5',
        pending
          ? 'border-vessel-warn/40 bg-vessel-warn/[0.08]'
          : 'border-white/[0.06] bg-white/[0.02]',
      )}
    >
      <div className="flex items-center gap-1.5 text-[11px]">
        {pending ? (
          <ShieldAlert className="size-3.5 shrink-0 text-vessel-warn" aria-hidden="true" />
        ) : (
          <ShieldCheck className="size-3.5 shrink-0 text-vessel-muted" aria-hidden="true" />
        )}
        <span className="shrink-0 font-medium text-vessel-text">{ask.action}</span>
        {left !== null && pending && (
          <span
            data-testid="agent-permission-countdown"
            title="When the turn is reaped if nobody answers"
            className="ml-auto shrink-0 tabular-nums text-vessel-warn/80"
          >
            {left}
          </span>
        )}
      </div>

      <p
        data-testid="agent-permission-subject"
        title={subject}
        className="mt-0.5 truncate font-mono text-[10px] text-vessel-muted"
      >
        {subject}
      </p>

      {/* WHAT "ALWAYS" WOULD APPROVE, in the frame's own words. A user cannot
          consent to a session-wide rule they have not been shown. */}
      {pending && ask.always.length > 0 && (
        <p data-testid="agent-permission-always-scope" className="mt-0.5 text-[10px] text-vessel-muted/70">
          Always approves <span className="font-mono">{ask.always.join(' ')}</span> for this session.
        </p>
      )}

      {ask.error && (
        <p data-testid="agent-permission-error" className="mt-0.5 text-[10px] text-vessel-danger">
          {ask.error}
        </p>
      )}

      {pending ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <button
            type="button"
            data-testid="agent-permission-once"
            disabled={busy}
            onClick={() => reply('once')}
            title="Allow this one call (Enter)"
            className="rounded bg-vessel-accent/20 px-2 py-0.5 text-[11px] font-medium text-vessel-accent hover:bg-vessel-accent/30 disabled:opacity-50"
          >
            Once
          </button>
          <button
            type="button"
            data-testid="agent-permission-always"
            disabled={busy}
            onClick={() => reply('always')}
            title="Allow this for the rest of the session"
            className="rounded bg-white/[0.06] px-2 py-0.5 text-[11px] text-vessel-text hover:bg-white/[0.1] disabled:opacity-50"
          >
            Always
          </button>
          <button
            type="button"
            data-testid="agent-permission-reject"
            disabled={busy}
            onClick={() => reply('reject')}
            title="Refuse — the turn carries on without it (Esc)"
            className="rounded bg-vessel-danger/15 px-2 py-0.5 text-[11px] text-vessel-danger hover:bg-vessel-danger/25 disabled:opacity-50"
          >
            Reject
          </button>
          <span className="ml-auto text-[10px] text-vessel-muted/60">
            {busy ? 'sending…' : 'Enter · Esc'}
          </span>
        </div>
      ) : (
        <p data-testid="agent-permission-outcome" className="mt-0.5 text-[10px] text-vessel-muted">
          {DECISION_WORD[ask.decision ?? ''] ?? ask.decision}
          {ask.reply ? ` (${ask.reply})` : ''}
          {ask.decidedBy === 'host' ? ' — answered by the host' : ''}
          {ask.decidedBy === 'user' ? ' — answered by a person' : ''}
        </p>
      )}
    </div>
  );
}

/**
 * Enter / Escape for the oldest pending ask of the active run.
 *
 * A hook rather than a listener inside the card, because two pending asks would
 * otherwise install two listeners and both would answer one keystroke. There is
 * one of these in the tree (`AgentAsks`), it reads the store at keystroke time,
 * and it answers exactly one ask.
 */
export function usePermissionKeys(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (typingInto(event.target)) return;

      const state = useAgentStore.getState();
      const runId = state.activeRunId;
      const run = runId ? state.runs[runId] : null;
      const ask = run?.asks.find((a) => a.decision === null && a.sending === null);
      if (!runId || !ask) return;

      event.preventDefault();
      void state.answerPermission(runId, ask.permissionId, event.key === 'Enter' ? 'once' : 'reject');
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
