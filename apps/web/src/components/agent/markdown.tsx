/**
 * The small markdown the agent actually writes, rendered as React elements.
 *
 * WHY NOT A LIBRARY. Two reasons, and the second is the one that decided it.
 *
 * The web container runs `next dev` off a mounted `apps/web/src` and installs
 * its node_modules at image build time. A new dependency is therefore not a
 * `pnpm add`, it is an image rebuild — and this repository's build host is
 * shared with other agents' builds. A hundred lines of parser costs nothing and
 * lands the moment it is saved.
 *
 * More importantly: EVERY LIBRARY IN THIS SPACE RENDERS HTML. `react-markdown`
 * with `rehype-raw`, `marked` + `dangerouslySetInnerHTML`, `markdown-it` — the
 * default posture is that the input is trusted, and it is sanitised afterwards
 * by a plugin somebody has to remember to add. The input here is a language
 * model's output, in an IDE, next to the user's source code and their session
 * token. This renderer CANNOT emit HTML: it builds React elements, so a `<img
 * onerror=…>` in a model's answer is text on the screen, by construction rather
 * than by configuration. `dangerouslySetInnerHTML` appears nowhere in it.
 *
 * The grammar is deliberately small — fenced code, headings, lists, block
 * quotes, paragraphs, and inline code/bold/italic/links. Anything it does not
 * know is left as the characters the model wrote, which is the failure mode a
 * reader can recover from.
 */

'use client';

import { Fragment, type ReactNode } from 'react';

import { cn } from '@/lib/utils';

/**
 * `javascript:` and `data:` are the two that matter, and an allowlist is the
 * only form of this check that stays right — `startsWith('javascript:')` is
 * defeated by a tab, a newline or a capital letter, all of which the URL parser
 * in a browser will happily strip.
 */
function safeHref(href: string): string | null {
  const trimmed = href.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('#')) return trimmed;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}

const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(\[[^\]\n]*\]\([^)\s]+\))/g;

/** Inline spans, in one pass. Everything unmatched is text. */
export function inline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  INLINE.lastIndex = 0;

  while ((match = INLINE.exec(text)) !== null) {
    if (match.index > cursor) out.push(text.slice(cursor, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${match.index}`;

    if (token.startsWith('`')) {
      out.push(
        <code
          key={key}
          className="rounded bg-white/[0.07] px-1 py-px font-mono text-[11px] text-vessel-text"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') || token.startsWith('__')) {
      out.push(
        <strong key={key} className="font-semibold text-vessel-text">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith('*')) {
      out.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    } else {
      const split = token.indexOf('](');
      const label = token.slice(1, split);
      const href = safeHref(token.slice(split + 2, -1));
      out.push(
        href ? (
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noreferrer noopener"
            className="text-vessel-accent underline underline-offset-2"
          >
            {label || href}
          </a>
        ) : (
          // A refused scheme is shown as what the model wrote. Silently
          // dropping it would hide the fact that it tried.
          <Fragment key={key}>{token}</Fragment>
        ),
      );
    }
    cursor = match.index + token.length;
  }

  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}

type Block =
  | { kind: 'code'; language: string; lines: string[] }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'para'; lines: string[] };

/** Blocks, in one pass over the lines. */
export function blocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out: Block[] = [];
  let index = 0;

  const last = () => out[out.length - 1];

  while (index < lines.length) {
    const line = lines[index];

    const fence = /^```\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const body: string[] = [];
      index += 1;
      // An unterminated fence runs to the end — which is what a stream that is
      // still arriving looks like, and rendering it as code is right.
      while (index < lines.length && !/^```\s*$/.test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      index += 1;
      out.push({ kind: 'code', language: fence[1] ?? '', lines: body });
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      out.push({ kind: 'heading', level: heading[1].length, text: heading[2] });
      index += 1;
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      const ordered = numbered !== null;
      const item = (bullet ?? numbered)![1];
      const tail = last();
      if (tail?.kind === 'list' && tail.ordered === ordered) tail.items.push(item);
      else out.push({ kind: 'list', ordered, items: [item] });
      index += 1;
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      const tail = last();
      if (tail?.kind === 'quote') tail.lines.push(quote[1]);
      else out.push({ kind: 'quote', lines: [quote[1]] });
      index += 1;
      continue;
    }

    if (line.trim() === '') {
      // A blank line ends whatever was open, which is the only job it has.
      if (last()?.kind === 'para') out.push({ kind: 'para', lines: [] });
      index += 1;
      continue;
    }

    const tail = last();
    if (tail?.kind === 'para') tail.lines.push(line);
    else out.push({ kind: 'para', lines: [line] });
    index += 1;
  }

  return out.filter((block) => block.kind !== 'para' || block.lines.length > 0);
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  if (!text) return null;

  return (
    <div className={cn('space-y-2 text-[12px] leading-relaxed text-vessel-dim', className)}>
      {blocks(text).map((block, index) => {
        const key = `b-${index}`;
        switch (block.kind) {
          case 'code':
            return (
              <pre
                key={key}
                data-testid="md-code"
                data-language={block.language || undefined}
                className="overflow-x-auto rounded-lg border border-white/[0.06] bg-black/30 p-2 font-mono text-[11px] leading-relaxed text-vessel-text"
              >
                <code>{block.lines.join('\n')}</code>
              </pre>
            );
          case 'heading':
            return (
              <p
                key={key}
                className={cn(
                  'font-semibold text-vessel-text',
                  block.level <= 2 ? 'text-[13px]' : 'text-[12px]',
                )}
              >
                {inline(block.text, key)}
              </p>
            );
          case 'list':
            return block.ordered ? (
              <ol key={key} className="list-decimal space-y-1 pl-4">
                {block.items.map((item, i) => (
                  <li key={`${key}-${i}`}>{inline(item, `${key}-${i}`)}</li>
                ))}
              </ol>
            ) : (
              <ul key={key} className="list-disc space-y-1 pl-4">
                {block.items.map((item, i) => (
                  <li key={`${key}-${i}`}>{inline(item, `${key}-${i}`)}</li>
                ))}
              </ul>
            );
          case 'quote':
            return (
              <blockquote
                key={key}
                className="border-l-2 border-vessel-accent/40 pl-2 text-vessel-muted"
              >
                {inline(block.lines.join('\n'), key)}
              </blockquote>
            );
          default:
            return (
              <p key={key} className="whitespace-pre-wrap">
                {inline(block.lines.join('\n'), key)}
              </p>
            );
        }
      })}
    </div>
  );
}
