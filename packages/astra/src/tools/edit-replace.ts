/**
 * The fuzzy matching chain behind the edit tool. Each replacer proposes candidate substrings of the file that
 * should be treated as `oldString`; the first candidate that is unique (or any candidate for replaceAll) wins.
 * The order and thresholds are behavioural contract: models were tuned against them.
 */

export type Replacer = (content: string, find: string) => Generator<string, void, unknown>;

const BLOCK_ANCHOR_THRESHOLD = 0.65;

/** Plain two-row Levenshtein distance. */
function levenshtein(a: string, b: string): number {
  if (a === '' || b === '') return Math.max(a.length, b.length);
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    prev = row;
  }
  return prev[b.length] ?? 0;
}

/** Offset of the start of line `lineIndex` in text that was split on "\n". */
function lineStart(lines: string[], lineIndex: number): number {
  let offset = 0;
  for (let k = 0; k < lineIndex; k++) offset += (lines[k] ?? '').length + 1;
  return offset;
}

/** The substring covering lines [from, to] inclusive. */
function spanOfLines(content: string, lines: string[], from: number, to: number): string {
  const start = lineStart(lines, from);
  let end = start;
  for (let k = from; k <= to; k++) {
    end += (lines[k] ?? '').length;
    if (k < to) end += 1;
  }
  return content.substring(start, end);
}

export const simpleReplacer: Replacer = function* (_content, find) {
  yield find;
};

/** Whole lines that are equal once each line is trimmed. */
export const lineTrimmedReplacer: Replacer = function* (content, find) {
  const lines = content.split('\n');
  const search = find.split('\n');
  if (search[search.length - 1] === '') search.pop();

  for (let i = 0; i <= lines.length - search.length; i++) {
    let matches = true;
    for (let j = 0; j < search.length; j++) {
      if ((lines[i + j] ?? '').trim() !== (search[j] ?? '').trim()) {
        matches = false;
        break;
      }
    }
    if (matches) yield spanOfLines(content, lines, i, i + search.length - 1);
  }
};

/** Mean similarity of the middle lines (anchors excluded); 1 when there is nothing to compare. */
function middleSimilarity(lines: string[], start: number, end: number, search: string[]): number {
  const blockSize = end - start + 1;
  const toCheck = Math.min(search.length - 2, blockSize - 2);
  if (toCheck <= 0) return 1;
  let total = 0;
  for (let j = 1; j < search.length - 1 && j < blockSize - 1; j++) {
    const original = (lines[start + j] ?? '').trim();
    const wanted = (search[j] ?? '').trim();
    const maxLen = Math.max(original.length, wanted.length);
    if (maxLen === 0) continue;
    total += 1 - levenshtein(original, wanted) / maxLen;
  }
  return total / toCheck;
}

/** First and last lines (trimmed) anchor a block of 3+ lines; the middle must be similar enough. */
export const blockAnchorReplacer: Replacer = function* (content, find) {
  const lines = content.split('\n');
  const search = find.split('\n');
  if (search.length < 3) return;
  if (search[search.length - 1] === '') search.pop();

  const first = (search[0] ?? '').trim();
  const last = (search[search.length - 1] ?? '').trim();
  const size = search.length;
  const maxDelta = Math.max(1, Math.floor(size * 0.25));

  const candidates: { start: number; end: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? '').trim() !== first) continue;
    for (let j = i + 2; j < lines.length; j++) {
      if ((lines[j] ?? '').trim() === last) {
        if (Math.abs(j - i + 1 - size) <= maxDelta) candidates.push({ start: i, end: j });
        break; // only the first closing anchor counts
      }
    }
  }
  if (candidates.length === 0) return;

  let best = candidates[0];
  let bestSimilarity = -1;
  for (const candidate of candidates) {
    const similarity = middleSimilarity(lines, candidate.start, candidate.end, search);
    if (similarity > bestSimilarity) {
      bestSimilarity = similarity;
      best = candidate;
    }
  }
  if (best && bestSimilarity >= BLOCK_ANCHOR_THRESHOLD) yield spanOfLines(content, lines, best.start, best.end);
};

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

export const whitespaceNormalizedReplacer: Replacer = function* (content, find) {
  const normalizedFind = collapse(find);
  const lines = content.split('\n');

  for (const line of lines) {
    if (collapse(line) === normalizedFind) {
      yield line;
      continue;
    }
    if (collapse(line).includes(normalizedFind)) {
      // locate the real substring: the words of `find` separated by any whitespace
      const words = find.trim().split(/\s+/);
      if (words.length > 0) {
        const pattern = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
        try {
          const match = line.match(new RegExp(pattern));
          if (match) yield match[0];
        } catch {
          // invalid pattern: skip this line
        }
      }
    }
  }

  const findLines = find.split('\n');
  if (findLines.length > 1) {
    for (let i = 0; i <= lines.length - findLines.length; i++) {
      const block = lines.slice(i, i + findLines.length).join('\n');
      if (collapse(block) === normalizedFind) yield block;
    }
  }
};

function stripCommonIndent(text: string): string {
  const lines = text.split('\n');
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return text;
  const indent = Math.min(...nonEmpty.map((line) => /^(\s*)/.exec(line)?.[1]?.length ?? 0));
  return lines.map((line) => (line.trim().length === 0 ? line : line.slice(indent))).join('\n');
}

