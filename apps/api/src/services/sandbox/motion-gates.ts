// Deterministic verification gates for the web-experience build, run per
// generation on the generated source inside the sealed offline container.
//
// They catch the two failure modes `tsc` and `next build` are blind to:
//
//  1. COMPOSE ENFORCEMENT — the model ignoring the pre-built motion/WebGL/media
//     component library and hand-rolling its own renderer, animation loop or
//     scroll-driven video scrub. That typechecks and builds perfectly, then
//     janks, leaks GL contexts, breaks under `prefers-reduced-motion` or renders
//     a blank canvas.
//  2. OFFLINE ASSETS — one remote asset URL (or a drei helper that fetches one)
//     sneaking in. The container has no egress, so the request never resolves:
//     the page hangs forever instead of failing fast.
//
// Everything here is PURE — string/regex scanning over an in-memory file list.
// No fs, no network, no clock; the caller owns all I/O. A false positive costs a
// wasted repair turn and real money, so every rule is deliberately narrow and
// the known-good shapes of the curated library are explicitly allowed.

/** A single rule violation, anchored to an exact line of an exact file. */
export interface MotionGateFinding {
  /** Path exactly as supplied by the caller (never normalised away). */
  file: string;
  /** 1-based line number the violation sits on. */
  line: number;
  /** Stable rule id (e.g. `no-raw-canvas`) — safe for callers to match on. */
  rule: string;
  /** Trimmed, whitespace-collapsed, length-capped source line. */
  snippet: string;
}

/** Outcome of one gate. `ok === true` means the generation may proceed. */
export interface MotionGateResult {
  ok: boolean;
  findings: MotionGateFinding[];
  summary: string;
}

/** One in-memory source file. `content` is the raw file text. */
export interface MotionGateSourceFile {
  path: string;
  content: string;
}

// ---------------------------------------------------------------------------
// Scan scope
// ---------------------------------------------------------------------------

/** Executable source the compose gate cares about. */
const SOURCE_EXTENSIONS: readonly string[] = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

/** Any text file that can smuggle a remote URL into the build. */
const ASSET_TEXT_EXTENSIONS: readonly string[] = [
  ...SOURCE_EXTENSIONS,
  '.css',
  '.scss',
  '.sass',
  '.html',
  '.json',
];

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

/**
 * The curated library itself. These dirs are the ONLY place motion/WebGL/frame-
 * painting boilerplate is allowed to live, so the compose gate exempts them —
 * they are the thing everything else is supposed to compose.
 *
 * ROOT-RELATIVE, and that is load-bearing: matched at any depth, a model that
 * writes its own `app/components/media/Hero.tsx` would exempt itself from every
 * compose rule just by choosing a directory name. The template stages these four
 * at the app root and nowhere else, so an anchored prefix is exactly the set.
 */
const CURATED_LIBRARY_DIRECTORIES: readonly string[] = [
  '/components/motion/',
  '/components/three/',
  '/components/media/',
  '/lib/motion/',
];

/** Hard cap so one pathological file cannot produce a megabyte of findings. */
const MAX_FINDINGS = 50;
/** How many findings `formatGateFindings` spells out before summarising. */
const MAX_FORMATTED_FINDINGS = 30;
const MAX_SNIPPET_LENGTH = 160;
/** Lines an opening JSX tag may wrap across before we stop looking for `>`. */
const TAG_LOOKAHEAD_LINES = 12;
/** Lines a call expression's arguments may wrap across. */
const CALL_LOOKAHEAD_LINES = 4;

// ---------------------------------------------------------------------------
// Compose-enforcement rules
// ---------------------------------------------------------------------------

/**
 * A raw DOM canvas. Case-SENSITIVE on purpose: lowercase `<canvas` is the hand-
 * written element, uppercase `<Canvas>` is the react-three-fiber component (and
 * `<R3FCanvas>` is ours). The negative lookahead keeps `<canvasFoo>` out.
 */
const RAW_CANVAS_RE = /<canvas(?![\w-])/;

/**
 * File-level evidence that a `<canvas>` in this file is a hand-rolled 3D surface.
 *
 * A 2D canvas is a legitimate thing for a marketing page to draw — a sparkline, a
 * chart, a signature pad — and `<R3FCanvas>` cannot render one, so flagging it
 * would send the model a repair instruction it physically cannot satisfy.
 */
