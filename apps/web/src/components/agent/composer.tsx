/**
 * The composer: a prompt, an intent, and a button that is Send or Stop.
 *
 * ONE BUTTON, TWO JOBS, and that is a decision rather than a saving. A separate
 * always-present Stop is a control that is disabled almost all of the time and
 * live for the fifteen seconds anybody wants it; putting Stop where Send was
 * means the thing under the cursor is the thing that applies. The palette's
 * `agent.stopRun` reaches the same handler for anyone who would rather type it.
 *
 * ENTER SENDS AND SHIFT+ENTER BREAKS THE LINE — the convention of every chat
 * box, and the reason the textarea grows rather than scrolling: a prompt worth
 * sending to a build agent is three lines more often than it is one, and a box
 * that hides its own second line is how half a prompt gets sent.
 */

'use client';

import { useEffect, useRef } from 'react';

import { Send, Square } from 'lucide-react';

import { AgentAttachments } from '@/components/agent/attachments';
import { Button } from '@/components/ui/button';
import { PillHighlight } from '@/components/ui/pill-tabs';
import { TURN_INTENTS, type TurnIntent } from '@/lib/agent-api';
import { cn } from '@/lib/utils';
import {
  selectActiveRun,
  selectDraft,
  selectIntent,
  useAgentStore,
} from '@/stores/agent';

const INTENT_HINT: Record<TurnIntent, string> = {
  build: 'Change the workspace',
  chat: 'Answer without touching the files',
  refine: 'Iterate on the last turn',
};

/** Grow to fit, up to a third of the panel. */
function autoSize(element: HTMLTextAreaElement | null): void {
  if (!element) return;
  element.style.height = 'auto';
  element.style.height = `${Math.min(180, element.scrollHeight)}px`;
}

export function Composer() {
  const draft = useAgentStore(selectDraft);
  const intent = useAgentStore(selectIntent);
  const sending = useAgentStore((s) => s.sending);
  const threadId = useAgentStore((s) => s.activeThreadId);
  const focusToken = useAgentStore((s) => s.focusToken);
  const run = useAgentStore(selectActiveRun);
  // The brief's run takes the workspace when the boot ends; a prompt sent
  // before then would take it first and fail the brief.
  const briefPending = useAgentStore((s) => s.pendingBrief !== null);

  const setDraft = useAgentStore((s) => s.setDraft);
  const setIntent = useAgentStore((s) => s.setIntent);
  const send = useAgentStore((s) => s.send);
  const stop = useAgentStore((s) => s.stop);

  const box = useRef<HTMLTextAreaElement>(null);

  const running = run !== null && !run.terminal && !run.done;
  const stopping = running && run.cancelSentAt !== null;

  // The palette's `agent.focusComposer` bumps a counter rather than reaching
  // for a DOM node: a command registered once at mount cannot hold a ref to an
  // element that has not been created yet, and `document.querySelector` from a
  // command handler is the kind of coupling the registry exists to avoid.
  useEffect(() => {
    if (focusToken > 0) box.current?.focus();
  }, [focusToken]);

  useEffect(() => autoSize(box.current), [draft]);

  return (
    <div
      className="shrink-0 border-t border-vessel-line bg-vessel-surface p-2"
      data-testid="agent-composer"
    >
      <div className="mb-1.5 flex gap-0.5" role="group" aria-label="Turn intent">
        {TURN_INTENTS.map((value) => (
          <button
            key={value}
            type="button"
            data-testid={`agent-intent-${value}`}
            aria-pressed={intent === value}
            title={INTENT_HINT[value]}
            onClick={() => setIntent(value)}
            className={cn(
              'relative h-6 rounded-full px-3 text-xs font-medium capitalize transition-colors',
              intent === value ? 'text-vessel-text' : 'text-vessel-muted hover:text-vessel-text',
            )}
          >
            {intent === value && <PillHighlight group="agent-mode" />}
            <span className="relative z-10">{value}</span>
          </button>
        ))}
      </div>

      {/* ONE BOX. The prompt, what is attached to it and the button that sends
          it are a single field, so the box is what takes the focus border and
          the textarea inside it draws none of its own. */}
      <div className="rounded-2xl border border-vessel-line-strong bg-vessel-bg p-2 transition-colors focus-within:border-vessel-accent">
        <textarea
          ref={box}
          data-testid="agent-prompt"
          aria-label="Message the agent"
          rows={2}
          value={draft}
          disabled={!threadId || briefPending}
          placeholder={
            briefPending
              ? 'The agent is waiting for the workspace to boot'
              : threadId
                ? 'Ask the agent to build something…'
                : 'No thread yet'
          }
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (!running) void send();
            }
          }}
          className={cn(
            `block max-h-[180px] min-h-[46px] w-full resize-none bg-transparent px-1 py-0.5
             text-[0.8125rem] leading-relaxed text-vessel-text outline-none
             placeholder:text-vessel-muted`,
            (!threadId || briefPending) && 'opacity-50',
          )}
        />

        <div className="mt-1 flex items-end gap-2">
          {/* The images attached to the message being typed. It reads and
              writes them itself — an upload is bound to the thread server-side
              and the turn route adopts the thread's pending uploads — so
              nothing about sending changes here. */}
          <AgentAttachments />

          {running ? (
            <Button
              type="button"
              variant="destructive"
              size="icon"
              data-testid="agent-stop"
              aria-label="Stop the run"
              title="Stop the run"
              busy={stopping}
              onClick={() => void stop()}
              className="ml-auto size-8"
            >
              <Square className="size-3.5 fill-current" aria-hidden="true" />
            </Button>
          ) : (
            <Button
              type="button"
              size="icon"
              data-testid="agent-send"
              aria-label="Send"
              title="Send (Enter)"
              busy={sending}
              disabled={!threadId || briefPending || !draft.trim()}
              onClick={() => void send()}
              className="ml-auto size-8 disabled:opacity-40"
            >
              <Send className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
