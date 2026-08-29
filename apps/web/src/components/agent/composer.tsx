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

import { Loader2, Send, Square } from 'lucide-react';

import { AgentAttachments } from '@/components/agent/attachments';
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
      className="shrink-0 border-t border-white/[0.06] bg-vessel-surface p-2"
      data-testid="agent-composer"
    >
      {/* The images attached to the message being typed. It reads and writes
          them itself — an upload is bound to the thread server-side and the
          turn route adopts the thread's pending uploads — so nothing about
          sending changes here. */}
      <AgentAttachments />

      <div className="mb-1.5 flex gap-1" role="group" aria-label="Turn intent">
        {TURN_INTENTS.map((value) => (
          <button
            key={value}
            type="button"
            data-testid={`agent-intent-${value}`}
            aria-pressed={intent === value}
            title={INTENT_HINT[value]}
            onClick={() => setIntent(value)}
            className={cn(
              'rounded px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide transition-colors',
              intent === value
                ? 'bg-vessel-accent/20 text-vessel-text'
                : 'text-vessel-muted hover:bg-white/[0.05] hover:text-vessel-text',
            )}
          >
            {value}
          </button>
        ))}
      </div>

      <div className="flex items-end gap-1.5">
        <textarea
          ref={box}
          data-testid="agent-prompt"
          aria-label="Message the agent"
          rows={2}
          value={draft}
          disabled={!threadId}
          placeholder={threadId ? 'Ask the agent to build something…' : 'No thread yet'}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (!running) void send();
            }
          }}
          className={cn(
            `max-h-[180px] min-h-[46px] flex-1 resize-none rounded-lg border border-white/[0.08]
             bg-vessel-bg px-2 py-1.5 text-[12px] leading-relaxed text-vessel-text
             placeholder:text-vessel-muted/60 focus:border-vessel-accent/50 focus:outline-none`,
            !threadId && 'opacity-50',
          )}
        />

        {running ? (
          <button
            type="button"
            data-testid="agent-stop"
            aria-label="Stop the run"
            title="Stop the run"
            disabled={stopping}
            onClick={() => void stop()}
            className={cn(
              `flex size-9 shrink-0 items-center justify-center rounded-lg border
               border-vessel-danger/40 bg-vessel-danger/15 text-vessel-danger
               transition-colors hover:bg-vessel-danger/25`,
              stopping && 'opacity-60',
            )}
          >
            {stopping ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Square className="size-3.5 fill-current" aria-hidden="true" />
            )}
          </button>
        ) : (
          <button
            type="button"
            data-testid="agent-send"
            aria-label="Send"
            title="Send (Enter)"
            disabled={!threadId || sending || !draft.trim()}
            onClick={() => void send()}
            className={`flex size-9 shrink-0 items-center justify-center rounded-lg
                        bg-vessel-accent/20 text-vessel-accent transition-colors
                        hover:bg-vessel-accent/30 disabled:opacity-40`}
          >
            {sending ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="size-4" aria-hidden="true" />
            )}
          </button>
        )}
      </div>
    </div>
  );
}