const THREE_INTENT_RE =
  /\bWebGLRenderer\b|\buseFrame\b|\bgetContext\s*\(\s*['"`](?:webgl2?|experimental-webgl)['"`]/;

/** `new THREE.WebGLRenderer(...)` / `new WebGLRenderer(...)`. The `\b` keeps the `WebGLRendererParameters` TYPE out. */
const WEBGL_RENDERER_RE = /\bnew\s+(?:THREE\s*\.\s*)?WebGLRenderer\b/;

/** A hand-rolled animation loop. `cancelAnimationFrame` is fine — it is cleanup. */
const REQUEST_ANIMATION_FRAME_RE = /\brequestAnimationFrame\s*\(/;

/**
 * A SEEK: an assignment to `.currentTime` (`=`, `+=`, `-=`), or a `fastSeek()` call,
 * which is the same operation by another name. The `(?!=)` keeps the COMPARISONS
 * (`==`, `===`, `!==`) out — reading the playhead is fine, writing it is the seek.
 *
 * Tested against {@link normalizeComputedMemberAccess} output, so the computed form
 * `video['currentTime'] = x` — which evades the dotted pattern entirely — is caught
 * as well.
 */
const MEDIA_SEEK_WRITE_RE = /\.currentTime\s*[+-]?=(?!=)|\bfastSeek\s*\(/;

/**
 * File-level evidence that the seek above is driven by SCROLL.
 *
 * WORD-BOUNDED IDENTIFIERS ONLY, and that is the whole point. The previous
 * `/scroll(?!-)/i` matched the substring anywhere outside a `scroll-` utility, which
 * fired on all three of these — every one seen in real generated output:
 *
 *  - prose: `<p>Scroll to explore</p>`, `aria-label="scroll down"`
 *  - Tailwind that is not `scroll-*`: `overflow-y-scroll`, `scrollbar-hide`
 *  - a legitimate seek bar (`<input type="range" onChange={… .currentTime = …}>`) in a
 *    page that merely mentions scrolling — where the repair advice told the model to
 *    delete a working control
 *
 * The listed identifiers only occur in a hand-rolled scroll driver. Evaluated on
 * `codeOutsideStrings(codeOutsideComments(line))`, so neither copy nor a comment can
 * supply the signal.
 */
const SCROLL_IDENTIFIER_RE =
  /\b(?:scrollY|scrollTop|scrollHeight|scrollYProgress|useScroll|onScroll|handleScroll|scrollTrigger)\b/i;

/**
 * The one form of the signal that only ever exists as a STRING, so it is matched with
 * the literals intact: `addEventListener('scroll', …)` is the most literal spelling of
 * "this file is driven by scroll" there is.
 */
const SCROLL_LISTENER_RE = /addEventListener\s*\(\s*['"`]scroll['"`]/;

/** `ctx.drawImage(…)` — painting a bitmap onto a 2D canvas. */
const DRAW_IMAGE_RE = /\bdrawImage\s*\(/;

const THREE_MODULES: readonly string[] = [
  'three',
  '@react-three/fiber',
  '@react-three/drei',
  '@react-three/postprocessing',
];

const GSAP_MODULES: readonly string[] = ['gsap', '@gsap/react'];

/** `motion` covers `motion/react` and `motion/react-m` via the subpath rule. */
const MOTION_MODULES: readonly string[] = ['motion', 'framer-motion'];

// ---------------------------------------------------------------------------
// Offline-asset rules
// ---------------------------------------------------------------------------

/** A bare http(s) URL, stopped at the first character that cannot be in one. */
const URL_RE = /\bhttps?:\/\/[^\s'"`)\]}>,;]+/gi;

/**
 * Hosts that serve fetched bytes. Suffix-matched against the URL's HOST only, so
 * `https://example.com/cdn.js` is not mistaken for a CDN reference.
 */
const REMOTE_ASSET_HOSTS: readonly string[] = [
  'githubusercontent.com',
  'githack.com', // raw.githack.com + rawcdn.githack.com
  'gstatic.com', // fonts.gstatic.com
  'fonts.googleapis.com',
  'jsdelivr.net',
  'unpkg.com',
  'esm.sh',
  'skypack.dev',
  // Asset hosts an LLM reaches for by reflex. Each one hangs the sealed build.
  'unsplash.com', // blocked at BUILD time only — see BROWSER_RESOLVED_IMAGE_HOSTS
  'pexels.com',
  'picsum.photos',
  'placehold.co',
  'placeholder.com',
  'imgur.com',
  'cloudinary.com',
  'cloudfront.net',
  'sketchfab.com',
  'poly.pizza',
];

/**
 * Never a fetch, so never a finding: XML/JSON-LD vocabulary URLs (an SVG
 * `xmlns` is mandatory markup and `@context` is an identifier, not a request),
 * plus loopback — `SITE_URL` legitimately defaults to `http://localhost:3000`.
 *
 * The reserved `example.*` domains are deliberately NOT here: they are not on
 * the blocklist either, so a placeholder link stays clean, but allowlisting them
 * would also whitelist `https://cdn.example.com/hero.jpg`, which does hang.
 */
const ALLOWED_HOSTS: readonly string[] = [
  'w3.org',
  'schema.org',
  'ogp.me',
  'purl.org',
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
];

/**
 * Photo hosts that are fine in browser-resolved markup. Suffix-matched, so
 * `images.unsplash.com` is covered by `unsplash.com`.
 *
 * THE CRUX: the sealed container has no egress, but the VIEWER'S BROWSER does.
 * These URLs are the ones the pipeline itself injects ("REAL IMAGES (use these
 * EXACT URLs)") and instructs the model to put in `<img src>`; the request happens
 * on the user's machine long after the build is over, so it hangs nothing. Flagging
 * them would buy a repair turn that DELETES the real photos, leaving the motion tier
 * shipping gray boxes where the standard tier ships photography. They stay blocked
 * anywhere the BUILD would fetch them (an import, a `fetch`, a texture loader).
 */
const BROWSER_RESOLVED_IMAGE_HOSTS: readonly string[] = ['unsplash.com'];

/** drei hooks whose whole job is downloading a model or texture. */
const REMOTE_LOADER_RE = /\b(?:useGLTF|useFBX|useKTX2|useMatcapTexture|useNormalTexture)\b/;

/** `<Environment …>` — same case-sensitivity/lookahead care as the canvas rule. */
const ENVIRONMENT_TAG_RE = /<Environment(?![\w-])/;

/** `preset` prop on that tag: the thing that triggers the HDRI download. */
const ENVIRONMENT_PRESET_PROP_RE = /\bpreset\s*=/;

/** `useEnvironment({ preset: … })`, possibly wrapped across lines. */
const USE_ENVIRONMENT_PRESET_RE = /\buseEnvironment\s*\(\s*\{[^}]*\bpreset\s*:/;

const USE_TEXTURE_CALL_RE = /\buseTexture\s*\(/;

const STRING_LITERAL_RE = /'[^']*'|"[^"]*"|`[^`]*`/g;

/**
 * WHO resolves a URL occurrence — the distinction both host exemptions turn on.
 *
 * - `href` — a hyperlink. Pure NAVIGATION: the sealed container never fetches it,
 *   and real marketing pages link out, so the speculative `cdn` heuristic is off.
 * - `markup` — `src` / `srcSet` / `poster` / CSS `url(`. The browser requests it
 *   when the finished page is viewed, on the user's machine, not during the build.
 * - `build` — everything else (an import specifier, a `fetch`, a loader argument,
 *   a bare constant). This is what actually hangs offline, so nothing is relaxed.
 */
type UrlSite = 'href' | 'markup' | 'build';

/** `href="…` / `href={'…` immediately before the URL. */
const HREF_PREFIX_RE = /\bhref\s*=\s*(?:\{\s*)?['"`]?$/i;

/** `src=` / `src:` / `poster=` / CSS `url(` immediately before the URL. */
const MARKUP_PREFIX_RE = /(?:\b(?:src|srcset|poster)\s*[:=]\s*(?:\{\s*)?|\burl\(\s*)['"`]?$/i;

/** A `srcSet` holds a comma-separated LIST, so its later URLs are not adjacent to the attribute. */
const SRCSET_ATTRIBUTE_RE = /\bsrcset\s*=/i;

/**
 * Import/export/require/dynamic-import specifiers. Matching `from '…'` on its own
 * line is what makes multi-line import statements work — the finding then points
 * at the `from` line, which is still inside the offending statement.
 */
// ReDoS: the separator was `\s*\(?\s*` — two quantifiers over the same class
// split by an OPTIONAL group. When `\(?` matches empty they are adjacent, so an
// n-char whitespace run has O(n^2) partitions and the engine walks all of them.
// These gates scan model-authored source on the host's single event loop, and a
// 128 KB file containing `require` followed by one long whitespace run pinned a
// PM2 worker for ~25 s (measured; exactly quadratic).
//
// Making the `(` a REQUIRED anchor inside its own alternative removes the
// ambiguity: each backtrack step of the leading `\s*` is now an O(1) literal
// check. Verified equivalent to the original against all 3,906 separator strings
// of length <= 5 over {space, (, tab, \n, )} and 600k fuzzed lines — zero
// divergences, same capture group.
//
// NOTE: the tempting shorthand `[\s(]*` is NOT equivalent — it also matches
// multi-paren forms like `require((('x')))` that the original rejected. That is
// strictly additive rather than unsafe, but this file's whole premise is that a
// false positive costs a repair turn and real money, so keep the exact form.
const MODULE_SPECIFIER_SOURCE =
  /(?:\bfrom|\bimport|\brequire)(?:\s*\(\s*|\s*)['"]([^'"\n]+)['"]/;

// ---------------------------------------------------------------------------
// Path + line helpers
// ---------------------------------------------------------------------------

/** Windows separators out, `./` prefix out, always exactly one leading `/` for segment matching. */
function normalizePath(filePath: string): string {
  const slashed = filePath.replace(/\\/g, '/').replace(/\/+/g, '/');
  const relative = slashed.replace(/^(?:\.\/)+/, '');
  return relative.startsWith('/') ? relative : `/${relative}`;
}

function hasExtension(normalized: string, extensions: readonly string[]): boolean {
  const lower = normalized.toLowerCase();
  return extensions.some((extension) => lower.endsWith(extension));
}

function isIgnoredPath(normalized: string): boolean {
  return IGNORED_DIRECTORIES.some((directory) => normalized.includes(`/${directory}/`));
}

/**
 * True for the template's OWN `components/three/**`, `components/motion/**`,
 * `components/media/**` and `lib/motion/**` — at the app root, not at any depth.
 *
 * `normalizePath` guarantees exactly one leading `/`, so the callers' real path
 * shapes (`components/three/x.tsx`, `./components/three/x.tsx`,
 * `components\three\x.tsx`) all anchor, while `app/components/media/Foo.tsx` and
 * `src/lib/motion/x.ts` — which the model could write itself — do not.
 */
export function isCuratedLibraryPath(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  return CURATED_LIBRARY_DIRECTORIES.some((directory) => normalized.startsWith(directory));
}

/** Executable source worth compose-scanning (`.d.ts` declares types; it cannot hand-roll anything). */
function isScannableSource(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (isIgnoredPath(normalized)) return false;
  if (normalized.toLowerCase().endsWith('.d.ts')) return false;
  return hasExtension(normalized, SOURCE_EXTENSIONS);
}

/** Any text file that could carry a remote reference into the build. */
function isScannableAssetText(filePath: string): boolean {
  const normalized = normalizePath(filePath);
  if (isIgnoredPath(normalized)) return false;
  if (normalized.toLowerCase().endsWith('.d.ts')) return false;
  return hasExtension(normalized, ASSET_TEXT_EXTENSIONS);
}

function splitLines(content: string): string[] {
  return content.split(/\r?\n/);
}

/**
 * The code part of a line, with comments removed.
 *
 * Used by the OFFLINE gate only: a URL or loader call inside a comment is
 * documentation — it never executes, so it can never hang the sealed build. The
 * compose gate deliberately does NOT do this; a commented-out `three` import
 * still means the model went off-contract.
 */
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
  // Inline `/* … */`, then a trailing `//` comment — but never the `//` in a scheme.
  return stripBlockComments(line).replace(/(^|[^:])\/\/.*$/, '$1');
}

/**
 * Remove `/* … *\/` spans from a single line, replacing each with a space.
 *
 * Replaces `line.replace(/\/\*[\s\S]*?\*\//g, ' ')`, which was O(n^2): with the
 * `g` flag every `/*` is a start position, and when no `*\/` follows, each one
 * rescans to end of line. A line carrying tens of thousands of unterminated
 * `/*` opens — trivially present in minified or generated `.json`/`.css`, both
 * of which these gates scan — took 6.5 s at 192 KB on the host event loop.
 *
 * This scanner is linear and exhaustively verified byte-identical to the regex
 * over all 5,592,404 strings of length <= 11 drawn from {'/', '*', 'a', '\n'}.
 *
 * Truncating the line instead (the obvious "just cap it" fix) was rejected: it
 * silently blinds the offline-asset gate to anything past the cut, so a remote
 * URL later on a long single-line JSON stops being flagged. A missed finding is
 * the one failure direction this gate must not have.
 */
function stripBlockComments(line: string): string {
  let out = '';
  let i = 0;
  for (;;) {
    const open = line.indexOf('/*', i);
    if (open === -1) break;
    const close = line.indexOf('*/', open + 2);
    // Unterminated open: no later `/*` can close either, so we are done.
    if (close === -1) break;
    out += line.slice(i, open) + ' ';
    i = close + 2;
  }
  return out + line.slice(i);
}

/**
 * `text` with every quoted span emptied out.
 *
 * Prose is not code. Comments are already exempt, but a rule quoted inside a
 * STRING — `const help = 'never call requestAnimationFrame() here'` — executes
 * nothing either, and our own repair instructions get echoed into generated copy.
 */
function codeOutsideStrings(text: string): string {
  return text.replace(STRING_LITERAL_RE, "''");
}

/**
 * `obj['prop']` -> `obj.prop`, so a computed member access reads as the dotted one.
 *
 * Applied BEFORE {@link codeOutsideStrings}: the property name lives inside a string
 * literal, so stripping strings first would empty the very thing that names it and
 * `video['currentTime'] = progress` would sail through the seek rule.
 */
function normalizeComputedMemberAccess(text: string): string {
  return text.replace(/\[\s*(['"`])([A-Za-z_$][\w$]*)\1\s*\]/g, '.$2');
}

/** A whole-line comment with its markers removed, leaving just the text. */
function commentBody(line: string): string {
  return line
    .trim()
    .replace(/^\{?\/\*+/, '')
    .replace(/^\/\/+/, '')
    .replace(/^\*+/, '')
    .replace(/\*\/\}?$/, '')
    .trim();
}

/**
 * A commented-out import STATEMENT — `// import * as THREE from 'three';` — and
 * nothing else. Anchored at both ends so instructional prose that happens to
 * quote an import does not match.
 */
const COMMENTED_OUT_IMPORT_RE =
  /^(?:import|export)\s[^;]*?\sfrom\s*['"][^'"]+['"];?$|^import\s*['"][^'"]+['"];?$/;

/**
 * What the compose gate should read on this line.
 *
 * Code wins. If the line is nothing but a comment, it still counts when it is a
 * commented-out import — the model going off-contract and leaving the evidence —
 * but NOT when it is prose. That distinction is load-bearing: the template's own
 * `app/layout.tsx` documents the house rule with the sentence "…the whole library
 * imports `import * as m from 'motion/react-m'` and never `motion` from
 * 'motion/react'", which a naive scan flags on every single generation.
 */
function composeScannableText(line: string): string {
  const code = codeOutsideComments(line);
  if (code.trim() !== '') return code;
  const body = commentBody(line);
  return COMMENTED_OUT_IMPORT_RE.test(body) ? body : '';
}

/** Joined text starting at `index`, for constructs that wrap across lines. */
function lookahead(lines: readonly string[], index: number, span: number): string {
  return lines.slice(index, index + span).join('\n');
}

/**
 * Text of the opening JSX tag that starts at `column` on `index`, up to and
 * including its first `>`. Stopping at `>` is what keeps `<Environment>` with
 * `<Lightformer preset-less children>` from being read as a preset usage.
 */
function openingTagText(lines: readonly string[], index: number, column: number): string {
  let text = (lines[index] ?? '').slice(column);
  let close = text.indexOf('>');
  const limit = Math.min(lines.length, index + TAG_LOOKAHEAD_LINES);
  for (let cursor = index + 1; close === -1 && cursor < limit; cursor += 1) {
    text += `\n${lines[cursor] ?? ''}`;
    close = text.indexOf('>');
  }
  return close === -1 ? text : text.slice(0, close + 1);
}

/** Argument text of the first `callee(` in `text`, up to the first `)`. */
function callArgumentsText(text: string, callRe: RegExp): string {
  const match = callRe.exec(text);
  if (!match) return '';
  const from = match.index + match[0].length;
  const end = text.indexOf(')', from);
  return end === -1 ? text.slice(from) : text.slice(from, end);
}

/** Every quoted literal in `text`, with the quotes stripped. */
function stringLiterals(text: string): string[] {
  return (text.match(STRING_LITERAL_RE) ?? []).map((literal) => literal.slice(1, -1));
}

/** Module specifiers referenced by `line` (import / export-from / require / dynamic import). */
function moduleSpecifiers(line: string): string[] {
  const pattern = new RegExp(MODULE_SPECIFIER_SOURCE.source, 'g');
  const specifiers: string[] = [];
  for (const match of line.matchAll(pattern)) {
    const specifier = match[1];
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

/** Exact package match or one of its subpaths (`three` ⇒ `three/examples/…`). */
function matchesModule(specifier: string, modules: readonly string[]): boolean {
  return modules.some((module) => specifier === module || specifier.startsWith(`${module}/`));
}

/**
 * True when the whole FILE shows 3D intent: it imports a 3D package, or touches a
 * 3D API. Whole-file on purpose — the `getContext`/`useFrame` call and the
 * `<canvas>` it drives are rarely on the same line.
 */
function hasThreeIntent(content: string): boolean {
  if (THREE_INTENT_RE.test(content)) return true;
  return splitLines(content).some((line) =>
    moduleSpecifiers(line).some((specifier) => matchesModule(specifier, THREE_MODULES)),
  );
}

/**
 * True when the FILE is driven by scroll. Whole-file on purpose: the scroll
 * subscription and the `video.currentTime = …` (or the `drawImage`) it drives are
 * almost never on the same line.
 *
 * Two probes, deliberately narrow — see {@link SCROLL_IDENTIFIER_RE} for the false
 * positives a substring match produced: a word-bounded identifier in real code, or the
 * literal `addEventListener('scroll'`, which only exists as a string.
 */
function hasScrollIntent(content: string): boolean {
  return splitLines(content).some((line) => {
    const code = codeOutsideComments(line);
    if (code.trim() === '') return false;
    if (SCROLL_LISTENER_RE.test(code)) return true;
    return SCROLL_IDENTIFIER_RE.test(codeOutsideStrings(code));
  });
}

/**
 * True when the FILE paints bitmaps onto a canvas — the other half of a hand-rolled
 * frame scrubber, and the half that has nothing to do with `<video>` at all.
 */
function hasFrameBlitting(content: string): boolean {
  return splitLines(content).some((line) =>
    DRAW_IMAGE_RE.test(codeOutsideStrings(codeOutsideComments(line))),
  );
}

/** Host of an http(s) URL: no credentials, no port, lowercased. */
function hostOf(url: string): string {
  const schemeEnd = url.indexOf('://');
  const afterScheme = schemeEnd === -1 ? url : url.slice(schemeEnd + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  const credentialsEnd = authority.lastIndexOf('@');
  const hostPort = credentialsEnd === -1 ? authority : authority.slice(credentialsEnd + 1);
  return hostPort.replace(/:\d+$/, '').toLowerCase();
}

function hostMatches(host: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/**
 * How much of the text before a URL `classifyUrlSiteWindowed` looks at.
 *
 * `HREF_PREFIX_RE` and `MARKUP_PREFIX_RE` are `$`-anchored and can only match a
 * few dozen characters, so a bounded window is sufficient and turns an O(n) slice
 * per URL into O(1). 256 covers every realistic attribute; the failure mode past
 * it is `href` -> `build`, i.e. a false POSITIVE (one wasted repair turn), never
 * a missed finding.
 */
const URL_SITE_WINDOW = 256;

/**
 * What the text before a URL says about who resolves it, decided over a bounded
 * window instead of the whole preceding line.
 *
 * The caller used to build `code.slice(0, match.index)` for every URL match, so
 * a line with k URLs cost O(n*k) just in string copying, before any regex ran.
 * A single-line JSON asset manifest with 16k URLs — an entirely ordinary thing
 * for a model to emit — took 9.6 s on the host event loop.
 *
 * Two subtleties, both load-bearing:
 *
 *  - `srcsetSearchIndex` is the position of `srcset=` on the LINE, and we compare
 *    it to the URL's own index. The original semantics were "a `srcset=` appears
 *    BEFORE this URL"; hoisting to a plain line-wide test would reclassify a
 *    build-time URL as markup merely because a `srcset=` appeared LATER on the
 *    line — a false negative, which is the direction that silently degrades the
 *    gate. `URL_RE` requires `\bhttps?`, which cannot begin inside a `srcset\s*=`
 *    span, so a straddling match is impossible and the index compare is exact.
 *  - The `'x'` sentinel stands in for a word character cut off by the window, so
 *    a `\b` at the window boundary behaves as it would mid-line. Without it the
 *    truncation could manufacture a word boundary the full prefix never had.
 */
function classifyUrlSiteWindowed(
  code: string,
  urlIndex: number,
  srcsetSearchIndex: number,
): UrlSite {
  const start = Math.max(0, urlIndex - URL_SITE_WINDOW);
  const cutsWord = start > 0 && /[\w$]/.test(code[start - 1] ?? '');
  const window = (cutsWord ? 'x' : '') + code.slice(start, urlIndex);

  if (HREF_PREFIX_RE.test(window)) return 'href';
  if (MARKUP_PREFIX_RE.test(window)) return 'markup';
  if (srcsetSearchIndex !== -1 && srcsetSearchIndex < urlIndex) return 'markup';
  return 'build';
}

/** True when this URL would make the sealed container reach for the network. */
function isBlockedAssetUrl(url: string, site: UrlSite): boolean {
  const host = hostOf(url);
  if (host === '') return false;
  if (hostMatches(host, ALLOWED_HOSTS)) return false;
  // Browser-resolved markup, so the build never touches it — see the host list.
  if (site !== 'build' && hostMatches(host, BROWSER_RESOLVED_IMAGE_HOSTS)) return false;
  if (hostMatches(host, REMOTE_ASSET_HOSTS)) return true;
  // A hyperlink is a navigation, not a fetch: never guess at one from its hostname.
  if (site === 'href') return false;
  // Any `cdn` label: cdn.example.com, assets.cdn.example.net.
  return host.split('.').includes('cdn');
}

/**
 * A string that names a REMOTE file — the only kind that hangs offline.
 *
 * A leading `/`, `./` or `../` is a local path served out of `public/`; it resolves
 * with no network at all, which is exactly what the offline gate asks the model to
 * write, so it must never be flagged.
 */
function looksLikeAssetReference(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return false;
  if (trimmed.startsWith('data:')) return false;
  // `//host/a.png` is protocol-relative — remote. `/textures/a.png` is not.
  if (trimmed.startsWith('//')) return true;
  return trimmed.includes('://');
}

// ---------------------------------------------------------------------------
// Finding collection
// ---------------------------------------------------------------------------

interface FindingSink {
  findings: MotionGateFinding[];
  seen: Set<string>;
}

function createSink(): FindingSink {
  return { findings: [], seen: new Set<string>() };
}

function toSnippet(line: string): string {
  const collapsed = line.trim().replace(/\s+/g, ' ');
  return collapsed.length > MAX_SNIPPET_LENGTH
    ? `${collapsed.slice(0, MAX_SNIPPET_LENGTH - 1)}…`
    : collapsed;
}

/** Records one finding, deduped on `file:line:rule` and capped at `MAX_FINDINGS`. */
function record(sink: FindingSink, file: string, line: number, rule: string, text: string): void {
  if (sink.findings.length >= MAX_FINDINGS) return;
  const key = `${file}:${line}:${rule}`;
  if (sink.seen.has(key)) return;
  sink.seen.add(key);
  sink.findings.push({ file, line, rule, snippet: toSnippet(text) });
}

function buildSummary(gate: string, findings: readonly MotionGateFinding[], scanned: number): string {
  if (findings.length === 0) {
    return `${gate}: clean — ${scanned} file(s) scanned, 0 violations.`;
  }
  const rules = [...new Set(findings.map((finding) => finding.rule))].sort().join(', ');
  const files = new Set(findings.map((finding) => finding.file)).size;
  const capped = findings.length >= MAX_FINDINGS ? ' (capped)' : '';
  return `${gate}: ${findings.length} violation(s)${capped} in ${files} file(s) of ${scanned} scanned — ${rules}.`;
}

function toResult(gate: string, sink: FindingSink, scanned: number): MotionGateResult {
  return {
    ok: sink.findings.length === 0,
    findings: sink.findings,
    summary: buildSummary(gate, sink.findings, scanned),
  };
}

// ---------------------------------------------------------------------------
// Gate 1 — compose enforcement
// ---------------------------------------------------------------------------

/**
 * COMPOSE ENFORCEMENT: the model must compose the pre-built components, not
 * hand-write motion/WebGL code.
 *
 * Scans every source file except the curated library itself — the ROOT-LEVEL
 * `components/motion/**`, `components/three/**`, `components/media/**` and
 * `lib/motion/**`, and only those — plus dependencies and build output, and flags:
 *
 * - `no-webgl-renderer` — `new THREE.WebGLRenderer` / `new WebGLRenderer`
 * - `no-raw-canvas` — a raw lowercase `<canvas` tag (`<Canvas>` is r3f's, and fine)
 *   in a file that also shows 3D intent; a 2D chart canvas is legitimate
 * - `no-hand-rolled-frame-scrub` — a raw `<canvas` + `drawImage(` in a file driven by
 *   scroll: a hand-rolled `<ScrollVideoSection>`, with no 3D and no `<video>` in it
 * - `no-raf-loop` — `requestAnimationFrame(` in code, not in a string or comment
 * - `no-hand-rolled-video-scrub` — a write to `.currentTime` (dotted or computed) or a
 *   `fastSeek()` in a file that is DRIVEN by scroll; a plain autoplay `<video>`, a
 *   lightbox rewind and a seek bar are all legitimate
 * - `no-direct-three-import` — `three`, `@react-three/{fiber,drei,postprocessing}`
 * - `no-direct-gsap-import` — `gsap`, `@gsap/react`
 * - `no-direct-motion-import` — `motion/react`, `motion/react-m`, `framer-motion`
 *
 * Comments are not a free pass: a commented-out import statement is still a
 * finding, because the model went off-contract and the next turn uncomments it.
 * Prose inside a comment is not — the template's own `app/layout.tsx` quotes
 * `import * as m from 'motion/react-m'` while explaining the house rule, and
 * failing every generation on our own documentation is a pure waste of a turn.
 *
 * @example
 * const gate = checkComposeEnforcement([{ path: 'app/page.tsx', content }]);
 * if (!gate.ok) await repair(formatGateFindings(gate));
 */
export function checkComposeEnforcement(files: MotionGateSourceFile[]): MotionGateResult {
  const sink = createSink();
  let scanned = 0;

  for (const file of files) {
    if (!isScannableSource(file.path) || isCuratedLibraryPath(file.path)) continue;
    scanned += 1;

    // All computed once per file, and only if the cheap per-line signal fires.
    let threeIntent: boolean | undefined;
    let scrollIntent: boolean | undefined;
    let frameBlitting: boolean | undefined;

    for (const [index, line] of splitLines(file.content).entries()) {
      const lineNumber = index + 1;
      const code = composeScannableText(line);
      if (code.trim() === '') continue;

      if (WEBGL_RENDERER_RE.test(code)) {
        record(sink, file.path, lineNumber, 'no-webgl-renderer', line);
      }
      if (RAW_CANVAS_RE.test(code)) {
        if (threeIntent === undefined) threeIntent = hasThreeIntent(file.content);
        // Only a canvas the file drives with WebGL is off-contract. A 2D chart
        // canvas is legitimate and <R3FCanvas> could not replace it.
        if (threeIntent) {
          record(sink, file.path, lineNumber, 'no-raw-canvas', line);
        }
        // The OTHER hand-rolled canvas: a frame scrubber. No 3D anywhere — a pile of
        // `new Image()` blitted with `drawImage` from a scroll position, which is
        // precisely what <ScrollVideoSection> is, done worse. It typechecks, it
        // builds, it has no `<video>` and no `currentTime`, so every other rule here
        // waves it through; `drawImage` + scroll is the pair that names it.
        if (frameBlitting === undefined) frameBlitting = hasFrameBlitting(file.content);
        if (frameBlitting) {
          if (scrollIntent === undefined) scrollIntent = hasScrollIntent(file.content);
          if (scrollIntent) {
            record(sink, file.path, lineNumber, 'no-hand-rolled-frame-scrub', line);
          }
        }
      }
      if (REQUEST_ANIMATION_FRAME_RE.test(codeOutsideStrings(code))) {
        record(sink, file.path, lineNumber, 'no-raf-loop', line);
      }
      if (MEDIA_SEEK_WRITE_RE.test(codeOutsideStrings(normalizeComputedMemberAccess(code)))) {
        if (scrollIntent === undefined) scrollIntent = hasScrollIntent(file.content);
        // BOTH signals are required, and that is the whole design of this rule. A
        // `<video autoPlay muted loop>` hero sets no `currentTime`; a lightbox that
        // rewinds a clip with `video.currentTime = 0` mentions no scroll; a seek bar
        // writes the playhead from a slider, not from a scroll position. Only a file
        // doing both is hand-rolling the scrub that <ScrollVideoSection> exists for.
        if (scrollIntent) {
          record(sink, file.path, lineNumber, 'no-hand-rolled-video-scrub', line);
        }
      }

      for (const specifier of moduleSpecifiers(code)) {
        if (matchesModule(specifier, THREE_MODULES)) {
          record(sink, file.path, lineNumber, 'no-direct-three-import', line);
        } else if (matchesModule(specifier, GSAP_MODULES)) {
          record(sink, file.path, lineNumber, 'no-direct-gsap-import', line);
        } else if (matchesModule(specifier, MOTION_MODULES)) {
          record(sink, file.path, lineNumber, 'no-direct-motion-import', line);
        }
      }
    }
  }

  return toResult('compose-enforcement', sink, scanned);
}

// ---------------------------------------------------------------------------
// Gate 2 — offline assets
// ---------------------------------------------------------------------------

/**
 * OFFLINE ASSETS: nothing may reference a remote host, and no drei helper that
 * fetches may be used — the container has no egress, so such a reference hangs
 * the preview forever rather than failing fast.
 *
 * Flags:
 *
 * - `no-remote-asset` — an http(s) URL on a known asset/CDN host
 * - `no-environment-preset` — `<Environment preset=…>` / `useEnvironment({ preset: … })` (HDRI download)
 * - `no-remote-loader` — `useGLTF`, `useFBX`, `useKTX2`, `useMatcapTexture`, `useNormalTexture`
 * - `no-remote-texture` — `useTexture('…')` with a URL-ish string
 * - `no-next-font-google` — `next/font/google` (downloads at build time)
 *
 * Explicitly NOT flagged: relative and root-relative paths (in `useTexture` too —
 * `public/` resolves with no network), `data:` URIs, `http://www.w3.org/2000/svg`
 * (an SVG `xmlns` is mandatory markup), `https://schema.org` in JSON-LD (a
 * vocabulary id, never fetched), loopback/example hosts, and anything inside a
 * comment — documentation links and commented-out code fetch nothing. Nor is
 * anything only the VIEWER'S BROWSER resolves: an outbound `<a href>` navigation,
 * or an injected Unsplash photo in `src`/`srcSet`/`url()` markup. The curated
 * library is scanned like everything else: an HDRI would hang there too.
 *
 * @example
 * const gate = checkOfflineAssets(files);
 * if (!gate.ok) logger.warn({ findings: gate.findings }, gate.summary);
 */
export function checkOfflineAssets(files: MotionGateSourceFile[]): MotionGateResult {
  const sink = createSink();
  let scanned = 0;

  for (const file of files) {
    if (!isScannableAssetText(file.path)) continue;
    scanned += 1;

    const rawLines = splitLines(file.content);
    const codeLines = rawLines.map(codeOutsideComments);

    for (const [index, code] of codeLines.entries()) {
      if (code.trim() === '') continue;
      const lineNumber = index + 1;
      const raw = rawLines[index] ?? code;

      // Computed once per line, not once per URL — see classifyUrlSiteWindowed.
      const srcsetSearchIndex = code.search(SRCSET_ATTRIBUTE_RE);

      for (const match of code.matchAll(URL_RE)) {
        const url = match[0];
        if (url === undefined) continue;
        const site = classifyUrlSiteWindowed(code, match.index ?? 0, srcsetSearchIndex);
        if (isBlockedAssetUrl(url, site)) {
          record(sink, file.path, lineNumber, 'no-remote-asset', raw);
        }
      }

      const environmentColumn = code.search(ENVIRONMENT_TAG_RE);
      if (environmentColumn !== -1) {
        const tag = openingTagText(codeLines, index, environmentColumn);
        if (ENVIRONMENT_PRESET_PROP_RE.test(tag)) {
          record(sink, file.path, lineNumber, 'no-environment-preset', raw);
        }
      }

      if (
        code.includes('useEnvironment') &&
        USE_ENVIRONMENT_PRESET_RE.test(lookahead(codeLines, index, CALL_LOOKAHEAD_LINES))
      ) {
        record(sink, file.path, lineNumber, 'no-environment-preset', raw);
      }

      if (REMOTE_LOADER_RE.test(code)) {
        record(sink, file.path, lineNumber, 'no-remote-loader', raw);
      }

      if (USE_TEXTURE_CALL_RE.test(code)) {
        const args = callArgumentsText(
          lookahead(codeLines, index, CALL_LOOKAHEAD_LINES),
          new RegExp(USE_TEXTURE_CALL_RE.source),
        );
        if (stringLiterals(args).some(looksLikeAssetReference)) {
          record(sink, file.path, lineNumber, 'no-remote-texture', raw);
        }
      }

      for (const specifier of moduleSpecifiers(code)) {
        if (specifier === 'next/font/google' || specifier.startsWith('next/font/google/')) {
          record(sink, file.path, lineNumber, 'no-next-font-google', raw);
        }
      }
    }
  }

  return toResult('offline-assets', sink, scanned);
}

// ---------------------------------------------------------------------------
// Repair instruction
// ---------------------------------------------------------------------------

/** What the model must actually DO about each rule. Keyed by the stable rule id. */
const REPAIR_ADVICE: Record<string, string> = {
  'no-raw-canvas':
    'This file drives a <canvas> with WebGL by hand. If it is a 3D scene: delete the <canvas> and the GL code, and render <Hero3D scene="..." /> from components/three/Hero3DLoader instead — it owns the <R3FCanvas> (components/three/R3FCanvas.tsx), which already handles WebGL detection, context loss, the poster fallback and reduced motion. If the canvas is really a 2D drawing (a chart, a sparkline), KEEP the canvas — <R3FCanvas> cannot draw one — and remove the 3D code from this file instead, or replace the drawing with CSS/SVG.',
  'no-webgl-renderer':
    'Never construct a renderer yourself. <R3FCanvas> owns the WebGL context and its lifecycle; put your scene JSX inside it.',
  'no-raf-loop':
    'Remove the requestAnimationFrame loop. Use the pre-built components in components/motion/* for DOM animation, or useFrame inside a scene rendered by <R3FCanvas>.',
  'no-hand-rolled-frame-scrub':
    'This file hand-rolls a scroll-scrubbed frame sequence: a <canvas> painted with drawImage() from a scroll position. That is exactly <ScrollVideoSection> from components/media/ScrollVideoSection, which already owns the sticky track, the frame preload pool and its decode budget, the poster fallback, frames that have not been generated yet, retrying a partial drop, canvas sizing on a retina display, and reduced motion. Delete the canvas, the Image() preloading and the scroll listener, and render <ScrollVideoSection src="/media/<slot>" heading="…" /> instead. If the canvas is NOT scroll-driven (a chart, a game), keep it and remove the scroll linkage.',
  'no-hand-rolled-video-scrub':
    'This file seeks a video by assigning to .currentTime from a scroll position. Seeking a compressed stream stutters on every keyframe and fights the browser\'s own scrolling. Delete the scroll listener and the currentTime writes, and compose <ScrollVideoSection src="/media/<slot>" /> from components/media/ScrollVideoSection instead — it scrubs a pre-rendered frame sequence on a canvas and already handles the sticky track, the poster fallback, frames that have not been generated yet, and reduced motion. If the video is NOT scroll-driven, keep it as a plain <video autoPlay muted loop playsInline> and remove the scroll code.',
  'no-direct-three-import':
    'Do not import three or @react-three/* in page or section code. Compose the ready-made scenes and wrappers exported from components/three/* instead.',
  'no-direct-gsap-import':
    'Do not import gsap directly. The curated components in components/motion/* own every timeline — compose them.',
  'no-direct-motion-import':
    'Do not import motion / framer-motion directly. Use <Reveal>, <RevealGroup> and the other components/motion/* primitives.',
  'no-remote-asset':
    'This build has NO network access, so the request never resolves and the page hangs. Remove the URL and use a local file, a CSS gradient, or an inline SVG / data: URI.',
  'no-environment-preset':
    'preset= makes <Environment> download an HDRI. Drop the preset and light the scene with <Lightformer> children inside <Environment>, exactly like components/three/scenes/GlassBlob.tsx does.',
  'no-remote-loader':
    'This drei helper downloads a model or texture and will hang offline. Build the geometry and materials procedurally instead — see components/three/scenes/* for the pattern.',
  'no-remote-texture':
    'useTexture() is pointed at a remote URL the offline sandbox can never fetch, so the scene suspends forever. Produce the look with material properties or a shader rather than an image (a local file under public/ is fine).',
  'no-next-font-google':
    'next/font/google downloads the font at build time and will hang offline. Use the font stack already configured in app/globals.css.',
};

/**
 * Turn a failed gate into one bounded, LLM-actionable repair instruction:
 * the summary, every violation grouped by file with `line — rule` and the
 * offending source, then the fix for each distinct rule.
 *
 * Returns `''` for a passing gate, so the caller can use it as the "needs a
 * repair turn" signal directly.
 *
 * @example
 * const instruction = formatGateFindings(checkOfflineAssets(files));
 * if (instruction) await runRepairTurn(instruction);
 */
export function formatGateFindings(result: MotionGateResult): string {
  if (result.ok || result.findings.length === 0) return '';

  const shown = result.findings.slice(0, MAX_FORMATTED_FINDINGS);
  const hidden = result.findings.length - shown.length;

  const lines: string[] = [
    result.summary,
    '',
    'Fix EVERY item below by editing the file at the given line. Do not install packages, do not add network calls, and do not silence the check — the build container has no internet access.',
    '',
  ];

  const byFile = new Map<string, MotionGateFinding[]>();
  for (const finding of shown) {
    const bucket = byFile.get(finding.file);
    if (bucket) bucket.push(finding);
    else byFile.set(finding.file, [finding]);
  }

  for (const [file, findings] of byFile) {
    lines.push(`${file}`);
    for (const finding of findings) {
      lines.push(`  line ${finding.line} — ${finding.rule}`);
      lines.push(`    ${finding.snippet}`);
    }
    lines.push('');
  }

  if (hidden > 0) {
    lines.push(`…and ${hidden} more violation(s) of the same rules.`, '');
  }

  lines.push('How to fix each rule:');
  for (const rule of [...new Set(result.findings.map((finding) => finding.rule))]) {
    lines.push(`- ${rule}: ${REPAIR_ADVICE[rule] ?? 'Remove the offending code.'}`);
  }

  return lines.join('\n');
}
