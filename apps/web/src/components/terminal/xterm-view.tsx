/**
 * A real terminal emulator, on the workspace pty.
 *
 * WHAT THIS REPLACES. The imported terminal was a list of React elements: every
 * chunk of output became a `<div>` with a timestamp, and a regex
 * (`terminal/utils.ts`'s `sanitizeTerminalOutput`) tried to turn ANSI into
 * something that list could render. It kept SGR colours and it explicitly
 * handled `\r`, `\x1b[K` and `\x1b[G` so npm's spinner would overwrite instead
 * of accumulating — and that is the whole of what it could do. Anything that
 * MOVES THE CURSOR — `\x1b[H`, `\x1b[<n>;<m>H`, scroll regions, the alternate
 * screen — was matched by the "any other CSI" arm and thrown away. `vim`,
 * `htop`, `top`, `less`, a progress bar that redraws a block: all of them
 * arrived as a growing pile of half-drawn frames, because a line list has no
 * cursor to move.
 *
 * xterm.js has a screen. `term.write(bytes)` is the whole integration: the
 * emulator owns the grid, the scrollback, the cursor, the selection, the
 * colours and the alternate screen, and two frames of a `top` redraw overwrite
 * the same rows instead of stacking.
 *
 * IT DOES NOT RE-RENDER PER CHUNK, and that is the second half of the design.
 * The screen is not React's — nothing in this component's output changes when a
 * byte arrives — so subscribing to the output slice with `useTerminalStream`
 * would cost a React render per frame to produce identical JSX. Instead the
 * bytes arrive through `useWorkspaceStore.subscribe`, outside React, and go
 * straight to `term.write`. A `pnpm install` therefore costs this component
 * zero renders; `stores/render-isolation.test.tsx` measures exactly that.
 *
 * THE STORE IS STILL THE BUFFER, and this reads it as a byte stream.
 * `terminals[id].lines` only ever extends its last entry (coalescing) or pushes
 * a new one, so remembering "entry i, byte j" is enough to write exactly the
 * bytes that have not been written yet — and a remount replays the scrollback
 * from the store rather than losing it. The alternative — subscribing this
 * component to the socket directly — would put the only copy of the output
 * inside a DOM node, which is where it was before T083.
 */

'use client';

import { useCallback, useEffect, useRef } from 'react';

import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

import { Bug } from 'lucide-react';

import { toRunError, type ErrorDetectiveRequest } from '@/lib/error-detective';
import { resizeTerminal, sendTerminalInput } from '@/hooks/use-terminal-stream';
import { cn } from '@/lib/utils';
import { useWorkspaceStore, type TerminalLine } from '@/stores/workspace';

import { registerTerminal, screenText, unregisterTerminal } from './registry';

import { BRAND_COLORS } from '@/lib/brand';

/** How long to wait after the last resize before telling the pty. */
const RESIZE_DEBOUNCE_MS = 120;

/** How much of the screen the assistant is shown. A whole install is not a prompt. */
const DIAGNOSE_LINES = 200;

interface XtermViewProps {
  terminalId: string;
  /** False while another terminal tab is in front. A hidden box cannot be fit. */
  active: boolean;
  /** The last command this terminal ran, when the panel knows it. */
  lastCommand?: string | null;
  /** Ask the assistant about a failure. See `lib/error-detective.ts`. */
  onDiagnose?: (request: ErrorDetectiveRequest) => void;
  /** Context the assistant needs about the workspace, not about the terminal. */
  diagnoseContext?: { path: string | null; language: string };
}

