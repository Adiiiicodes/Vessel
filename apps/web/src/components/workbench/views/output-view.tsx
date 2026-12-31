/**
 * The Output tab: the same stream the terminal renders, shown raw.
 *
 * The terminal interprets what it is given — ANSI colours, a prompt, an exit
 * notice. This shows the FRAMES: sequence number, stream name, bytes. It is
 * where you look when the terminal's output and the hub's disagree, and it is
 * the only place the contract's `seq` is visible, which is the field that makes
 * a dropped chunk detectable at all.
 */

'use client';

import { useEffect, useRef } from 'react';

import { useTerminalStream } from '@/hooks/use-terminal-stream';
import { cn } from '@/lib/utils';
import { useWorkspaceStore } from '@/stores/workspace';

import { DEFAULT_TERMINAL_ID } from '../terminal-panel';

export function OutputView() {
  const activeTerminalId = useWorkspaceStore((s) => s.activeTerminalId);
  const { lines, exitCode } = useTerminalStream(activeTerminalId ?? DEFAULT_TERMINAL_ID);

  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [lines]);

  return (
    <div className="flex h-full flex-col bg-vessel-surface">
      <div
        data-testid="output-view"
        className="flex-1 overflow-y-auto px-3 py-2 font-mono text-xs leading-relaxed"
      >
        {lines.length === 0 ? (
          <p className="font-sans text-[0.8125rem] text-vessel-muted">
            No output yet. Run a command in the terminal and what it prints is listed here,
            frame by frame.
          </p>
        ) : (
          lines.map((line) => (
            <div key={`${line.stream}-${line.seq}`} className="flex gap-x-3">
              <span className="w-10 shrink-0 text-right tabular-nums text-vessel-muted">
                {line.seq}
              </span>
              <span
                className={cn(
                  'w-14 shrink-0',
                  line.stream === 'stderr' ? 'text-vessel-danger' : 'text-vessel-muted',
                )}
              >
                {line.stream}
              </span>
              <span className="min-w-0 whitespace-pre-wrap break-all text-vessel-text">
                {line.data}
              </span>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>
      {exitCode !== null && (
        <footer
          data-testid="output-exit-code"
          className="border-t border-vessel-line px-3 py-1.5 text-[0.6875rem] text-vessel-muted"
        >
          Last exit code: <span className="font-mono text-vessel-text">{exitCode}</span>
        </footer>
      )}
    </div>
  );
}
