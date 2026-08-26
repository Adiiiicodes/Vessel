// The CINEMATIC-QUALITY gate ("the doctor") for the web-experience build — the
// sibling of `motion-gates.ts`, run per generation on the same in-memory file
// list, for the failure class that one deliberately says nothing about.
//
// `motion-gates.ts` asks "did the model compose the library, and will this build
// survive having no network?". Both are STRUCTURAL: a violation is broken code.
// This module asks a different question — "does the page read like a film, or
// like a SaaS landing page that happens to have a film behind it?" — and every
// rule here is a TASTE failure that typechecks, builds, renders and ships.
//
// The reference points are measured, not invented. `Testing/scroll-video-3d`'s
// `test-04-mercedes-real` scored 80/100 with a real fal render and still shipped
// 9 sections, 5 opaque `bg-background` vs 1 translucent, ~588 words of body copy
// and a 500vh pinned chapter. Every number below is anchored to that page, to the
// section contract in `web-experience/AGENTS.md`, and to the pacing rules in
// `DRAFTLY-RESEARCH.md` §(b) (150–400vh pins, ≤3 simultaneous motion types,
// never the same title treatment twice in a row).
//
// Everything here is PURE — string/regex/char scanning over an in-memory file
// list. No fs, no network, no clock, no `Math.random`; the caller owns all I/O.
// A false positive costs a wasted repair turn and real money, so every rule is
// deliberately narrow: each one is scoped to the construct it is about, several
// require a cinematic CONTEXT (a full-page film) before they say anything at
// all, and the thresholds sit well past the target so a page that merely misses
// the ideal is never touched — only one that blows through it.
//
// > [!important]
// > This is a FAILURE-MODE checker, not a page formula. The section contract was
// > deliberately rewritten to stop prescribing a running order, and nothing here
// > reintroduces one: there is no "you must have N sections", no required
// > transparent/solid rhythm, no mandated component list. The rules fire only on
// > the two ends of the range — never visible, or never readable.

import { isCuratedLibraryPath } from './motion-gates.js';

/** The six things this gate measures. Stable ids — safe for callers to match on. */
export type CinematicRule =
  | 'copy-too-long'
  | 'film-hidden'
  | 'boxed-hero'
  | 'pacing'
  | 'motion-pileup'
  | 'convergence';

/**
 * `error` — the page is measurably outside the contract and a repair is worth it.
 * `warn` — a craft smell. Costs score, still worth telling the model, but the
 * judgement is softer and the repair advice says so.
 */
export type CinematicSeverity = 'error' | 'warn';

/** A single rule violation, anchored to an exact line of an exact file. */
export interface CinematicGateFinding {
  /** Path exactly as supplied by the caller (never normalised away). */
  file: string;
  /** 1-based line number the violation sits on. */
  line: number;
  rule: CinematicRule;
  /** Trimmed, whitespace-collapsed, length-capped source line (or a measurement). */
  snippet: string;
  severity: CinematicSeverity;
}

/** Per-rule scoring, so the E2E loop can log WHY a page scored what it did. */
export interface CinematicScoreEntry {
  rule: CinematicRule;
  /** Points this rule is worth, straight out of SCORE-V2 section C. */
  weight: number;
  /** Points lost — `weight` when the rule fired at all, else 0. */
  lost: number;
  findings: number;
}

/** Outcome of the gate. `ok === true` means nothing fired. */
export interface CinematicGateResult {
  ok: boolean;
  findings: CinematicGateFinding[];
  summary: string;
  /** 0–100. 100 = clean. See {@link CINEMATIC_RULE_WEIGHTS} for the model. */
  score: number;
  scoreBreakdown: CinematicScoreEntry[];
}

/** One in-memory source file. Structurally identical to `MotionGateSourceFile`. */
export interface CinematicGateSourceFile {
  path: string;
  content: string;
}

// ---------------------------------------------------------------------------
// Scoring model
// ---------------------------------------------------------------------------

/**
 * Weights ARE the rubric. `Testing/scroll-video-3d/SCORE-V2.md` §C "Cinematic
 * page craft" is worth 25 points across six checks; five of them are statically
 * decidable and are reproduced here 1:1 with their published point values:
 *
 * | SCORE-V2 §C check | pts | rule |
 * | --- | --- | --- |
 * | Film is the page substrate, content floats over it | 6 | `film-hidden` |
 * | 3D is full-bleed, not a `rounded-xl border` card | 5 | `boxed-hero` |
 * | Pacing: pins 150–400vh, breathing room between them | 4 | `pacing` |
 * | Copy is captions, not essays | 4 | `copy-too-long` |
 * | Anti-convergence: adjacent chapters don't repeat | 2 | `convergence` + `motion-pileup` |
 *
 * The sixth (`Look/grade applied`, 4 pts) has no static signature at all — see
 * the module docs on {@link checkCinematicQuality} — so it is not in this table
 * and the score does not pretend to measure it. Total = 21, which is the
 * denominator: **score = round(100 × remaining / 21)**.
 *
 * Firing a rule costs its FULL weight, once. A second finding of the same rule
 * costs nothing more — the rule is already failed, and letting count drive the
 * number would make a page with six pacing slips score below a page with no
 * film at all. Transparent beats nuanced here; the findings list carries the
 * detail.
 */
export const CINEMATIC_RULE_WEIGHTS: Readonly<Record<CinematicRule, number>> = {
  'film-hidden': 6,
  'boxed-hero': 5,
  pacing: 4,
  'copy-too-long': 4,
  convergence: 1,
  'motion-pileup': 1,
};

/** Denominator of the score — the measurable slice of SCORE-V2 §C. */
const TOTAL_WEIGHT = Object.values(CINEMATIC_RULE_WEIGHTS).reduce((sum, w) => sum + w, 0);

// ---------------------------------------------------------------------------
// Thresholds — every one of these is a "clear violation" line, not a target
// ---------------------------------------------------------------------------

/**
 * Page-wide body-copy budget before `copy-too-long` fires.
 *
 * CALIBRATED, not guessed. This gate counts EVERY rendered word — headings, nav
 * labels, button text, card titles, pull quotes and the data constants the page
 * maps over — which is a superset of the "body copy" the research measured. On
 * this scale the `test-04` page that the research called 588 words measures
 * **849**, so the two numbers are not interchangeable and the threshold is set
 * against ours.
 *
 * `AGENTS.md` asks for ≤250 words of body copy with a full-page film, which
 * lands around 350–400 on this scale once headings and CTAs are included. 500 is
 * therefore the "blown past it" line: comfortably above a page that hit the
 * target and comfortably below the 849 that prompted the rule. A page at 450
 * words is a bit wordy and must never buy a repair turn for it.
 */
const COPY_PAGE_MAX_WORDS = 500;

/**
 * One section's budget: half the page in a single beat.
 *
 * `test-04`'s two worst sections measure 234 and 206 on this scale, and both are
 * deliberately UNDER this line — the page-level finding already tells the model
 * to cut, and firing three times for one problem just makes the repair prompt
 * longer. This threshold exists for the other shape of the failure: one section
 * that is a wall of text on a page that is otherwise fine.
 */
const COPY_SECTION_MAX_WORDS = 250;

/**
 * A string literal is treated as rendered PROSE only from this many whitespace
 * tokens up. Below it we cannot tell a caption from a Tailwind class list, an
 * icon name or a route, and guessing wrong inflates the copy count toward a
 * false positive. Undercounting is the safe direction and this errs that way.
 */
const MIN_PROSE_WORDS = 8;

/** Share of a string's tokens that must be plain alphabetic words to be prose. */
const MIN_PLAIN_WORD_RATIO = 0.6;

/**
 * `film-hidden` needs a page with real structure before it says anything. Below
 * four sections, "all of them are solid" is not evidence of anything — a
 * two-section page with an opaque hero and an opaque CTA is a legitimate design.
 */
const MIN_SECTIONS_FOR_FILM_RULE = 4;

/**
 * The "nothing is readable" branch additionally needs this much copy on the page.
 *
 * THIS GUARD IS THE WHOLE RULE. A terse page — five transparent `min-h-screen`
 * caption sections over a film — is not a failure, it is the TARGET output, and
 * an unguarded "no section has a background" check would flag the best page the
 * system can produce. Only once there is genuinely something to read does the
 * absence of any reading surface become the documented failure mode. 250 on this
 * scale is roughly the target page in full, so the rule stays silent for
 * everything up to and including an on-budget page.
 */
const READING_SURFACE_MIN_WORDS = 250;

/** Pin lengths outside 150–400vh, from `repo1/taste-guardrails.md` §3.2. */
const PIN_MIN_VH = 150;
const PIN_MAX_VH = 400;