export const indentationFlexibleReplacer: Replacer = function* (content, find) {
  const normalizedFind = stripCommonIndent(find);
  const lines = content.split('\n');
  const findLines = find.split('\n');
  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join('\n');
    if (stripCommonIndent(block) === normalizedFind) yield block;
  }
};

function unescapeText(text: string): string {
  return text.replace(/\\(n|t|r|'|"|`|\\|\n|\$)/g, (match: string, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n';
      case 't':
        return '\t';
      case 'r':
        return '\r';
      case "'":
        return "'";
      case '"':
        return '"';
      case '`':
        return '`';
      case '\\':
        return '\\';
      case '\n':
        return '\n';
      case '$':
        return '$';
      default:
        return match;
    }
  });
}

export const escapeNormalizedReplacer: Replacer = function* (content, find) {
  const unescapedFind = unescapeText(find);
  if (content.includes(unescapedFind)) yield unescapedFind;

  const lines = content.split('\n');
  const findLines = unescapedFind.split('\n');
  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join('\n');
    if (unescapeText(block) === unescapedFind) yield block;
  }
};

/** Every exact occurrence (what replaceAll needs). */
export const multiOccurrenceReplacer: Replacer = function* (content, find) {
  let from = 0;
  for (;;) {
    const index = content.indexOf(find, from);
    if (index === -1) break;
    yield find;
    from = index + find.length;
  }
};

export const trimmedBoundaryReplacer: Replacer = function* (content, find) {
  const trimmed = find.trim();
  if (trimmed === find) return; // nothing to gain
  if (content.includes(trimmed)) yield trimmed;

  const lines = content.split('\n');
  const findLines = find.split('\n');
  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join('\n');
    if (block.trim() === trimmed) yield block;
  }
};

/** Anchors by first/last line like the block replacer, but needs the same line count and 50% equal middle lines. */
export const contextAwareReplacer: Replacer = function* (content, find) {
  const findLines = find.split('\n');
  if (findLines.length < 3) return;
  if (findLines[findLines.length - 1] === '') findLines.pop();

  const lines = content.split('\n');
  const first = (findLines[0] ?? '').trim();
  const last = (findLines[findLines.length - 1] ?? '').trim();

  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? '').trim() !== first) continue;
    for (let j = i + 2; j < lines.length; j++) {
      if ((lines[j] ?? '').trim() !== last) continue;
      const block = lines.slice(i, j + 1);
      if (block.length === findLines.length) {
        let matching = 0;
        let total = 0;
        for (let k = 1; k < block.length - 1; k++) {
          const a = (block[k] ?? '').trim();
          const b = (findLines[k] ?? '').trim();
          if (a.length > 0 || b.length > 0) {
            total++;
            if (a === b) matching++;
          }
        }
        if (total === 0 || matching / total >= 0.5) {
          yield block.join('\n');
          break;
        }
      }
      break;
    }
  }
};

export const REPLACERS: Replacer[] = [
  simpleReplacer,
  lineTrimmedReplacer,
  blockAnchorReplacer,
  whitespaceNormalizedReplacer,
  indentationFlexibleReplacer,
  escapeNormalizedReplacer,
  trimmedBoundaryReplacer,
  contextAwareReplacer,
  multiOccurrenceReplacer,
];

/** A fuzzy match far larger than what the model asked for is almost certainly the wrong block. */
export function isDisproportionateMatch(search: string, oldString: string): boolean {
  const oldLines = oldString.split('\n').length;
  const searchLines = search.split('\n').length;
  if (searchLines >= Math.max(oldLines + 3, oldLines * 2)) return true;
  if (oldLines === 1) return false;
  return search.trim().length > Math.max(oldString.trim().length + 500, oldString.trim().length * 4);
}

/**
 * Replaces `oldString` in `content`. With `replaceAll` the replacement text goes through String.replaceAll, so
 * `$&`, `$1` and `$$` in `newString` are interpreted; the single-replacement path splices literally.
 */
export function replace(content: string, oldString: string, newString: string, replaceAll = false): string {
  if (oldString === newString) throw new Error('No changes to apply: oldString and newString are identical.');
  if (oldString === '') {
    throw new Error(
      'oldString cannot be empty when editing an existing file. Provide the exact text to replace, or use write for an intentional full-file replacement.',
    );
  }

  let notFound = true;
  for (const replacer of REPLACERS) {
    for (const search of replacer(content, oldString)) {
      const index = content.indexOf(search);
      if (index === -1) continue;
      notFound = false;
      if (isDisproportionateMatch(search, oldString)) {
        throw new Error(
          'Refusing replacement because the matched span is much larger than oldString. Re-read the file and provide the full exact oldString for the intended replacement.',
        );
      }
      if (replaceAll) return content.replaceAll(search, newString);
      if (index !== content.lastIndexOf(search)) continue; // ambiguous: try the next candidate / replacer
      return content.substring(0, index) + newString + content.substring(index + search.length);
    }
  }

  if (notFound) {
    throw new Error(
      'Could not find oldString in the file. It must match exactly, including whitespace, indentation, and line endings.',
    );
  }
  throw new Error('Found multiple matches for oldString. Provide more surrounding context to make the match unique.');
}