export function XtermView({
  terminalId,
  active,
  lastCommand = null,
  onDiagnose,
  diagnoseContext,
}: XtermViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** How far into the store's byte stream this screen has been written. */
  const written = useRef({ entry: 0, chars: 0 });

  // The only three things about this terminal that change what is RENDERED.
  // All of them are rare; none of them is the output.
  const exitCode = useWorkspaceStore((s) => s.terminals[terminalId]?.exitCode ?? null);
  const empty = useWorkspaceStore((s) => (s.terminals[terminalId]?.lines.length ?? 0) === 0);
  const cwd = useWorkspaceStore((s) => s.terminals[terminalId]?.cwd ?? '/workspace');

  /**
   * Write the bytes this screen has not seen yet.
   *
   * Append-only, so this is a slice rather than a diff. The one case that is not
   * an append is `clearTerminal`, which empties the list; the screen is cleared
   * to match rather than left showing bytes the store no longer has.
   */
  const flush = useCallback((lines: readonly TerminalLine[]) => {
    const term = termRef.current;
    if (!term) return;
    const at = written.current;

    if (lines.length < at.entry + 1) {
      term.clear();
      term.reset();
      at.entry = 0;
      at.chars = 0;
    }

    for (let i = at.entry; i < lines.length; i += 1) {
      const data = lines[i].data;
      const from = i === at.entry ? at.chars : 0;
      if (data.length > from) term.write(data.slice(from));
    }

    if (lines.length === 0) {
      at.entry = 0;
      at.chars = 0;
    } else {
      at.entry = lines.length - 1;
      at.chars = lines[lines.length - 1].data.length;
    }
  }, []);

  // ── the emulator, and the stream into it ───────────────────────────────────
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      // 10k lines is roughly a `pnpm install`. The store holds the same bytes,
      // so this only bounds what can be scrolled back to on screen.
      scrollback: 10_000,
      fontFamily: "GeistMono, Consolas, 'Courier New', monospace",
      fontSize: 13,
      lineHeight: 1.2,
      // LITERALS, AND THEY HAVE TO BE. xterm parses this object and paints a
      // canvas with the result; it does not resolve `var(--vessel-surface)`.
      // `lib/brand.ts` is the one module that holds the palette's raw values and
      // says why — everything else in this application uses a token.
      theme: {
        background: BRAND_COLORS.surface,
        foreground: BRAND_COLORS.text,
        cursor: BRAND_COLORS.accent,
        cursorAccent: BRAND_COLORS.surface,
        selectionBackground: 'rgba(0, 229, 255, 0.25)',
      },
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(host);

    termRef.current = term;
    fitRef.current = fit;
    written.current = { entry: 0, chars: 0 };

    // Every keystroke, paste and control sequence the emulator produces goes to
    // the pty's stdin verbatim. There is no line editing here on purpose: the
    // shell in the container owns the line, its history and its completion, and
    // reimplementing any of that in the browser is how the old input box ended
    // up with an arrow-key history the shell knew nothing about.
    const onData = term.onData((data) => sendTerminalInput(terminalId, data));

    // `onResize` fires for a fit AND for a programmatic `resize()`, which is
    // what makes it the right place to tell the pty: one path, whatever moved.
    const onResize = term.onResize(({ cols, rows }) =>
      resizeTerminal(terminalId, cols, rows),
    );

    // Replay whatever the store already holds — a remount (a hot reload, a
    // panel that was unmounted) must not lose the scrollback.
    flush(useWorkspaceStore.getState().terminals[terminalId]?.lines ?? []);

    // THE HOT PATH, and it is outside React. `lines` is replaced by reference
    // on every chunk, so an identity check is the whole subscription: no
    // selector middleware, no re-render, one `write` per frame.
    let previous = useWorkspaceStore.getState().terminals[terminalId]?.lines;
    const unsubscribe = useWorkspaceStore.subscribe((state) => {
      const lines = state.terminals[terminalId]?.lines;
      if (lines === previous) return;
      previous = lines;
      flush(lines ?? []);
    });

    registerTerminal(terminalId, term);

    return () => {
      unsubscribe();
      onData.dispose();
      onResize.dispose();
      unregisterTerminal(terminalId);
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [terminalId, flush]);

  // ── size ───────────────────────────────────────────────────────────────────
  const scheduleFit = useCallback(() => {
    if (resizeTimer.current) clearTimeout(resizeTimer.current);
    resizeTimer.current = setTimeout(() => {
      resizeTimer.current = null;
      const host = hostRef.current;
      // A hidden box measures 0x0 and `fit()` would compute a 1x1 terminal —
      // which the pty would then be told about, and `top` would redraw at 1x1.
      if (!host || host.clientWidth === 0 || host.clientHeight === 0) return;
      fitRef.current?.fit();
    }, RESIZE_DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(host);
    return () => {
      observer.disconnect();
      if (resizeTimer.current) clearTimeout(resizeTimer.current);
    };
  }, [scheduleFit]);

  // Becoming the front tab is a resize: the box had no dimensions while it was
  // hidden, so its cols and rows are whatever they were when it was last seen.
  useEffect(() => {
    if (!active) return;
    scheduleFit();
    const timer = setTimeout(() => {
      // DO NOT STEAL A TEXT FIELD. Becoming the active tab happens on the click
      // that selects it — and the very next thing a user may do is double-click
      // that tab to rename it, which opens an `<input>`. Focusing the emulator
      // unconditionally blurred that input, which committed the rename and
      // closed the editor before a character could be typed. xterm's own input
      // is a <textarea>, so excluding <input> does not stop it re-focusing
      // itself.
      if (document.activeElement instanceof HTMLInputElement) return;
      termRef.current?.focus();
    }, RESIZE_DEBOUNCE_MS + 20);
    return () => clearTimeout(timer);
  }, [active, scheduleFit]);

  // ── the offer ──────────────────────────────────────────────────────────────
  const failed = exitCode !== null && exitCode !== 0;

  const diagnose = useCallback(() => {
    if (exitCode === null || !onDiagnose) return;
    onDiagnose({
      error: toRunError(terminalId, exitCode, lastCommand),
      context: {
        command: lastCommand,
        // The emulator has the rendered screen; the store has the raw bytes.
        // What a model should read is the SCREEN — escape sequences are noise
        // to it — so this is the buffer's text, not the stream's.
        output: screenText(terminalId, DIAGNOSE_LINES),
        cwd,
        path: diagnoseContext?.path ?? null,
        language: diagnoseContext?.language ?? 'plaintext',
      },
    });
  }, [exitCode, onDiagnose, terminalId, lastCommand, cwd, diagnoseContext]);

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-vessel-surface">
      <div
        ref={hostRef}
        data-testid={`xterm-${terminalId}`}
        className="min-h-0 flex-1 overflow-hidden px-2 py-1"
      />

      {empty && (
        <p
          data-testid={`xterm-waiting-${terminalId}`}
          className="pointer-events-none absolute left-3 top-2 font-mono text-[12px] text-vessel-muted/60"
        >
          Waiting for the shell…
        </p>
      )}

      {exitCode !== null && (
        <footer
          data-testid={`terminal-exit-${terminalId}`}
          className={cn(
            'flex shrink-0 items-center gap-x-3 border-t border-white/[0.06] px-3 py-1.5 font-mono text-[11px]',
            failed ? 'text-red-400' : 'text-vessel-muted',
          )}
        >
          <span data-testid={`terminal-exit-code-${terminalId}`}>exit {exitCode}</span>
          {failed && onDiagnose && (
            <button
              type="button"
              data-testid={`terminal-diagnose-${terminalId}`}
              onClick={diagnose}
              className="flex items-center gap-x-1.5 rounded border border-red-400/30 px-2 py-0.5 text-red-300 transition-colors hover:bg-red-400/10"
            >
              <Bug className="size-3" aria-hidden="true" />
              Explain this failure
            </button>
          )}
        </footer>
      )}
    </div>
  );
}