/**
 * The ceiling for a MULTI-CHAPTER pin, which is a different animal.
 *
 * The 400vh maximum is about one pinned stage: past it the visitor scrolls and
 * nothing changes, which is what "frozen tab" means. `<Scene3DStory>` and
 * `<StickyScrollSection>` advance a new chapter every ~100vh, so the band
 * applies per chapter, not to the track — and both components' own JSDoc tells
 * the model to size them `(steps.length + 1) * 100vh`, which is 500vh for the
 * four-step story `test-04` shipped. Flagging that would hand the model a repair
 * instruction that directly contradicts the component it is composing. The step
 * count is not statically knowable, so the rule only fires past 700vh — a
 * six-chapter story, beyond which the length is a problem whatever the reason.
 */
const STEPPED_PIN_MAX_VH = 700;

/**
 * A too-SHORT pin is only flagged in [100, 150)vh. Below 100vh an element is not
 * a scroll track at all — `h-[80vh]` is an ordinary hero and flagging it would be
 * nonsense — so the rule simply has no opinion there.
 */
const PIN_SHORT_FLOOR_VH = 100;

/** Consecutive pinned blocks with no release viewport between them. */
const MAX_CONSECUTIVE_PINS = 3;

/**
 * Distinct DOM-motion families allowed in one section. Four is the flag.
 *
 * The reference rule is "no more than 3 simultaneous motion types in any 50vh
 * window"; a section is coarser than 50vh, so this is already the generous
 * reading. The 3D/film families are deliberately NOT counted — a scene or a film
 * is the SUBSTRATE the section sits on, not a fourth thing competing for the
 * eye, and counting it flagged the single most ordinary composition there is
 * (a `Hero3D` behind a `KineticHeading`, a `Reveal` and a `MagneticButton`).
 */
const MAX_MOTION_FAMILIES = 3;

/** Consecutive sections that must be byte-identical before `convergence` fires. */
const CONVERGENCE_RUN = 3;

/** Hard cap so one pathological file cannot produce a megabyte of findings. */
const MAX_FINDINGS = 30;
/** How many findings `formatCinematicFindings` spells out before summarising. */
const MAX_FORMATTED_FINDINGS = 20;
const MAX_SNIPPET_LENGTH = 160;
/** Lines an opening JSX tag may wrap across before we stop looking for `>`. */
const TAG_LOOKAHEAD_LINES = 14;
/** Lines a module-level data constant may span before we stop tracking it. */
const CONST_LOOKAHEAD_LINES = 400;

// ---------------------------------------------------------------------------
// Scan scope
// ---------------------------------------------------------------------------

/** Only JSX can carry a page's art direction. `.ts` holds no sections. */
const JSX_EXTENSIONS: readonly string[] = ['.tsx', '.jsx'];

/** Never scanned: dependencies and build output are not the model's work. */
const IGNORED_DIRECTORIES: readonly string[] = [
  'node_modules',
  '.next',
  '.next-verify',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.turbo',
  '.vercel',
];

// ---------------------------------------------------------------------------
// The component vocabulary this gate reasons about
// ---------------------------------------------------------------------------

/** Components that paint the WHOLE page. Their presence is what makes the copy and film rules apply. */
const FULL_PAGE_PAINTERS: readonly string[] = ['ScrollVideoBackground', 'Scene3DBackdrop'];

/** The 3D composables — the only tags `boxed-hero` is ever allowed to look at. */
const THREE_COMPOSABLES: readonly string[] = [
  'Hero3D',
  'Scene3DStory',
  'Product3D',
  'Scene3DBackdrop',
];

/**
 * The one composable whose frame IS the design, so card framing on it is not a
 * finding.
 *
 * `Product3D`'s own docs: *"`<Product3D>` inverts that — the object gets the
 * frame, a border and real surroundings"*. It ships `rounded-2xl border
 * border-border/40 bg-background` internally and a page that repeats those
 * classes at the usage site is being redundant, not un-cinematic. Flagging it
 * would emit a repair instruction ("go full-bleed") that contradicts the
 * component the model was told to compose — and the fix advice would then have
 * to talk it back out again.
 */
const FRAMED_BY_DESIGN: readonly string[] = ['Product3D'];

/** Components that own a tall pinned scroll track. */
const PIN_COMPONENTS: readonly string[] = [
  'ScrollVideoSection',
  'StickyScrollSection',
  'Scene3DStory',
];

/** The subset whose track carries several chapters — see {@link STEPPED_PIN_MAX_VH}. */
const STEPPED_PIN_COMPONENTS: readonly string[] = ['StickyScrollSection', 'Scene3DStory'];

/**
 * DOM motion primitives, grouped into FAMILIES. `Reveal` and `RevealGroup` are
 * one idea spelled two ways, so a section using both is doing one thing, not two.
 *
 * Page-level chrome (`ScrollProgress`, `SmoothScroll`, `PageTransition`,
 * `CustomCursor`) is absent on purpose: it is rendered once for the whole
 * document and has nothing to do with how busy any one section is.
 */
const MOTION_FAMILIES: readonly { family: string; tags: readonly string[] }[] = [
  { family: 'reveal', tags: ['Reveal', 'RevealGroup'] },
  { family: 'kinetic-type', tags: ['KineticHeading'] },
  { family: 'marquee', tags: ['Marquee'] },
  { family: 'counter', tags: ['AnimatedCounter'] },
  { family: 'parallax', tags: ['ParallaxLayer'] },
  { family: 'magnetic', tags: ['MagneticButton'] },
  { family: 'pinned-steps', tags: ['StickyScrollSection'] },
];

/** Heading constructs whose treatment `convergence` compares between sections. */
const HEADING_TAGS: readonly string[] = ['KineticHeading', 'h1', 'h2', 'h3'];

/** Reveal constructs whose props `convergence` compares between sections. */
const REVEAL_TAGS: readonly string[] = ['Reveal', 'RevealGroup'];

// ---------------------------------------------------------------------------
// Background classification (the section contract, as a regex)
// ---------------------------------------------------------------------------

/**
 * A SOLID surface: the film is completely hidden behind this section.
 *
 * The negative lookahead is the whole rule — `bg-background/70`,
 * `bg-white/[0.02]` and `bg-black/60` are the TRANSLUCENT half of the contract
 * and reading them as solid would invert the answer on a page that is doing
 * exactly the right thing.
 */
