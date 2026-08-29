/**
 * AN ASK THE USER CANNOT SEE IS A STALLED TURN.
 *
 * A permission ask parks the tool call until somebody answers it, and the fuse
 * on the other end is ten minutes ending in `termination_reason:
 * 'unanswered_permission'` (§ 6.3). The Agent panel is a side-bar view that is
 * unmounted the moment anyone clicks Explorer — which is most of the time, since
 * the reason to open the explorer is to look at what the agent just wrote. So a
 * card rendered only inside that panel is a card nobody sees, and the turn dies
 * of it.
 *
 * TWO SIGNALS, ONE FOR EACH CASE.
 *
 *   THE ACTIVITY ICON always pulses while an ask is pending, whichever view is
 *   showing. It is the ambient one: it says "the agent is waiting on you"
 *   without taking the screen.
 *
 *   THE TOAST appears ONLY when the panel is hidden, and it carries the three
 *   actions, because a notification that can only say "go and look" is a second
 *   click for information the user already has. It is dismissed the instant the
 *   ask settles — by this tab, by another tab, or by the deadline — and the
 *   instant the panel is opened, because two live copies of the same three
 *   buttons is a way to answer a question twice.
 *
 * WHY IT IS MOUNTED IN THE WORKBENCH AND RENDERS NOTHING. The same three
 * constraints as `<AgentFilePulse/>`, and the first is the load-bearing one: it
 * must outlive the panel. It is a leaf that renders `null`, so subscribing to
 * the agent store here costs one function call rather than a re-render of the
 * shell.
 */

'use client';

import { useEffect, useRef } from 'react';

import { toast } from 'sonner';

import type { PermissionReply } from '@/lib/agent-api';
import { cn } from '@/lib/utils';
import { selectPendingAsk, useAgentStore } from '@/stores/agent';
import { useWorkbenchUi } from '@/stores/workbench-ui';

import { askSubject, usePermissionKeys } from './permission-card';

/**
 * The dot on the Agent icon in the activity bar.
 *
 * Lives here rather than in `activity-bar.tsx` so the shell keeps knowing
 * nothing about the agent: the bar renders `<AgentAskDot/>` inside its own
 * button and this decides whether there is anything to draw.
 */
export function AgentAskDot() {
  const ask = useAgentStore(selectPendingAsk);
  const questions = useAgentStore((s) => {
    const run = s.activeRunId ? s.runs[s.activeRunId] : null;
    return run ? run.questions.some((q) => !q.resolved) : false;
  });
  if (!ask && !questions) return null;

  return (
    <span
      data-testid="agent-ask-dot"
      data-kind={ask ? 'permission' : 'question'}
      aria-hidden="true"
      className={cn(
        'absolute right-2.5 top-2.5 size-2 animate-pulse rounded-full',
        ask ? 'bg-vessel-warn' : 'bg-vessel-accent',
      )}
    />
  );
}

/** The toast body: what is being asked, and the three answers. */
function askToast(
  toastId: string | number,
  runId: string,
  permissionId: string,
  action: string,
  subject: string,
) {
  const answer = (reply: PermissionReply): void => {
    toast.dismiss(toastId);
    void useAgentStore.getState().answerPermission(runId, permissionId, reply);
  };

  return (
    <div
      data-testid="agent-permission-toast"
      data-permission-id={permissionId}
      className="flex w-[320px] max-w-full flex-col gap-1.5 rounded-lg border border-vessel-warn/40 bg-vessel-surface p-3 shadow-lg"
    >
      <p className="text-[12px] font-medium text-vessel-text">
        The agent is waiting: <span className="font-mono">{action}</span>
      </p>
      <p className="truncate font-mono text-[11px] text-vessel-muted" title={subject}>
        {subject}
      </p>
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-testid="agent-permission-toast-once"
          onClick={() => answer('once')}
          className="rounded bg-vessel-accent/20 px-2 py-0.5 text-[11px] font-medium text-vessel-accent hover:bg-vessel-accent/30"
        >
          Once
        </button>
        <button
          type="button"
          data-testid="agent-permission-toast-always"
          onClick={() => answer('always')}
          className="rounded bg-white/[0.06] px-2 py-0.5 text-[11px] text-vessel-text hover:bg-white/[0.1]"
        >
          Always
        </button>
        <button
          type="button"
          data-testid="agent-permission-toast-reject"
          onClick={() => answer('reject')}
          className="rounded bg-vessel-danger/15 px-2 py-0.5 text-[11px] text-vessel-danger hover:bg-vessel-danger/25"
        >
          Reject
        </button>
        <button
          type="button"
          data-testid="agent-permission-toast-open"
          onClick={() => {
            toast.dismiss(toastId);
            useWorkbenchUi.getState().revealView('agent');
          }}
          className="ml-auto text-[10px] text-vessel-muted hover:text-vessel-text"
        >
          Open the panel
        </button>
      </div>
    </div>
  );
}

export function AgentAsks(): null {
  usePermissionKeys();

  const ask = useAgentStore(selectPendingAsk);
  const runId = useAgentStore((s) => s.activeRunId);
  const hidden = useWorkbenchUi((s) => s.activeView !== 'agent' || s.sideBarCollapsed);

  /** The permissionId a toast is currently showing, so it is raised once. */
  const showing = useRef<string | null>(null);

  useEffect(() => {
    const clear = (): void => {
      if (showing.current === null) return;
      toast.dismiss(`agent-ask-${showing.current}`);
      showing.current = null;
    };

    if (!ask || !runId || !hidden) {
      clear();
      return;
    }
    if (showing.current === ask.permissionId) return;
    clear();

    showing.current = ask.permissionId;
    const id = `agent-ask-${ask.permissionId}`;
    toast.custom((toastId) => askToast(toastId, runId, ask.permissionId, ask.action, askSubject(ask)), {
      id,
      // It outlives the default four seconds on purpose: the thing it is about
      // has a ten-minute fuse, and a notice that vanishes before the fuse is a
      // notice that did not happen.
      duration: Infinity,
    });
  }, [ask, runId, hidden]);

  // The last toast goes with the component. Nothing else can dismiss it once
  // this has unmounted, and an orphaned set of live buttons for a turn that is
  // over is worse than no notice at all.
  useEffect(
    () => () => {
      if (showing.current !== null) toast.dismiss(`agent-ask-${showing.current}`);
    },
    [],
  );

  return null;
}
