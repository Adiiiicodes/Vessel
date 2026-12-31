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

import { AlertTriangle, X } from 'lucide-react';

import type { ScmFinding } from '@/lib/api-client';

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
      className="mx-2 mb-2 rounded-xl bg-vessel-danger/10"
    >
      <header className="flex items-start gap-x-2 py-2 pl-3 pr-1.5">
        <AlertTriangle
          className="mt-0.5 size-3.5 shrink-0 text-vessel-danger"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <h3 className="text-xs font-semibold text-vessel-danger">
            {findings.length} possible secret{findings.length === 1 ? '' : 's'} blocked this push
          </h3>
          <p
            data-testid="scm-secret-message"
            className="mt-1 text-[0.6875rem] leading-relaxed text-vessel-dim"
          >
            {message}
          </p>
        </div>
        <button
          type="button"
          data-testid="scm-secret-dismiss"
          aria-label="Dismiss"
          onClick={onDismiss}
          className="icon-btn size-6"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </header>

      <ul className="max-h-56 overflow-y-auto px-1.5 pb-1.5">
        {findings.map((finding) => (
          <li key={`${finding.path}:${finding.line}:${finding.rule}`}>
            <button
              type="button"
              data-testid={`scm-finding-${finding.path}:${finding.line}`}
              title={`Open ${finding.path} at line ${finding.line}`}
              onClick={() => onReveal(finding.path, finding.line)}
              className="list-row px-1.5"
            >
              <span className="shrink-0 font-mono text-[0.6875rem] text-vessel-text">
                {finding.path}
                <span className="text-vessel-danger">:{finding.line}</span>
              </span>
              <span className="chip shrink-0">{finding.rule}</span>
              {/*
                `whitespace-pre` and a horizontal clip: the indentation is part
                of recognising the line, and a wrapped one turns a row into four.
              */}
              <span className="min-w-0 flex-1 truncate whitespace-pre font-mono text-[0.6875rem] text-vessel-muted">
                {finding.preview}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