const SOLID_BG_RE =
  /\bbg-(?:background|card|popover|muted|secondary|black|white|(?:neutral|zinc|slate|gray|stone)-\d{2,3})(?![\w./[-])|\bbg-\[#[0-9a-fA-F]{3,8}\](?!\/)/;

/**
 * A partial surface: copy stays legible and the film still shows through. Any
 * `bg-*` with an opacity modifier, a backdrop blur, or a gradient scrim.
 */
const SCRIM_BG_RE = /\bbg-[\w[\]#.-]+\/(?:\d{1,3}|\[[^\]]+\])|\bbackdrop-blur|\bbg-gradient-/;

/** A `rounded-*` corner. Bare `rounded` counts; `rounded-full` on a pill does not concern us here. */
const ROUNDED_RE = /\brounded(?:-(?:sm|md|lg|xl|\dxl|none|full|\[[^\]]*\]))?(?![\w-])/;

/** A visible border. `border-0` is the removal of one, so it is excluded. */
const BORDER_RE = /\bborder(?!-0\b)(?:-(?:[xytrbl]|\d|[a-z]+))?(?![\w-])/;

/** `class`/`className` carrying at least one class token — the "we can see it" probe. */
const HAS_CLASSNAME_RE = /\bclass(?:Name)?\s*=\s*[{'"`]/;

// ---------------------------------------------------------------------------
// Path + line helpers (same shapes as motion-gates, same reasons)
// ---------------------------------------------------------------------------

/** Windows separators out, `./` prefix out, always exactly one leading `/`. */
function normalizePath(filePath: string): string {
  const slashed = filePath.replace(/\\/g, '/').replace(/\/+/g, '/');
  const relative = slashed.replace(/^(?:\.\/)+/, '');
  return relative.startsWith('/') ? relative : `/${relative}`;
}

function isIgnoredPath(normalized: string): boolean {
  return IGNORED_DIRECTORIES.some((directory) => normalized.includes(`/${directory}/`));
}

/**
 * A file this gate is allowed to have an opinion about: the model's own JSX.
 *
 * The curated library is exempt for the same reason `motion-gates` exempts it —
 * `Scene3DStory.tsx` legitimately ships `rounded-xl border border-border/40` and
 * `h-[46vh]`, because it is the thing pages compose, not a page.
 */
function isScannablePageFile(filePath: string): boolean {
  const normalized = normalizePath(filePath).toLowerCase();
  if (isIgnoredPath(normalized)) return false;
  if (isCuratedLibraryPath(filePath)) return false;
  return JSX_EXTENSIONS.some((extension) => normalized.endsWith(extension));
}

function splitLines(content: string): string[] {
  return content.split(/\r?\n/);
}

function at(lines: readonly string[], index: number): string {
  return lines[index] ?? '';
}

/** The code part of a line, with comments removed. Prose in a comment renders nothing. */
function codeOutsideComments(line: string): string {
  const trimmed = line.trimStart();
  if (
    trimmed.startsWith('//') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('{/*') ||
    trimmed.startsWith('<!--')
  ) {
    return '';
  }
  return line.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/, '$1');
}

/**
 * Text of the opening JSX tag that starts at `column` on `index`, up to and
 * including its first `>`. Stopping at `>` is what keeps a parent tag from
 * inheriting its children's classes — otherwise every `<section>` containing a
 * `bg-background` card would read as a solid section.
 */
function openingTagText(lines: readonly string[], index: number, column: number): string {
  let text = at(lines, index).slice(column);
  let close = text.indexOf('>');
  const limit = Math.min(lines.length, index + TAG_LOOKAHEAD_LINES);
  for (let cursor = index + 1; close === -1 && cursor < limit; cursor += 1) {
    text += `\n${at(lines, cursor)}`;
    close = text.indexOf('>');
  }
  return close === -1 ? text : text.slice(0, close + 1);
}

/** `<Tag` with no word/hyphen continuation — `<Hero3DShell` must not match `<Hero3D`. */
function tagOpenRegExp(tag: string): RegExp {
  return new RegExp(`<${tag}(?![\\w-])`);
}

const TAG_RE_CACHE = new Map<string, RegExp>();

function cachedTagRe(tag: string): RegExp {
  const cached = TAG_RE_CACHE.get(tag);
  if (cached) return cached;
  const created = tagOpenRegExp(tag);
  TAG_RE_CACHE.set(tag, created);
  return created;
}

function textUsesTag(text: string, tags: readonly string[]): boolean {
  return tags.some((tag) => cachedTagRe(tag).test(text));
}

/** First 0-based line index whose code opens one of `tags`, or -1. */
function findTagLine(lines: readonly string[], tags: readonly string[]): number {
  for (let index = 0; index < lines.length; index += 1) {
    const code = codeOutsideComments(at(lines, index));
    if (code.trim() !== '' && textUsesTag(code, tags)) return index;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Finding collection
// ---------------------------------------------------------------------------

interface FindingSink {
  findings: CinematicGateFinding[];
  seen: Set<string>;
}

function createSink(): FindingSink {
  return { findings: [], seen: new Set<string>() };
}

function toSnippet(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, ' ');
  return collapsed.length > MAX_SNIPPET_LENGTH
    ? `${collapsed.slice(0, MAX_SNIPPET_LENGTH - 1)}…`
    : collapsed;
}

/** Records one finding, deduped on `file:line:rule` and capped at `MAX_FINDINGS`. */
function record(
  sink: FindingSink,
  file: string,
  line: number,
  rule: CinematicRule,
  severity: CinematicSeverity,
  text: string,
): void {
  if (sink.findings.length >= MAX_FINDINGS) return;
  const key = `${file}:${line}:${rule}`;
  if (sink.seen.has(key)) return;
  sink.seen.add(key);
  sink.findings.push({ file, line, rule, snippet: toSnippet(text), severity });
}

// ---------------------------------------------------------------------------
// Word counting — JSX text nodes
// ---------------------------------------------------------------------------

interface StringScanResult {
  index: number;
  line: number;
}

/**
 * Skip a string literal starting at `start`. Single/double quotes cannot span a
 * newline in JS, so an UNTERMINATED one (an apostrophe in prose that leaked into
 * a code position) stops at the line end instead of eating the rest of the file.
 */
function skipStringLiteral(content: string, start: number, line: number): StringScanResult {
  const quote = content[start];
  let index = start + 1;
  let currentLine = line;
  while (index < content.length) {
    const ch = content[index];
    if (ch === '\\') {
      if (content[index + 1] === '\n') currentLine += 1;
      index += 2;
      continue;
    }
    if (ch === '\n') {
      if (quote !== '`') return { index, line: currentLine };
      currentLine += 1;
      index += 1;
      continue;
    }
    if (ch === quote) return { index: index + 1, line: currentLine };
    index += 1;
  }
  return { index, line: currentLine };
}

function skipBlockComment(content: string, start: number, line: number): StringScanResult {
  let index = start + 2;
  let currentLine = line;
  while (index < content.length) {
    if (content[index] === '\n') currentLine += 1;
    if (content[index] === '*' && content[index + 1] === '/') return { index: index + 2, line: currentLine };
    index += 1;
  }
  return { index, line: currentLine };
}

function skipToLineEnd(content: string, start: number): number {
  const newline = content.indexOf('\n', start);
  return newline === -1 ? content.length : newline;
}

/** A `<` that really opens a JSX tag, rather than a comparison or a type parameter. */
function isTagStart(content: string, index: number, previousCodeChar: string): boolean {
  // `Record<string, X>`, `useRef<HTMLElement>(null)`, `i<len`, `arr[i]<x` — a `<`
  // glued to the right of an identifier is a generic or a comparison, never JSX.
  if (/[A-Za-z0-9_$)\]]/.test(previousCodeChar)) return false;
  const rest = content.slice(index + 1, index + 64);
  return /^(?:\/?[A-Za-z][\w.:-]*(?:[\s/>]|$)|>|\/>)/.test(rest);
}

type JsxScanState = 'code' | 'tag' | 'text';

/**
 * Words of VISIBLE JSX text, per 0-based line.
 *
 * A character scanner rather than a regex, because every cheap approximation
 * gets one of these wrong: a multi-line opening tag (`<Reveal\n as="p"\n>`)
 * leaves `Reveal` looking like prose to a line-wise tag stripper; an attribute
 * value (`ariaLabel="Cinematic close-up of the … dashboard at dusk"` — 19 real
 * words in `test-04`) is not rendered anywhere; and module-level code is not JSX
 * at all.
 *
 * The scanner therefore counts a word only while INSIDE an open element
 * (`tagDepth > 0`) and outside both attribute lists and `{…}` expression
 * containers. Text inside an expression — `{items.map((i) => <p>…</p>)}` — is
 * deliberately NOT counted: the words in real generated pages live in a
 * module-level data constant that {@link collectDataConstants} counts instead,
 * and reaching into expressions would double-count them.
 */
function jsxTextWordsPerLine(content: string): number[] {
  const lineCount = splitLines(content).length;
  const perLine = new Array<number>(lineCount).fill(0);

  let state: JsxScanState = 'code';
  let returnState: JsxScanState = 'code';
  let expressionDepth = 0;
  let tagDepth = 0;
  let closingTag = false;
  let previousCodeChar = '';
  let index = 0;
  let line = 0;
  let word = '';
  let wordLine = 0;

  const flush = (): void => {
    if (word !== '' && /[A-Za-z]/.test(word)) {
      perLine[wordLine] = (perLine[wordLine] ?? 0) + 1;
    }
    word = '';
  };

  while (index < content.length) {
    const ch = content[index] ?? '';

    if (ch === '\n') {
      flush();
      line += 1;
      index += 1;
      continue;
    }

    // Inside `{…}`: skip everything, but honour strings and comments so an
    // apostrophe in a JSX comment cannot open a string that swallows the page.
    if (expressionDepth > 0) {
      if (ch === '/' && content[index + 1] === '/') {
        index = skipToLineEnd(content, index);
        continue;
      }
      if (ch === '/' && content[index + 1] === '*') {
        const skipped = skipBlockComment(content, index, line);
        index = skipped.index;
        line = skipped.line;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        const skipped = skipStringLiteral(content, index, line);
        index = skipped.index;
        line = skipped.line;
        continue;
      }
      if (ch === '{') {
        expressionDepth += 1;
        index += 1;
        continue;
      }
      if (ch === '}') {
        expressionDepth -= 1;
        index += 1;
        if (expressionDepth === 0) state = returnState;
        continue;
      }
      index += 1;
      continue;
    }

    if (state === 'code') {
      if (ch === '/' && content[index + 1] === '/') {
        index = skipToLineEnd(content, index);
        continue;
      }
      if (ch === '/' && content[index + 1] === '*') {
        const skipped = skipBlockComment(content, index, line);
        index = skipped.index;
        line = skipped.line;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        const skipped = skipStringLiteral(content, index, line);
        index = skipped.index;
        line = skipped.line;
        previousCodeChar = 'x'; // a literal behaves like an operand
        continue;
      }
      if (ch === '<' && isTagStart(content, index, previousCodeChar)) {
        closingTag = content[index + 1] === '/';
        state = 'tag';
        index += closingTag ? 2 : 1;
        continue;
      }
      if (!/\s/.test(ch)) previousCodeChar = ch;
      index += 1;
      continue;
    }

    if (state === 'tag') {
      if (ch === '"' || ch === "'" || ch === '`') {
        const skipped = skipStringLiteral(content, index, line);
        index = skipped.index;
        line = skipped.line;
        continue;
      }
      if (ch === '{') {
        expressionDepth = 1;
        returnState = 'tag';
        index += 1;
        continue;
      }
      if (ch === '/' && content[index + 1] === '>') {
        index += 2;
        state = tagDepth > 0 ? 'text' : 'code';
        previousCodeChar = '>';
        continue;
      }
      if (ch === '>') {
        index += 1;
        if (closingTag) tagDepth = Math.max(0, tagDepth - 1);
        else tagDepth += 1;
        state = tagDepth > 0 ? 'text' : 'code';
        previousCodeChar = '>';
        continue;
      }
      index += 1;
      continue;
    }

    // state === 'text'
    if (ch === '<') {
      flush();
      closingTag = content[index + 1] === '/';
      state = 'tag';
      index += closingTag ? 2 : 1;
      continue;
    }
    if (ch === '{') {
      flush();
      expressionDepth = 1;
      returnState = 'text';
      index += 1;
      continue;
    }
    if (ch === '&') {
      const entity = /^&[a-zA-Z#0-9]{1,10};/.exec(content.slice(index, index + 12));
      if (entity) {
        flush();
        index += entity[0].length;
        continue;
      }
    }
    if (/\s/.test(ch)) {
      flush();
      index += 1;
      continue;
    }
    if (word === '') wordLine = line;
    word += ch;
    index += 1;
  }

  flush();
  return perLine;
}

// ---------------------------------------------------------------------------
// Word counting — prose inside string literals
// ---------------------------------------------------------------------------

const STRING_LITERAL_RE = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"|`([^`\\]*(?:\\.[^`\\]*)*)`/g;

/** `foo=` / `foo={` immediately before a literal — a JSX attribute value. */
const ATTRIBUTE_PREFIX_RE = /[A-Za-z_$][\w$-]*\s*=\s*(?:\{\s*)?$/;

/** `from '…'` / `import('…')` / `require('…')` — a module specifier, never copy. */
const MODULE_PREFIX_RE = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*$/;

/**
 * A plain word: letters (plus an apostrophe), optionally wrapped in quotes and
 * followed by sentence punctuation.
 *
 * HYPHENS ARE EXCLUDED ON PURPOSE, and that is what separates prose from a
 * Tailwind class list. `items-center`, `md:grid-cols-3` and `h-[70vh]` are not
 * plain words; `angle.`, `seats,` and `unmistakable` are. Real prose loses a
 * couple of tokens to it (`S-Class`, `hand-stitched`) and still lands far above
 * the ratio, while a class string cannot.
 */
const PLAIN_WORD_RE = /^[“"'([]*[A-Za-z][A-Za-z'’]*[.,;:!?)”"'’\]]*$/;

/**
 * Word count if `value` reads as rendered prose, else 0.
 *
 * Deliberately blind below {@link MIN_PROSE_WORDS} tokens: a six-word caption is
 * indistinguishable from `alt` text or a nav label, and this rule is about
 * essays, so guessing high is the only way to buy a false positive.
 */
function proseWordCount(value: string): number {
  const tokens = value.trim().split(/\s+/).filter((token) => token !== '');
  if (tokens.length < MIN_PROSE_WORDS) return 0;
  const plain = tokens.filter((token) => PLAIN_WORD_RE.test(token)).length;
  return plain / tokens.length >= MIN_PLAIN_WORD_RATIO ? tokens.length : 0;
}

/**
 * Words of prose held in string literals, per 0-based line.
 *
 * `skipLines` masks the module-level data constants, which
 * {@link collectDataConstants} has already counted and attributes to the section
 * that renders them.
 */
function proseStringWordsPerLine(lines: readonly string[], skipLines: ReadonlySet<number>): number[] {
  const perLine = new Array<number>(lines.length).fill(0);
  for (let index = 0; index < lines.length; index += 1) {
    if (skipLines.has(index)) continue;
    const code = codeOutsideComments(at(lines, index));
    if (code.trim() === '') continue;
    for (const match of code.matchAll(STRING_LITERAL_RE)) {
      const literal = match[0];
      const prefix = code.slice(0, match.index ?? 0);
      // An attribute value is configuration, not copy: `className`, `alt`,
      // `href`, and above all `ariaLabel`, which is the longest single string on
      // a cinematic page and appears on screen exactly never.
      if (ATTRIBUTE_PREFIX_RE.test(prefix)) continue;
      if (MODULE_PREFIX_RE.test(prefix)) continue;
      perLine[index] = (perLine[index] ?? 0) + proseWordCount(literal.slice(1, -1));
    }
  }
  return perLine;
}

// ---------------------------------------------------------------------------
// Module-level data constants
// ---------------------------------------------------------------------------

interface DataConstant {
  name: string;
  /** 0-based inclusive line range of the declaration. */
  start: number;
  end: number;
  /** Prose words held inside it. */
  words: number;
}

/**
 * A module-level `const NAME = [` / `const NAME = {` at column 0.
 *
 * Column-anchored so it only ever matches a top-level declaration, and required
 * to open an ARRAY or OBJECT literal, which is what makes it a data table. That
 * second condition is doing real work: it excludes `export const metadata =
 * buildMeta({…})`, whose SEO `description` is prose by every other measure and
 * is not on the page, and `const ART = ART_DIRECTIONS['immersive-dark']`.
 */
const DATA_CONST_RE = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*([[{])/;

/**
 * Next.js metadata exports. Their prose is real prose — `test-04`'s `description`
 * is a clean 17-word sentence — and it appears on the page exactly never; it goes
 * into a `<meta>` tag. Counting it toward the copy budget would charge the model
 * for doing SEO correctly.
 */
const METADATA_DECL_RE =
  /^(?:export\s+)?(?:const|let|async\s+function|function)\s+(?:metadata|viewport|generateMetadata|generateViewport)\b/;

/** 0-based line indices covered by a metadata export. */
function collectMetadataLines(lines: readonly string[]): Set<number> {
  const covered = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = at(lines, index);
    if (!METADATA_DECL_RE.test(line)) continue;
    const open = line.search(/[([{]/);
    const end = open === -1 ? index : findLiteralEndLine(lines, index, open);
    for (let cursor = index; cursor <= end; cursor += 1) covered.add(cursor);
    index = end;
  }
  return covered;
}

/**
 * Where the balanced literal opened at `startLine`/`startColumn` ends.
 * String- and comment-aware, so a bracket inside copy cannot close it early.
 */
function findLiteralEndLine(lines: readonly string[], startLine: number, startColumn: number): number {
  let depth = 0;
  const limit = Math.min(lines.length, startLine + CONST_LOOKAHEAD_LINES);
  for (let index = startLine; index < limit; index += 1) {
    const line = at(lines, index);
    let cursor = index === startLine ? startColumn : 0;
    while (cursor < line.length) {
      const ch = line[cursor];
      if (ch === '/' && line[cursor + 1] === '/') break;
      if (ch === '"' || ch === "'" || ch === '`') {
        const skipped = skipStringLiteral(line, cursor, 0);
        cursor = skipped.index;
        continue;
      }
      if (ch === '[' || ch === '{' || ch === '(') depth += 1;
      if (ch === ']' || ch === '}' || ch === ')') {
        depth -= 1;
        if (depth === 0) return index;
      }
      cursor += 1;
    }
  }
  return Math.min(lines.length - 1, startLine);
}

/**
 * Every module-level data constant, with the prose it holds.
 *
 * This is what makes `copy-too-long` true rather than decorative. In real
 * generated pages the essay does not live in JSX text at all — `test-04` keeps
 * ~330 of its ~590 words in `DESIGN_FEATURES`, `COMFORT_TECH_FEATURES`,
 * `STORY_STEPS` and `QUOTES` and renders them through `{…map(…)}`. Counting only
 * JSX text nodes would score that page as terse.
 */
function collectDataConstants(lines: readonly string[]): DataConstant[] {
  const constants: DataConstant[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = at(lines, index);
    const match = DATA_CONST_RE.exec(line);
    if (!match) continue;
    const name = match[1];
    if (name === undefined) continue;
    const open = line.indexOf(match[2] ?? '[', match[0].length - 1);
    const end = findLiteralEndLine(lines, index, open === -1 ? 0 : open);
    let words = 0;
    for (let cursor = index; cursor <= end; cursor += 1) {
      const code = codeOutsideComments(at(lines, cursor));
      for (const literal of code.matchAll(STRING_LITERAL_RE)) {
        words += proseWordCount(literal[0].slice(1, -1));
      }
    }
    constants.push({ name, start: index, end, words });
    index = end;
  }
  return constants;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

interface SectionRegion {
  /** 0-based line the `<section` opening tag starts on. */
  start: number;
  /** 0-based line holding the matching `</section>`. */
  end: number;
  /** The opening tag, up to and including its first `>`. */
  openTag: string;
}

const SECTION_OPEN_RE = /<section(?![\w-])/g;
const SECTION_CLOSE_RE = /<\/section\s*>/g;

/**
 * Top-level `<section>` regions, in document order.
 *
 * Depth-0 only: a nested `<section>` inside a section is one beat of the page,
 * not two, and treating it as its own chapter would double-count its copy.
 */
function collectSections(lines: readonly string[]): SectionRegion[] {
  const sections: SectionRegion[] = [];
  let depth = 0;
  let openLine = -1;
  let openTag = '';

  for (let index = 0; index < lines.length; index += 1) {
    const code = codeOutsideComments(at(lines, index));
    if (code.trim() === '') continue;

    const events: { column: number; opening: boolean }[] = [];
    for (const match of code.matchAll(SECTION_OPEN_RE)) {
      events.push({ column: match.index ?? 0, opening: true });
    }
    for (const match of code.matchAll(SECTION_CLOSE_RE)) {
      events.push({ column: match.index ?? 0, opening: false });
    }
    events.sort((a, b) => a.column - b.column);

    for (const event of events) {
      if (event.opening) {
        const tag = openingTagText(lines, index, event.column);
        if (/\/>\s*$/.test(tag)) continue; // `<section />` opens nothing
        depth += 1;
        if (depth === 1) {
          openLine = index;
          openTag = tag;
        }
      } else {
        depth = Math.max(0, depth - 1);
        if (depth === 0 && openLine !== -1) {
          sections.push({ start: openLine, end: index, openTag });
          openLine = -1;
        }
      }
    }
  }

  // An unbalanced tail still describes a real section; close it at the last line.
  if (openLine !== -1) sections.push({ start: openLine, end: lines.length - 1, openTag });
  return sections;
}

type SectionSurface = 'solid' | 'scrim' | 'transparent';

function classifySurface(openTag: string): SectionSurface {
  if (SOLID_BG_RE.test(openTag)) return 'solid';
  if (SCRIM_BG_RE.test(openTag)) return 'scrim';
  return 'transparent';
}

/** Code text of a region, comments stripped — what the per-section rules read. */
function regionText(lines: readonly string[], start: number, end: number): string {
  const parts: string[] = [];
  for (let index = start; index <= end && index < lines.length; index += 1) {
    parts.push(codeOutsideComments(at(lines, index)));
  }
  return parts.join('\n');
}

function sumRange(perLine: readonly number[], start: number, end: number): number {
  let total = 0;
  for (let index = start; index <= end && index < perLine.length; index += 1) {
    total += perLine[index] ?? 0;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Per-file analysis
// ---------------------------------------------------------------------------

interface FileAnalysis {
  file: CinematicGateSourceFile;
  lines: string[];
  sections: SectionRegion[];
  constants: DataConstant[];
  jsxWords: number[];
  stringWords: number[];
  /** Whole-file code text, comments stripped. */
  code: string;
  /** Total rendered prose in this file, constants included. */
  totalWords: number;
}

function analyzeFile(file: CinematicGateSourceFile): FileAnalysis {
  const lines = splitLines(file.content);
  const constants = collectDataConstants(lines);
  const skip = collectMetadataLines(lines);
  for (const constant of constants) {
    for (let index = constant.start; index <= constant.end; index += 1) skip.add(index);
  }
  const jsxWords = jsxTextWordsPerLine(file.content);
  const stringWords = proseStringWordsPerLine(lines, skip);
  const code = regionText(lines, 0, lines.length - 1);

  // A constant counts toward the page only if something renders it. Dead data
  // ships no words to the visitor.
  const referenced = constants.filter((constant) => referencesConstant(code, constant, lines));
  const totalWords =
    jsxWords.reduce((sum, n) => sum + n, 0) +
    stringWords.reduce((sum, n) => sum + n, 0) +
    referenced.reduce((sum, constant) => sum + constant.words, 0);

  return { file, lines, sections: collectSections(lines), constants, jsxWords, stringWords, code, totalWords };
}

/** True when `constant` is mentioned anywhere outside its own declaration. */
function referencesConstant(code: string, constant: DataConstant, lines: readonly string[]): boolean {
  const pattern = new RegExp(`\\b${constant.name}\\b`, 'g');
  let hits = 0;
  for (const _match of code.matchAll(pattern)) hits += 1;
  let selfHits = 0;
  for (let index = constant.start; index <= constant.end && index < lines.length; index += 1) {
    for (const _match of at(lines, index).matchAll(new RegExp(`\\b${constant.name}\\b`, 'g'))) selfHits += 1;
  }
  return hits > selfHits;
}

/** Words a section renders: its own JSX text plus every data constant it maps over. */
function sectionWords(analysis: FileAnalysis, section: SectionRegion): number {
  const own =
    sumRange(analysis.jsxWords, section.start, section.end) +
    sumRange(analysis.stringWords, section.start, section.end);
  const text = regionText(analysis.lines, section.start, section.end);
  let fromConstants = 0;
  for (const constant of analysis.constants) {
    if (constant.words === 0) continue;
    if (new RegExp(`\\b${constant.name}\\b`).test(text)) fromConstants += constant.words;
  }
  return own + fromConstants;
}

// ---------------------------------------------------------------------------
// Page sets — a "page" is the painter file plus the sections it imports
// ---------------------------------------------------------------------------

const LOCAL_IMPORT_RE = /(?:\bfrom|\bimport)\s*\(?\s*['"](@\/[^'"]+|\.{1,2}\/[^'"]+)['"]/g;

/**
 * Files that make up one page: the file composing the full-page painter, plus
 * the local `.tsx` modules it imports directly.
 *
 * ONE LEVEL DEEP, deliberately. A model that splits `app/page.tsx` into
 * `components/sections/*.tsx` would otherwise hide every word of copy from the
 * page budget; going transitive buys almost nothing beyond that and starts
 * pulling in `components/ui/*`, whose boilerplate is not the page's copy.
 */
function resolvePageSet(
  painter: FileAnalysis,
  byPath: ReadonlyMap<string, FileAnalysis>,
): FileAnalysis[] {
  const set: FileAnalysis[] = [painter];
  const seen = new Set<string>([normalizePath(painter.file.path)]);
  const directory = normalizePath(painter.file.path).replace(/\/[^/]*$/, '');

  for (const match of painter.code.matchAll(LOCAL_IMPORT_RE)) {
    const specifier = match[1];
    if (specifier === undefined) continue;
    const base = specifier.startsWith('@/')
      ? `/${specifier.slice(2)}`
      : normalizePath(`${directory}/${specifier.replace(/^\.\//, '')}`).replace(
          /\/[^/]+\/\.\.(?=\/)/g,
          '',
        );
    for (const candidate of [`${base}.tsx`, `${base}/index.tsx`, `${base}.jsx`]) {
      const found = byPath.get(candidate);
      if (found && !seen.has(candidate)) {
        seen.add(candidate);
        set.push(found);
      }
    }
  }
  return set;
}

// ---------------------------------------------------------------------------
// Rule — copy-too-long
// ---------------------------------------------------------------------------

/**
 * The page ships an essay where the competitor ships captions.
 *
 * SCOPED TO CINEMATIC PAGES. A page with no full-page film or backdrop is
 * allowed to be as long as it likes — a blog, a docs page, a long-form case
 * study are all legitimate and none of them are what this rule is about. The
 * budget only exists because a film is playing behind the words.
 */
function checkCopyBudget(sink: FindingSink, pageSet: readonly FileAnalysis[], painterLine: number): void {
  const painter = pageSet[0];
  if (!painter) return;

  const pageWords = pageSet.reduce((sum, analysis) => sum + analysis.totalWords, 0);
  if (pageWords > COPY_PAGE_MAX_WORDS) {
    record(
      sink,
      painter.file.path,
      painterLine + 1,
      'copy-too-long',
      'error',
      `page body copy ≈ ${pageWords} words over a full-page film (budget ${COPY_PAGE_MAX_WORDS}, target 250)`,
    );
  }

  for (const analysis of pageSet) {
    for (const section of analysis.sections) {
      const words = sectionWords(analysis, section);
      if (words > COPY_SECTION_MAX_WORDS) {
        record(
          sink,
          analysis.file.path,
          section.start + 1,
          'copy-too-long',
          'error',
          `this section alone carries ≈ ${words} words (budget ${COPY_SECTION_MAX_WORDS}): ${toSnippet(section.openTag)}`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Rule — film-hidden
// ---------------------------------------------------------------------------

/**
 * The two documented failure modes of the section contract, and ONLY those.
 *
 * From `web-experience/AGENTS.md`: *"every section solid hides the film
 * entirely, and no section solid is unreadable by the third paragraph. Anything
 * between those works."* This rule is the machine reading of that sentence — it
 * is not a rhythm requirement, and there is deliberately no check on the RATIO
 * of solid to transparent sections, because the contract explicitly leaves that
 * to the brief.
 */
function checkFilmVisibility(
  sink: FindingSink,
  pageSet: readonly FileAnalysis[],
  painterLine: number,
): void {
  const painter = pageSet[0];
  if (!painter) return;

  const sections = pageSet.flatMap((analysis) =>
    analysis.sections.map((section) => ({ analysis, section })),
  );
  if (sections.length < MIN_SECTIONS_FOR_FILM_RULE) return;

  const surfaces = sections.map(({ section }) => classifySurface(section.openTag));
  const solid = surfaces.filter((surface) => surface === 'solid').length;
  const scrim = surfaces.filter((surface) => surface === 'scrim').length;

  if (solid === sections.length) {
    // The rule reads `<section>` elements, because that is what the section
    // contract is written in and what every generated page observed so far uses.
    // A page that builds a beat out of a full-viewport `<div>` instead would look
    // all-solid to it while the film is plainly visible — so if there is a
    // full-viewport element ANYWHERE outside the solid sections, say nothing.
    // That trades a possible missed finding for never inventing one, which is
    // the right way round when the cost of a false positive is a repair turn.
    if (!hasFullViewportBeatOutsideSections(pageSet)) {
      record(
        sink,
        painter.file.path,
        painterLine + 1,
        'film-hidden',
        'error',
        `all ${sections.length} sections are opaque — the film renders behind the page and is never once visible`,
      );
    }
    return;
  }

  if (solid === 0 && scrim === 0) {
    // Two guards, both load-bearing. A page too terse to need a reading surface
    // is the TARGET, not a failure; and a page whose sections carry no readable
    // className at all is a page we cannot classify, so we say nothing.
    const pageWords = pageSet.reduce((sum, analysis) => sum + analysis.totalWords, 0);
    const visible = sections.filter(({ section }) => HAS_CLASSNAME_RE.test(section.openTag)).length;
    if (pageWords >= READING_SURFACE_MIN_WORDS && visible >= MIN_SECTIONS_FOR_FILM_RULE) {
      record(
        sink,
        painter.file.path,
        painterLine + 1,
        'film-hidden',
        'error',
        `no section gives the copy a surface — ≈ ${pageWords} words sit directly on moving footage across ${sections.length} sections`,
      );
    }
  }
}

/** `min-h-screen` / `h-screen` — a beat sized to fill the viewport. */
const FULL_VIEWPORT_RE = /\b(?:min-h-screen|h-screen)\b/;

/** True when a full-viewport element sits outside every `<section>` we found. */
function hasFullViewportBeatOutsideSections(pageSet: readonly FileAnalysis[]): boolean {
  for (const analysis of pageSet) {
    const covered = new Set<number>();
    for (const section of analysis.sections) {
      for (let index = section.start; index <= section.end; index += 1) covered.add(index);
    }
    for (let index = 0; index < analysis.lines.length; index += 1) {
      if (covered.has(index)) continue;
      const code = codeOutsideComments(at(analysis.lines, index));
      if (code.trim() === '') continue;
      if (FULL_VIEWPORT_RE.test(code) && !SOLID_BG_RE.test(code)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Rule — boxed-hero
// ---------------------------------------------------------------------------

/** `frame="card"` written explicitly on a 3D composable. */
const FRAME_CARD_RE = /\bframe\s*=\s*(?:\{\s*)?['"]card['"]/;

/**
 * A 3D composable still wearing card framing on a page trying to be immersive.
 *
 * NARROWED TO THE COMPOSABLES THEMSELVES. The rule reads the opening tag of
 * `<Hero3D>`, `<Scene3DStory>` and `<Scene3DBackdrop>` and nothing else, so an
 * ordinary `rounded-2xl border` card — a pricing tile, a testimonial, a feature
 * panel, the hundreds of them a marketing page legitimately contains — is
 * invisible to it, and so is `<Product3D>` (see {@link FRAMED_BY_DESIGN}).
 *
 * BOTH `rounded-*` AND `border` are required, because either alone is not the
 * failure: a bordered full-bleed strip and a soft-cornered edge-to-edge canvas
 * both still read as cinema. The pair is what makes it a widget.
 */
function checkBoxedHero(sink: FindingSink, analysis: FileAnalysis): void {
  for (let index = 0; index < analysis.lines.length; index += 1) {
    const code = codeOutsideComments(at(analysis.lines, index));
    if (code.trim() === '') continue;
    for (const tag of THREE_COMPOSABLES) {
      const column = code.search(tagOpenRegExp(tag));
      if (column === -1) continue;
      const openTag = openingTagText(analysis.lines, index, column);
      if (FRAMED_BY_DESIGN.includes(tag)) continue;
      if (ROUNDED_RE.test(openTag) && BORDER_RE.test(openTag)) {
        record(
          sink,
          analysis.file.path,
          index + 1,
          'boxed-hero',
          'error',
          `<${tag}> is framed as a card (rounded + border): ${toSnippet(openTag)}`,
        );
      } else if (FRAME_CARD_RE.test(openTag)) {
        // Only when the model wrote `frame="card"` ON PURPOSE. The prop's default
        // is `'card'` for backwards compatibility, so flagging its ABSENCE would
        // fire on every page ever generated, including the good ones.
        record(
          sink,
          analysis.file.path,
          index + 1,
          'boxed-hero',
          'warn',
          `<${tag} frame="card"> keeps the scene in a box: ${toSnippet(openTag)}`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Rule — pacing
// ---------------------------------------------------------------------------

/** `h-[300vh]` / `min-h-[300vh]` / `max-h-[300vh]`. */
const VH_CLASS_RE = /\b(?:min-|max-)?h-\[(\d+(?:\.\d+)?)vh\]/g;
/** `height="300vh"` / `height={'300vh'}` / `height: '300vh'`. */
const VH_PROP_RE = /\bheight\s*[:=]\s*\{?\s*['"`](\d+(?:\.\d+)?)vh['"`]/g;

interface PinConstruct {
  line: number;
  tag: string;
  openTag: string;
  vh: number | null;
}

/** Every pinned scroll track in the file, with the height it declares (if any). */
function collectPins(analysis: FileAnalysis): PinConstruct[] {
  const pins: PinConstruct[] = [];
  for (let index = 0; index < analysis.lines.length; index += 1) {
    const code = codeOutsideComments(at(analysis.lines, index));
    if (code.trim() === '') continue;
    for (const tag of PIN_COMPONENTS) {
      const column = code.search(tagOpenRegExp(tag));
      if (column === -1) continue;
      const openTag = openingTagText(analysis.lines, index, column);
      const propMatch = new RegExp(VH_PROP_RE.source).exec(openTag);
      const classMatch = new RegExp(VH_CLASS_RE.source).exec(openTag);
      const raw = propMatch?.[1] ?? classMatch?.[1];
      pins.push({ line: index, tag, openTag, vh: raw === undefined ? null : Number(raw) });
    }
  }
  return pins;
}

/**
 * Pin lengths outside the 150–400vh band, and pinned chapters stacked with no
 * release viewport between them.
 *
 * Only clear violations. An ABSENT height is never flagged: every pin component
 * defaults inside the band (`'300vh'`), and `Scene3DStory` derives its own from
 * the step count, which is not statically knowable. A height under 100vh is not
 * flagged either — that is an ordinary section, not a short pin.
 */
function checkPacing(sink: FindingSink, analysis: FileAnalysis): void {
  const pins = collectPins(analysis);

  for (const pin of pins) {
    if (pin.vh === null) continue;
    const stepped = STEPPED_PIN_COMPONENTS.includes(pin.tag);
    const ceiling = stepped ? STEPPED_PIN_MAX_VH : PIN_MAX_VH;
    if (pin.vh > ceiling) {
      record(
        sink,
        analysis.file.path,
        pin.line + 1,
        'pacing',
        'error',
        `<${pin.tag}> pins for ${pin.vh}vh (max ${ceiling}vh — past this it reads as a frozen tab)`,
      );
    } else if (pin.vh >= PIN_SHORT_FLOOR_VH && pin.vh < PIN_MIN_VH) {
      record(
        sink,
        analysis.file.path,
        pin.line + 1,
        'pacing',
        'warn',
        `<${pin.tag}> pins for only ${pin.vh}vh (min ${PIN_MIN_VH}vh — shorter reads as a glitch)`,
      );
    }
  }

  // A tall track written as a class rather than a prop — same failure, and it can
  // sit on any element, so only the unambiguous end of the range is flagged.
  for (let index = 0; index < analysis.lines.length; index += 1) {
    const code = codeOutsideComments(at(analysis.lines, index));
    if (code.trim() === '') continue;
    for (const match of code.matchAll(VH_CLASS_RE)) {
      const vh = Number(match[1] ?? '0');
      if (vh > PIN_MAX_VH) {
        record(
          sink,
          analysis.file.path,
          index + 1,
          'pacing',
          'error',
          `a ${vh}vh scroll track (max ${PIN_MAX_VH}vh): ${toSnippet(at(analysis.lines, index))}`,
        );
      }
    }
  }

  checkStackedPins(sink, analysis, pins);
}

/**
 * Pinned chapters back to back with nothing between them.
 *
 * Requires {@link MAX_CONSECUTIVE_PINS} pinned blocks in a row with ZERO
 * ordinary blocks between them — the reference rule is "never pin more than 3
 * consecutive sections without a release viewport", and three in a row with no
 * release at all is unambiguous. Two adjacent pins are left alone: an 80vh gap
 * is not statically observable, and guessing at it would flag a page whose
 * chapters are separated by padding the gate cannot measure.
 */
function checkStackedPins(sink: FindingSink, analysis: FileAnalysis, pins: readonly PinConstruct[]): void {
  interface Block {
    line: number;
    pinned: boolean;
    label: string;
  }
  const blocks: Block[] = analysis.sections.map((section) => ({
    line: section.start,
    pinned:
      textUsesTag(regionText(analysis.lines, section.start, section.end), PIN_COMPONENTS) ||
      isTallSection(analysis, section),
    label: toSnippet(section.openTag),
  }));

  // Pins rendered without a wrapping <section> are chapters too.
  for (const pin of pins) {
    const inside = analysis.sections.some(
      (section) => pin.line >= section.start && pin.line <= section.end,
    );
    if (!inside) blocks.push({ line: pin.line, pinned: true, label: `<${pin.tag}>` });
  }
  blocks.sort((a, b) => a.line - b.line);

  let run = 0;
  for (const block of blocks) {
    run = block.pinned ? run + 1 : 0;
    if (run === MAX_CONSECUTIVE_PINS) {
      record(
        sink,
        analysis.file.path,
        block.line + 1,
        'pacing',
        'error',
        `${MAX_CONSECUTIVE_PINS} pinned chapters in a row with no free-scroll release between them: ${block.label}`,
      );
    }
  }
}

function isTallSection(analysis: FileAnalysis, section: SectionRegion): boolean {
  const text = regionText(analysis.lines, section.start, section.end);
  for (const match of text.matchAll(VH_CLASS_RE)) {
    if (Number(match[1] ?? '0') >= PIN_MIN_VH) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Rule — motion-pileup
// ---------------------------------------------------------------------------

/**
 * Everything moving at once inside one section.
 *
 * Counts DISTINCT families, so `Reveal` + `RevealGroup` is one, and the 3D/film
 * substrate is not counted at all. In `test-04` the busiest legitimate section
 * (`Reveal` + `KineticHeading` + `RevealGroup` + `AnimatedCounter`) lands on 3
 * and passes — that page's failures are elsewhere, and this threshold is set so
 * it stays that way.
 */
function checkMotionPileup(sink: FindingSink, analysis: FileAnalysis): void {
  for (const section of analysis.sections) {
    const text = regionText(analysis.lines, section.start, section.end);
    const families = MOTION_FAMILIES.filter((entry) => textUsesTag(text, entry.tags)).map(
      (entry) => entry.family,
    );
    if (families.length > MAX_MOTION_FAMILIES) {
      record(
        sink,
        analysis.file.path,
        section.start + 1,
        'motion-pileup',
        'warn',
        `${families.length} motion primitives in one section (${families.join(' + ')}) — max ${MAX_MOTION_FAMILIES}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Rule — convergence
// ---------------------------------------------------------------------------

/**
 * The signature of a section's title + reveal treatment, or `null` when it has
 * neither and there is nothing to compare.
 *
 * Both halves are required and both are compared VERBATIM (whitespace collapsed,
 * className included). Requiring an exact match on both is what keeps this rule
 * from becoming an opinion about how much variety a page should have.
 */
function treatmentSignature(analysis: FileAnalysis, section: SectionRegion): string | null {
  const heading = firstTagText(analysis, section, HEADING_TAGS);
  const reveal = firstTagText(analysis, section, REVEAL_TAGS);
  if (heading === null || reveal === null) return null;
  return `${heading} :: ${reveal}`;
}

function firstTagText(
  analysis: FileAnalysis,
  section: SectionRegion,
  tags: readonly string[],
): string | null {
  for (let index = section.start; index <= section.end && index < analysis.lines.length; index += 1) {
    const code = codeOutsideComments(at(analysis.lines, index));
    if (code.trim() === '') continue;
    for (const tag of tags) {
      const column = code.search(tagOpenRegExp(tag));
      if (column === -1) continue;
      return openingTagText(analysis.lines, index, column).replace(/\s+/g, ' ').trim();
    }
  }
  return null;
}

/**
 * The "generic parallax page" tell: adjacent chapters with an identical heading
 * treatment AND identical reveal props.
 *
 * VERY narrow by construction — {@link CONVERGENCE_RUN} consecutive sections,
 * byte-identical on both signatures. A section with no heading or no reveal
 * breaks the run rather than extending it, so two similar sections separated by
 * a statement beat never add up to a finding, and a repeated card INSIDE one
 * section (a `.map()` over features) is not adjacency at all.
 */
function checkConvergence(sink: FindingSink, analysis: FileAnalysis): void {
  const signatures = analysis.sections.map((section) => treatmentSignature(analysis, section));
  let run = 0;
  for (let index = 0; index < signatures.length; index += 1) {
    const signature = signatures[index];
    const previous = index > 0 ? signatures[index - 1] : null;
    run = signature !== null && signature === previous ? run + 1 : 0;
    if (run === CONVERGENCE_RUN - 1) {
      const section = analysis.sections[index];
      if (section) {
        record(
          sink,
          analysis.file.path,
          section.start + 1,
          'convergence',
          'warn',
          `${CONVERGENCE_RUN} consecutive sections share one heading + reveal treatment: ${toSnippet(section.openTag)}`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Score + summary
// ---------------------------------------------------------------------------

function buildBreakdown(findings: readonly CinematicGateFinding[]): CinematicScoreEntry[] {
  return (Object.keys(CINEMATIC_RULE_WEIGHTS) as CinematicRule[]).map((rule) => {
    const count = findings.filter((finding) => finding.rule === rule).length;
    const weight = CINEMATIC_RULE_WEIGHTS[rule];
    return { rule, weight, lost: count > 0 ? weight : 0, findings: count };
  });
}

function buildSummary(
  findings: readonly CinematicGateFinding[],
  breakdown: readonly CinematicScoreEntry[],
  score: number,
  scanned: number,
): string {
  if (findings.length === 0) {
    return `cinematic-quality: clean — ${scanned} file(s) scanned, 0 violations. score ${score}/100.`;
  }
  const rules = [...new Set(findings.map((finding) => finding.rule))].sort().join(', ');
  const files = new Set(findings.map((finding) => finding.file)).size;
  const capped = findings.length >= MAX_FINDINGS ? ' (capped)' : '';
  const lost = breakdown
    .filter((entry) => entry.lost > 0)
    .map((entry) => `${entry.rule} −${entry.lost}`)
    .join(', ');
  return (
    `cinematic-quality: ${findings.length} violation(s)${capped} in ${files} file(s) of ${scanned} scanned — ${rules}. ` +
    `score ${score}/100 (lost ${lost} of ${TOTAL_WEIGHT} rubric pts).`
  );
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

/**
 * CINEMATIC QUALITY: does this page read like a film, or like a landing page
 * with a film behind it?
 *
 * Six rules, every one deterministic and pure, over the generated app's own JSX
 * (the curated library, `node_modules` and build output are all excluded):
 *
 * - `copy-too-long` — essay-length prose on a page carrying a full-page film:
 *   over {@link COPY_PAGE_MAX_WORDS} words on the page, or
 *   {@link COPY_SECTION_MAX_WORDS} in one section. Counts JSX text nodes plus the
 *   module-level data constants the page maps over, which is where real
 *   generated pages actually keep their copy.
 * - `film-hidden` — the two documented failure modes of the section contract:
 *   EVERY section opaque (the film is never seen), or NO section offering any
 *   reading surface while the page carries real copy.
 * - `boxed-hero` — a 3D composable framed as a card (`rounded-*` + `border`, or
 *   an explicit `frame="card"`) when the competitor is always full-bleed.
 * - `pacing` — pins outside 150–400vh, or three pinned chapters in a row with no
 *   free-scroll release between them.
 * - `motion-pileup` — more than {@link MAX_MOTION_FAMILIES} distinct DOM motion
 *   primitives inside one section.
 * - `convergence` — three consecutive sections with an identical heading and
 *   reveal treatment.
 *
 * **What this gate CANNOT see**, and must not be read as approving: the look and
 * grade of the render (tone mapping, depth of field, vignette — the strongest
 * cinematic cue there is, and invisible in source because it lives in scene
 * internals and GL params); whether the film's camera move suits the subject;
 * whether the frames are sharp; whether the section list actually follows the
 * user's brief; and every judgement in SCORE-V2 §A and §B. Those stay human.
 *
 * @example
 * const gate = checkCinematicQuality(files);
 * logger.info({ score: gate.score }, gate.summary);
 * if (!gate.ok) repairPrompt += formatCinematicFindings(gate);
 */
export function checkCinematicQuality(files: CinematicGateSourceFile[]): CinematicGateResult {
  const sink = createSink();
  const analyses: FileAnalysis[] = [];
  const byPath = new Map<string, FileAnalysis>();

  for (const file of files) {
    if (!isScannablePageFile(file.path)) continue;
    const analysis = analyzeFile(file);
    analyses.push(analysis);
    byPath.set(normalizePath(file.path), analysis);
  }

  // Per-file rules: these need no cinematic context — a boxed scene, a 500vh pin
  // and a section where everything moves are craft failures on any motion build.
  for (const analysis of analyses) {
    checkBoxedHero(sink, analysis);
    checkPacing(sink, analysis);
    checkMotionPileup(sink, analysis);
    checkConvergence(sink, analysis);
  }

  // Page-level rules: only where a full-page painter is actually composed.
  for (const analysis of analyses) {
    const painterLine = findTagLine(analysis.lines, FULL_PAGE_PAINTERS);
    if (painterLine === -1) continue;
    const pageSet = resolvePageSet(analysis, byPath);
    checkCopyBudget(sink, pageSet, painterLine);
    checkFilmVisibility(sink, pageSet, painterLine);
  }

  const breakdown = buildBreakdown(sink.findings);
  const lost = breakdown.reduce((sum, entry) => sum + entry.lost, 0);
  const score = Math.max(0, Math.round((100 * (TOTAL_WEIGHT - lost)) / TOTAL_WEIGHT));

  return {
    ok: sink.findings.length === 0,
    findings: sink.findings,
    summary: buildSummary(sink.findings, breakdown, score, analyses.length),
    score,
    scoreBreakdown: breakdown,
  };
}

// ---------------------------------------------------------------------------
// Repair instruction
// ---------------------------------------------------------------------------

/** What the model must actually DO about each rule. Keyed by the stable rule id. */
const REPAIR_ADVICE: Record<CinematicRule, string> = {
  'copy-too-long':
    'COPY IS CAPTIONS, NOT ESSAYS. A page with a film behind it is read the way a title sequence is read: the visitor is watching, not studying. Cut the body copy to roughly 250 words for the whole page. A statement section gets ONE sentence over the footage. Keep the 3–5 concrete differentiators from the brief and delete the rest — generic reassurance ("built for teams of every size") is exactly what should go first. Prefer fewer, shorter feature entries over a six-card grid of paragraphs, and never explain in a paragraph what a single line already says.',
  'film-hidden':
    'THE FILM MUST BE PART OF THE PAGE. Each section chooses its own background and that choice is what shows or hides <ScrollVideoBackground> / <Scene3DBackdrop> behind it: no background = the film at full strength (heroes, chapter breaks, one big statement, a stat line); `bg-background/70 backdrop-blur` = the film softened behind the copy (a short paragraph, a testimonial, a pricing row); solid `bg-background` = no film at all (feature grids, tables, forms, the footer). Both ends are broken — if EVERY section is solid, the footage you paid to render is never once on screen, so make the hero and at least one chapter break transparent and keep them tall (`min-h-screen`); if NO section has any background, the copy is unreadable over moving footage, so put the real reading blocks on `bg-background` or at least `bg-background/70 backdrop-blur`. There is no required ratio between them — only these two failure modes.',
  'boxed-hero':
    'A ROUNDED, BORDERED RECTANGLE READS AS A WIDGET, NOT AS CINEMA. Drop `rounded-*` and `border` from the 3D composable and let it span the full bleed of its section. Use <Scene3DBackdrop> when the scene should be the page\'s substrate (it is the 3D twin of <ScrollVideoBackground>: fixed behind the whole page, driven by document scroll, same `overlay` scrims), `frame="bleed"` on <Scene3DStory>, or a full-width <Hero3D className="h-screen"> for a hero. Keep the card framing only where the frame is the point — <Product3D> is deliberately a lit object on a plinth.',
  pacing:
    'PINNED CHAPTERS RUN 150–400vh. Shorter and the pin reads as a glitch — the section snaps and releases before the eye settles; longer and it reads as a frozen tab, because the visitor scrolls and nothing appears to happen. Set `height` on <ScrollVideoSection> / <StickyScrollSection> / <Scene3DStory> inside that band (300vh is the default and a good answer), and leave at least a viewport of ordinary free-scrolling content between two pinned chapters — that gap is the CUT between scenes. Never stack three pinned sections back to back.',
  'motion-pileup':
    'TOO MANY THINGS MOVE AT ONCE HERE. Three motion primitives in one section is the ceiling: pick the one that carries the idea and delete the rest. A section does not need a <Marquee>, an <AnimatedCounter>, a <ParallaxLayer> and a <KineticHeading> to feel alive — the film or the scene behind it is already the motion. Spread the primitives across the page instead, so each section has its own single gesture.',
  convergence:
    'ADJACENT CHAPTERS LOOK IDENTICAL. Vary the title treatment between neighbouring sections — a <KineticHeading by="word"> here, a plain <h2> inside a <Reveal direction="up"> there, a mask/scale entrance somewhere else — and change the reveal props with it (direction, distance, stagger, delay). Never use the same treatment twice in a row; that repetition is what makes a page read as a template rather than as art direction.',
};

/**
 * Turn a failed gate into one bounded, LLM-actionable repair instruction: the
 * summary and score, every violation grouped by file with `line — rule` and the
 * measurement, then the fix for each distinct rule.
 *
 * Returns `''` for a passing gate, so the caller can use it as the "needs a
 * repair turn" signal directly — same contract as `formatGateFindings`.
 *
 * @example
 * const instruction = formatCinematicFindings(checkCinematicQuality(files));
 * if (instruction) auditPrompt += `\n\n${instruction}`;
 */
export function formatCinematicFindings(result: CinematicGateResult): string {
  if (result.ok || result.findings.length === 0) return '';

  const shown = result.findings.slice(0, MAX_FORMATTED_FINDINGS);
  const hidden = result.findings.length - shown.length;

  const lines: string[] = [
    result.summary,
    '',
    'These are CRAFT failures, not build failures: the page compiles and renders, it just does not read as cinema. Fix every item below by editing the file at the given line — change backgrounds, copy length, framing and pacing only. Do not install packages, do not add network calls, do not hand-write new motion or WebGL code, and do not delete the film or the 3D scene to satisfy a rule.',
    '',
  ];

  const byFile = new Map<string, CinematicGateFinding[]>();
  for (const finding of shown) {
    const bucket = byFile.get(finding.file);
    if (bucket) bucket.push(finding);
    else byFile.set(finding.file, [finding]);
  }

  for (const [file, findings] of byFile) {
    lines.push(`${file}`);
    for (const finding of findings) {
      lines.push(`  line ${finding.line} — ${finding.rule} (${finding.severity})`);
      lines.push(`    ${finding.snippet}`);
    }
    lines.push('');
  }

  if (hidden > 0) {
    lines.push(`…and ${hidden} more violation(s) of the same rules.`, '');
  }

  lines.push('How to fix each rule:');
  for (const rule of [...new Set(result.findings.map((finding) => finding.rule))]) {
    lines.push(`- ${rule}: ${REPAIR_ADVICE[rule]}`);
  }

  return lines.join('\n');
}
