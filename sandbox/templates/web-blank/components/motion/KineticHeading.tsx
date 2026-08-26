'use client';

import * as React from 'react';
import * as m from 'motion/react-m';
import { cn } from '@/lib/utils';
import { MotionFeatures } from '@/components/motion/MotionProvider';
import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';
import {
  distance,
  getStagger,
  getTransition,
  revealVariants,
  staggerContainerVariants,
  type StaggerName,
  type TransitionName,
} from '@/lib/motion/theme';

/**
 * Element the heading renders as. Defaults to `h2` — pick the tag that is
 * correct for the document outline, not the one that looks biggest.
 *
 * @example
 * <KineticHeading as="h1">Studios that ship</KineticHeading>
 */
export type KineticHeadingTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'p' | 'span' | 'div';

/**
 * How the text is split before it reveals.
 *
 * - `word` the default — reads as confident and stays legible at any length
 * - `char` per-letter, for short display lines only (5 words or fewer)
 * - `line` per `\n`-separated line, for stacked editorial headlines
 *
 * @example
 * <KineticHeading by="char">Kinetic</KineticHeading>
 */
export type KineticSplit = 'char' | 'word' | 'line';

/**
 * Props for {@link KineticHeading}. Everything is optional except the text.
 * Any extra heading attribute (`id`, `style`, `data-*`…) is forwarded.
 */
export interface KineticHeadingProps extends Omit<React.ComponentPropsWithoutRef<'h2'>, 'children'> {
  /** The heading text. Pass a plain string so it can be split safely. */
  children?: React.ReactNode;
  /** Tag to render. Default `h2`. */
  as?: KineticHeadingTag;
  /** Split granularity. Default `word`. */
  by?: KineticSplit;
  /** Motion token for each piece. Default `gentle`. */
  transition?: TransitionName;
  /** Delay between pieces. Default `normal` (auto-tightened for `by="char"`). */
  stagger?: StaggerName;
  /** Seconds to wait before the first piece moves. Default `0`. */
  delay?: number;
  /** Animate only the first time it scrolls into view. Default `true`. */
  once?: boolean;
}

/** Reads a plain string out of `children`, or `null` if it isn't plain text. */
function toPlainText(node: React.ReactNode): string | null {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);

  if (Array.isArray(node)) {
    const parts: string[] = [];
    for (const child of node as readonly React.ReactNode[]) {
      if (typeof child === 'string') {
        parts.push(child);
      } else if (typeof child === 'number') {
        parts.push(String(child));
      } else {
        return null;
      }
    }
    return parts.join('');
  }

  return null;
}

/**
 * Split-text heading: the words (or letters, or lines) rise and fade in one
 * after another as the heading scrolls into view. This is the signature
 * "award-site" type moment — use it once or twice per page, never on body copy.
 *
 * Accessibility is handled for you: the full sentence is on the wrapper as
 * `aria-label` and every generated span is `aria-hidden`, so a screen reader
 * reads "Design that moves" instead of spelling it out letter by letter.
 *
 * Reduced motion renders the plain, fully visible heading with no spans.
 * Non-string children render unanimated rather than crashing.
 *
 * @example
 * // Hero headline, letter by letter
 * <KineticHeading as="h1" by="char" className="text-6xl font-semibold tracking-tight">
 *   Design that moves
 * </KineticHeading>
 *
 * @example
 * // Section heading with the page's art direction applied
 * import { ART_DIRECTIONS } from '@/lib/motion/presets';
 * const spec = ART_DIRECTIONS.editorial;
 * <KineticHeading className={spec.typeScale.h2} transition={spec.motion.defaultTransition}>
 *   Every detail, considered
 * </KineticHeading>
 *
 * @example
 * // Stacked editorial lines
 * <KineticHeading by="line" as="h2" className="text-5xl leading-[1.05]">
 *   {'Build once.\nShip everywhere.'}
 * </KineticHeading>
 */
export function KineticHeading({
  children,
  as = 'h2',
  by = 'word',
  transition = 'gentle',
  stagger = 'normal',
  delay = 0,
  once = true,
  className,
  ...rest
}: KineticHeadingProps) {
  const reduced = usePrefersReducedMotion();
  const Tag: React.ElementType = as;
  const text = toPlainText(children);

  // Not plain text (icons, nested elements) — render it untouched.
  if (text === null) {
    return (
      <Tag className={cn(className)} {...rest}>
        {children}
      </Tag>
    );
  }

  // Reduced motion, or nothing to split: plain, fully visible text.
  if (reduced || text.trim().length === 0) {
    return (
      <Tag className={cn(className)} {...rest}>
        {text}
      </Tag>
    );
  }

  // Letters need a much tighter step than words or a long headline crawls.
  const step = by === 'char' ? getStagger(stagger) * 0.35 : getStagger(stagger);
  const travel = by === 'char' ? distance.sm : by === 'line' ? distance.lg : distance.md;
  const containerVariants = staggerContainerVariants(step, delay);
  const pieceVariants = revealVariants('up', travel, getTransition(transition));

  let pieces: React.ReactNode;

  if (by === 'line') {
    pieces = text.split(/\r?\n/).map((line, index) => (
      <m.span key={`line-${index}`} aria-hidden="true" className="block" variants={pieceVariants}>
        {line.length > 0 ? line : '\u00A0'}
      </m.span>
    ));
  } else {
    const tokens = text.split(/(\s+)/).filter((token) => token.length > 0);

    pieces = tokens.map((token, index) => {
      if (/^\s+$/.test(token)) {
        return <React.Fragment key={`gap-${index}`}> </React.Fragment>;
      }

      if (by === 'word') {
        return (
          <m.span key={`word-${index}`} aria-hidden="true" className="inline-block" variants={pieceVariants}>
            {token}
          </m.span>
        );
      }

      // Keep each word in its own inline-block so letters never wrap mid-word.
      return (
        <span key={`word-${index}`} aria-hidden="true" className="inline-block">
          {Array.from(token).map((char, charIndex) => (
            <m.span
              key={`char-${charIndex}`}
              aria-hidden="true"
              className="inline-block"
              variants={pieceVariants}
            >
              {char}
            </m.span>
          ))}
        </span>
      );
    });
  }

  return (
    <MotionFeatures>
      <Tag aria-label={text} className={cn(className)} {...rest}>
        <m.span
          aria-hidden="true"
          className={by === 'line' ? 'block' : 'inline'}
          variants={containerVariants}
          initial="hidden"
          whileInView="visible"
          viewport={{ once, margin: '-10% 0px' }}
        >
          {pieces}
        </m.span>
      </Tag>
    </MotionFeatures>
  );
}
