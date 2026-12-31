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

import { PillHighlight } from '@/components/ui/pill-tabs';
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
    <div className="flex h-full flex-col overflow-hidden bg-vessel-surface">
      {/* ── Header ──────────────────────────────────────────────────────── */}
      <div className="view-header pr-1.5">
        <span className="flex min-w-0 items-center gap-2 text-vessel-text">
          <BookOpen className="size-3.5 shrink-0 text-vessel-muted" aria-hidden="true" />
          <span className="truncate">AI Explain</span>
        </span>
        {selection && (
          <button
            type="button"
            onClick={onClear}
            className="icon-btn"
            aria-label="Clear explanation"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* ── Empty state ─────────────────────────────────────────────────── */}
      {!selection ? (
        <p className="p-3 text-[0.8125rem] leading-relaxed text-vessel-muted">
          No code is selected. Select some in the editor, right-click it and
          choose &ldquo;Explain Selection (AI)&rdquo;.
        </p>
      ) : (
        <>
          {/* ── Depth tabs ────────────────────────────────────────────────── */}
          <div className="flex shrink-0 gap-0.5 border-b border-vessel-line px-2 py-1.5">
            {(Object.keys(LEVEL_LABELS) as Level[]).map((l) => (
              <button
                key={l}
                type="button"
                onClick={() => {
                  setLevel(l);
                  fetchExplanation(l);
                }}
                className={cn(
                  'relative h-6 rounded-full px-3 text-xs font-medium transition-colors',
                  level === l ? 'text-vessel-text' : 'text-vessel-muted hover:text-vessel-text',
                )}
              >
                {level === l && <PillHighlight group="explain-depth" />}
                <span className="relative z-10">{LEVEL_LABELS[l]}</span>
              </button>
            ))}
          </div>

          {/* ── Selection preview ─────────────────────────────────────────── */}
          <div className="mx-3 mt-3 max-h-20 shrink-0 overflow-auto whitespace-pre-wrap rounded-xl bg-vessel-raised p-3 font-mono text-xs text-vessel-dim">
            {selection.length > 250 ? selection.slice(0, 250) + '…' : selection}
          </div>

          {/* ── Explanation body ──────────────────────────────────────────── */}
          <div className="flex-1 overflow-auto p-3 text-[0.8125rem] leading-relaxed text-vessel-dim">
            {isLoading && (
              <div className="flex items-center gap-2 text-xs text-vessel-muted">
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                <span>Analysing…</span>
              </div>
            )}
            {error && !isLoading && (
              <p className="text-xs text-vessel-danger">{error}</p>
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
