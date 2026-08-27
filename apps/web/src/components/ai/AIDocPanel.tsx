/**
 * AIDocPanel — inline AI explanation panel.
 *
 * Renders as a full-height div inside a ResizablePanel (not a floating Sheet).
 * Shows a placeholder when no code is selected, otherwise fetches an explanation
 * from the backend via socket and displays it with depth-level tabs.
 *
 * Triggered by:  right-click → "Explain Selection (AI)"
 * Cleared by:    the × button in the header or opening a new file
 */

'use client';

import { useEffect, useState } from 'react';

import { BookOpen, Loader2, X } from 'lucide-react';
import type { Socket } from '@/lib/socket';

import { explainSelection } from '@/lib/aiClient';
import { cn } from '@/lib/utils';

type Level = 'brief' | 'detailed' | 'withExamples';

const LEVEL_LABELS: Record<Level, string> = {
  brief: 'Brief',
  detailed: 'Detailed',
  withExamples: 'Examples',
};

interface AIDocPanelProps {
  socket: Socket | null;
  /** The currently selected code snippet */
  selection: string;
  /** Filename of the open file (for context) */
  filename: string;
  /** Language of the open file */
  language: string;
  /** Called when the user clears the current explanation */
  onClear: () => void;
}

export function AIDocPanel({
  socket,
  selection,
  filename,
  language,
  onClear,
}: AIDocPanelProps) {
  const [level, setLevel] = useState<Level>('brief');
  const [explanation, setExplanation] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');

  const fetchExplanation = async (lvl: Level) => {
    if (!socket?.connected || !selection.trim()) return;

    setIsLoading(true);
    setError('');
    setExplanation('');

    try {
      const result = await explainSelection(socket, {
        selection,
        language,
        filename,
        level: lvl,
      });
      setExplanation(result);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to get explanation');
    } finally {
      setIsLoading(false);
    }
  };

  // Re-fetch whenever the selection changes
  useEffect(() => {
    if (selection) {
      setLevel('brief');
      setExplanation('');
      setError('');
      fetchExplanation('brief');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[#0d1117]">
      {/* ── Header ──────────────────────────────────────────────────────── */}
      <div className="ide-panel-header flex shrink-0 items-center gap-2 px-3 py-2.5">
        <BookOpen className="size-3.5 shrink-0 text-[#00e5ff]/70" />
        <span className="flex-1 text-[11px] font-semibold uppercase tracking-widest text-[#7d8590]">AI Explain</span>
        {selection && (
          <button
            onClick={onClear}
            className="rounded-md p-1 text-[#7d8590] transition-all hover:bg-white/[0.06] hover:text-[#e6edf3]"
            aria-label="Clear explanation"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>

      {/* ── Empty state ─────────────────────────────────────────────────── */}
      {!selection ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
          <div className="rounded-xl bg-white/[0.03] p-3">
            <BookOpen className="size-6 text-[#7d8590]/30" />
          </div>
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-[#7d8590]/70">No code selected</p>
            <p className="text-[11px] leading-relaxed text-[#7d8590]/40">
              Select code in the editor,<br />
              then right-click →<br />
              <span className="font-medium text-[#00e5ff]/50">
                &ldquo;Explain Selection (AI)&rdquo;
              </span>
            </p>
          </div>
        </div>
      ) : (
        <>
          {/* ── Depth tabs ────────────────────────────────────────────────── */}
          <div className="flex shrink-0 gap-1 border-b border-white/[0.06] p-2">
            {(Object.keys(LEVEL_LABELS) as Level[]).map((l) => (
              <button
                key={l}
                onClick={() => {
                  setLevel(l);
                  fetchExplanation(l);
                }}
                className={cn(
                  'rounded-md px-2.5 py-1 text-[11px] font-medium transition-all',
                  level === l
                    ? 'bg-[#00e5ff]/10 text-[#00e5ff] shadow-[0_0_8px_rgba(0,229,255,0.1)]'
                    : 'text-[#7d8590] hover:bg-white/[0.04] hover:text-[#e6edf3]',
                )}
              >
                {LEVEL_LABELS[l]}
              </button>
            ))}
          </div>

          {/* ── Selection preview ─────────────────────────────────────────── */}
          <div className="mx-3 mt-3 max-h-20 shrink-0 overflow-auto rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 font-mono text-[11px] text-[#7d8590]/70">
            {selection.length > 250 ? selection.slice(0, 250) + '…' : selection}
          </div>

          {/* ── Explanation body ──────────────────────────────────────────── */}
          <div className="flex-1 overflow-auto px-3 py-3 text-xs leading-relaxed text-[#b1bac4]">
            {isLoading && (
              <div className="flex items-center gap-2 text-[#7d8590]">
                <Loader2 className="size-3.5 animate-spin text-[#00e5ff]" />
                <span className="text-[11px]">Analysing…</span>
              </div>
            )}
            {error && !isLoading && (
              <p className="text-xs text-red-400">{error}</p>
            )}
            {explanation && !isLoading && (
              <p className="whitespace-pre-wrap">{explanation}</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
