/**
 * The threads of one workspace.
 *
 * A DISCLOSURE, NOT A COLUMN. VS Code's chat puts its history behind a control
 * because the list is the thing you want twice a day and the transcript is the
 * thing you want continuously — and this panel is 260 pixels wide, so a
 * permanent list is a third of the conversation gone. Open it, pick, and it
 * closes itself: choosing a thread is the only reason it was open.
 */

'use client';

import { MessageSquare, Plus } from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  selectActiveThreadId,
  selectThreads,
  useAgentStore,
} from '@/stores/agent';

export function ThreadList({ onPicked }: { onPicked(): void }) {
  const threads = useAgentStore(selectThreads);
  const activeId = useAgentStore(selectActiveThreadId);
  const state = useAgentStore((s) => s.threadsState);
  const selectThread = useAgentStore((s) => s.selectThread);
  const newThread = useAgentStore((s) => s.newThread);

  return (
    <div
      data-testid="agent-thread-list"
      className="max-h-56 shrink-0 overflow-auto border-b border-white/[0.06] bg-vessel-bg-deep/40 p-1"
    >
      <button
        type="button"
        data-testid="agent-new-thread"
        onClick={() => {
          void newThread();
          onPicked();
        }}
        className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-[11px] text-vessel-muted hover:bg-white/[0.05] hover:text-vessel-text"
      >
        <Plus className="size-3" aria-hidden="true" />
        New thread
      </button>

      {state === 'loading' && threads.length === 0 && (
        <p className="px-1.5 py-1 text-[11px] text-vessel-muted/60">Loading threads…</p>
      )}
      {state === 'ready' && threads.length === 0 && (
        <p className="px-1.5 py-1 text-[11px] text-vessel-muted/60">No threads yet.</p>
      )}

      {threads.map((thread) => (
        <button
          key={thread.id}
          type="button"
          data-testid="agent-thread"
          data-thread-id={thread.id}
          aria-current={thread.id === activeId}
          onClick={() => {
            void selectThread(thread.id);
            onPicked();
          }}
          className={cn(
            'flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px]',
            thread.id === activeId
              ? 'bg-vessel-accent/15 text-vessel-text'
              : 'text-vessel-muted hover:bg-white/[0.05] hover:text-vessel-text',
          )}
        >
          <MessageSquare className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate" title={thread.title}>
            {thread.title}
          </span>
        </button>
      ))}
    </div>
  );
}
