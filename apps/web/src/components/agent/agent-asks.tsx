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
 *   THE ACTIVITY ICON always carries a dot while an ask is pending, whichever
 *   view is showing. It is the ambient one: it says "the agent is waiting on
 *   you" without taking the screen, and it does not move, because nothing in
 *   this interface moves unless somebody has just done something.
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

import { Button } from '@/components/ui/button';
import type { PermissionReply } from '@/lib/agent-api';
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
      // The ring is the activity bar's own colour, so the dot reads as cut out
      // of the icon it sits on. Which kind of ask it is stays in `data-kind`.
      className="absolute right-2.5 top-2.5 size-2 rounded-full bg-vessel-accent ring-2 ring-vessel-bg-deep"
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
      // A floating layer of its own: `toast.custom` gets no surface from the
      // toaster, so this draws the one every other toast has, at their width.
      className="flex w-[356px] max-w-full flex-col gap-2 rounded-xl border border-vessel-line-strong bg-vessel-elevated p-3 shadow-float"
    >
      <p className="text-[0.8125rem] font-semibold text-vessel-text">
        The agent is waiting: <span className="font-mono font-normal">{action}</span>
      </p>
      <p className="truncate font-mono text-xs text-vessel-dim" title={subject}>
        {subject}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          data-testid="agent-permission-toast-once"
          onClick={() => answer('once')}
        >
          Once
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid="agent-permission-toast-always"
          onClick={() => answer('always')}
        >
          Always
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid="agent-permission-toast-reject"
          onClick={() => answer('reject')}
        >
          Reject
        </Button>
        <Button
          type="button"
          variant="link"
          size="sm"
          data-testid="agent-permission-toast-open"
          onClick={() => {
            toast.dismiss(toastId);
            useWorkbenchUi.getState().revealView('agent');
          }}
          className="ml-auto px-1"
        >
          Open the panel
        </Button>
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
