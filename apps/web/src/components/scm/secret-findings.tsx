/**
 * What a blocked push looks like.
 *
 * BLOCKING, NOT A TOAST. A toast for this would be wrong twice over: it
 * disappears, and there is nothing on it to click. The whole value of a finding
 * is `path:line` — somewhere to go — so every row is a button that opens the
 * file and puts the caret on the line, and the panel keeps the list until the
 * person dismisses it or pushes again.
 *
 * THE PREVIEW IS THE SERVER'S, REDACTED THERE. Nothing here un-redacts anything
 * or asks for more; `preview` arrives with every recognised credential replaced
 * by `[REDACTED]` and is rendered verbatim. The reason to show it at all is that
 * `src/keys.ts:12` plus `const K = [REDACTED]` is enough to recognise the line
 * without opening the file, and a list you have to open five files to understand
 * is a list nobody reads.
 */

'use client';

import { AlertTriangle, ArrowUpRight, X } from 'lucide-react';

import type { ScmFinding } from '@/lib/api-client';
import { cn } from '@/lib/utils';

export interface SecretFindingsProps {
  findings: ScmFinding[];
  /** The server's sentence. It says what happened and that nothing was pushed. */
  message: string;
  onReveal(path: string, line: number): void;
  onDismiss(): void;
}

export function SecretFindings({
  findings,
  message,
  onReveal,
  onDismiss,
}: SecretFindingsProps): React.ReactElement {
  return (
    <section
      data-testid="scm-secret-findings"
      aria-label="Push blocked by the secret scan"
      className="border-y border-vessel-danger/30 bg-vessel-danger/[0.07]"
    >
      <header className="flex items-start gap-x-2 px-3 py-2">
        <AlertTriangle
          className="mt-0.5 size-3.5 shrink-0 text-vessel-danger"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <h3 className="text-[11px] font-semibold uppercase tracking-widest text-vessel-danger">
            Push blocked — {findings.length} possible secret
            {findings.length === 1 ? '' : 's'}
          </h3>
          <p
            data-testid="scm-secret-message"
            className="mt-1 text-[11px] leading-relaxed text-vessel-muted"
          >
            {message}
          </p>
        </div>
        <button
          type="button"
          data-testid="scm-secret-dismiss"
          aria-label="Dismiss"
          onClick={onDismiss}
          className="rounded p-0.5 text-vessel-muted hover:text-vessel-text"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </header>

      <ul className="max-h-56 overflow-y-auto pb-2">
        {findings.map((finding) => (
          <li key={`${finding.path}:${finding.line}:${finding.rule}`}>
            <button
              type="button"
              data-testid={`scm-finding-${finding.path}:${finding.line}`}
              title={`Open ${finding.path} at line ${finding.line}`}
              onClick={() => onReveal(finding.path, finding.line)}
              className={cn(
                'group flex w-full items-baseline gap-x-2 px-3 py-1 text-left',
                'hover:bg-vessel-danger/[0.08]',
              )}
            >
              <span className="min-w-0 shrink-0 font-mono text-[11px] text-vessel-text">
                {finding.path}
                <span className="text-vessel-danger">:{finding.line}</span>
              </span>
              <span className="shrink-0 rounded bg-white/[0.06] px-1.5 text-[10px] text-vessel-muted">
                {finding.rule}
              </span>
              {/*
                `whitespace-pre` and a horizontal clip: the indentation is part
                of recognising the line, and a wrapped one turns a row into four.
              */}
              <span className="min-w-0 flex-1 truncate whitespace-pre font-mono text-[10px] text-vessel-muted/80">
                {finding.preview}
              </span>
              <ArrowUpRight
                className="size-3 shrink-0 text-vessel-muted/0 group-hover:text-vessel-muted"
                aria-hidden="true"
              />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
