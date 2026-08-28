/**
 * AISuggestions
 *
 * Renders ghost-text inline completions inside the Monaco editor.
 *
 * Behaviour:
 *  - Fires a completion request 600 ms after the last keystroke
 *  - Shows the first line of the suggestion as ghost text at the cursor
 *  - Tab  → accept (insert full suggestion)
 *  - Esc  → dismiss
 *  - Any  → cancel in-flight request when new keystroke arrives
 *
 * The component renders only a small status badge; the ghost text lives
 * inside Monaco's decoration layer via IEditorDecorationsCollection.
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import type * as monaco from 'monaco-editor';
import type { Socket } from '@/lib/socket';
import { useDebouncedCallback } from 'use-debounce';

import { streamSuggest } from '@/lib/aiClient';

// Inject ghost-text style once
const GHOST_TEXT_STYLE_ID = 'ai-ghost-text-style';
function ensureGhostTextStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(GHOST_TEXT_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = GHOST_TEXT_STYLE_ID;
  style.textContent = `.ai-ghost-text { color: rgba(126,135,145,0.55) !important; font-style: italic; }`;
  document.head.appendChild(style);
}

interface AISuggestionsProps {
  socket: Socket | null;
  editor: monaco.editor.IStandaloneCodeEditor | null;
  currentFile: string | null;
  language: string;
}

export function AISuggestions({ socket, editor, currentFile, language }: AISuggestionsProps) {
  const [suggestion, setSuggestion] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [aiError, setAiError] = useState('');

  const cancelRef = useRef<(() => void) | null>(null);
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const suggestionRef = useRef('');  // keep in sync for key handlers

  // Keep ref and state in sync
  const updateSuggestion = useCallback((value: string) => {
    suggestionRef.current = value;
    setSuggestion(value);
  }, []);

  useEffect(() => { ensureGhostTextStyle(); }, []);

  // ── Trigger completion ──────────────────────────────────────────────────────
  const requestSuggestion = useDebouncedCallback(() => {
    if (!socket?.connected || !editor || !currentFile) return;

    const model = editor.getModel();
    const pos = editor.getPosition();
    if (!model || !pos) return;

    // Cancel previous request
    cancelRef.current?.();
    updateSuggestion('');
    setAiError('');
    setIsLoading(true);

    let accumulated = '';

    cancelRef.current = streamSuggest(
      socket,
      {
        content: model.getValue(),
        cursorLine: pos.lineNumber,
        language,
        filepath: currentFile,
      },
      (chunk) => {
        accumulated += chunk;
        updateSuggestion(accumulated);
      },
      () => setIsLoading(false),
      (err) => { setIsLoading(false); updateSuggestion(''); setAiError(err.slice(0, 50)); },
    );
  }, 600);

  // ── Wire onChange → trigger ─────────────────────────────────────────────────
  useEffect(() => {
    if (!editor) return;
    const disposable = editor.onDidChangeModelContent(() => {
      // Cancel immediately on new keystroke
      cancelRef.current?.();
      updateSuggestion('');
      setAiError('');
      requestSuggestion();
    });
    return () => disposable.dispose();
  }, [editor, requestSuggestion, updateSuggestion]);

  // ── Render ghost-text decoration ────────────────────────────────────────────
  useEffect(() => {
    if (!editor) return;

    decorationsRef.current?.clear();

    if (!suggestion) return;

    const pos = editor.getPosition();
    if (!pos) return;

    // Show only the first line as ghost text (avoids visual overflow)
    const firstLine = suggestion.split('\n')[0];
    if (!firstLine) return;

    // Dynamically import monaco to access Range/KeyCode without a circular dep
    import('monaco-editor').then((monacoModule) => {
      if (!editor || !suggestion) return; // stale check
      decorationsRef.current = editor.createDecorationsCollection([
        {
          range: new monacoModule.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column),
          options: {
            after: {
              content: firstLine,
              inlineClassName: 'ai-ghost-text',
            },
          },
        },
      ]);
    });
  }, [suggestion, editor]);

  // ── Tab → accept ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!editor) return;

    const disposable = editor.onKeyDown((e) => {
      // Tab key code = 2 in monaco
      if (e.keyCode === 2 && suggestionRef.current) {
        e.preventDefault();
        e.stopPropagation();

        const pos = editor.getPosition();
        if (!pos) return;

        import('monaco-editor').then((monacoModule) => {
          editor.executeEdits('ai-suggestion', [
            {
              range: new monacoModule.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column),
              text: suggestionRef.current,
            },
          ]);
        });

        decorationsRef.current?.clear();
        updateSuggestion('');
        cancelRef.current?.();
      }
    });

    return () => disposable.dispose();
  }, [editor, updateSuggestion]);

  // ── Esc → dismiss ───────────────────────────────────────────────────────────
  useEffect(() => {
    if (!editor) return;

    const disposable = editor.onKeyDown((e) => {
      if (e.keyCode === 9 /* Escape */ && suggestionRef.current) {
        cancelRef.current?.();
        decorationsRef.current?.clear();
        updateSuggestion('');
      }
    });

    return () => disposable.dispose();
  }, [editor, updateSuggestion]);

  // ── Cleanup decorations on unmount ──────────────────────────────────────────
  useEffect(() => {
    return () => {
      cancelRef.current?.();
      decorationsRef.current?.clear();
    };
  }, []);

  if (!isLoading && !suggestion && !aiError) return null;

  return (
    <div className="pointer-events-none absolute bottom-8 right-4 flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-vessel-surface/90 px-2.5 py-1.5 text-[11px] text-vessel-muted backdrop-blur-md shadow-[0_0_20px_rgba(0,0,0,0.3)]">
      {isLoading && (
        <span className="size-1.5 animate-pulse rounded-full bg-vessel-accent shadow-[0_0_6px_rgba(0,229,255,0.5)]" />
      )}
      {aiError
        ? <span className="text-red-400">{aiError}</span>
        : suggestion
          ? <span><kbd className="rounded bg-white/[0.08] px-1 py-0.5 font-mono text-[10px] text-vessel-accent/80">Tab</kbd> accept · <kbd className="rounded bg-white/[0.08] px-1 py-0.5 font-mono text-[10px] text-vessel-muted/80">Esc</kbd> dismiss</span>
          : 'AI thinking…'}
    </div>
  );
}
