import { splitBom } from './support.js';

/**
 * The apply_patch format:
 *
 *   *** Begin Patch
 *   *** Add File: path          (every following line starts with "+")
 *   *** Delete File: path
 *   *** Update File: path       (optionally followed by "*** Move to: new/path")
 *   @@ optional context line    (one or more chunks of " ", "-" and "+" lines)
 *   *** End Patch
 */

export interface UpdateFileChunk {
  oldLines: string[];
  newLines: string[];
  changeContext?: string;
  isEndOfFile?: boolean;
}

export type Hunk =
  | { type: 'add'; path: string; contents: string }
  | { type: 'delete'; path: string }
  | { type: 'update'; path: string; movePath?: string; chunks: UpdateFileChunk[] };

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';

function header(lines: string[], index: number): { filePath: string; movePath?: string; next: number } | undefined {
  const line = lines[index] ?? '';
  for (const prefix of ['*** Add File:', '*** Delete File:']) {
    if (line.startsWith(prefix)) {
      const filePath = line.slice(prefix.length).trim();
      return filePath ? { filePath, next: index + 1 } : undefined;
    }
  }
  if (line.startsWith('*** Update File:')) {
    const filePath = line.slice('*** Update File:'.length).trim();
    let next = index + 1;
    let movePath: string | undefined;
    const following = lines[next];
    if (following !== undefined && following.startsWith('*** Move to:')) {
      movePath = following.slice('*** Move to:'.length).trim();
      next++;
    }
    if (!filePath) return undefined;
    return movePath === undefined ? { filePath, next } : { filePath, movePath, next };
  }
  return undefined;
}

function parseChunks(lines: string[], start: number): { chunks: UpdateFileChunk[]; next: number } {
  const chunks: UpdateFileChunk[] = [];
  let i = start;
  while (i < lines.length && !(lines[i] ?? '').startsWith('***')) {
    const line = lines[i] ?? '';
    if (!line.startsWith('@@')) {
      i++;
      continue;
    }
    const context = line.substring(2).trim();
    i++;
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let isEndOfFile = false;
    while (i < lines.length && !(lines[i] ?? '').startsWith('@@') && !(lines[i] ?? '').startsWith('***')) {
      const change = lines[i] ?? '';
      if (change === '*** End of File') {
        isEndOfFile = true;
        i++;
        break;
      }
      if (change.startsWith(' ')) {
        oldLines.push(change.substring(1));
        newLines.push(change.substring(1));
      } else if (change.startsWith('-')) {
        oldLines.push(change.substring(1));
      } else if (change.startsWith('+')) {
        newLines.push(change.substring(1));
      }
      i++;
    }
    const chunk: UpdateFileChunk = { oldLines, newLines };
    if (context) chunk.changeContext = context;
    if (isEndOfFile) chunk.isEndOfFile = true;
    chunks.push(chunk);
  }
  return { chunks, next: i };
}

function parseAddContent(lines: string[], start: number): { content: string; next: number } {
  let content = '';
  let i = start;
  while (i < lines.length && !(lines[i] ?? '').startsWith('***')) {
    const line = lines[i] ?? '';
    if (line.startsWith('+')) content += line.substring(1) + '\n';
    i++;
  }
  if (content.endsWith('\n')) content = content.slice(0, -1);
  return { content, next: i };
}

/** `cat <<'EOF' ... EOF` wrappers (models sometimes paste the shell form) are unwrapped. */
function stripHeredoc(input: string): string {
  const match = /^(?:cat\s+)?<<['"]?(\w+)['"]?\s*\n([\s\S]*?)\n\1\s*$/.exec(input);
  return match?.[2] ?? input;
}

export function parsePatch(patchText: string): { hunks: Hunk[] } {
  const lines = stripHeredoc(patchText.trim()).split('\n');
  const hunks: Hunk[] = [];

  const beginIdx = lines.findIndex((line) => line.trim() === BEGIN);
  const endIdx = lines.findIndex((line) => line.trim() === END);
  if (beginIdx === -1 || endIdx === -1 || beginIdx >= endIdx) {
    throw new Error('Invalid patch format: missing Begin/End markers');
  }

  let i = beginIdx + 1;
  while (i < endIdx) {
    const head = header(lines, i);
    if (!head) {
      i++;
      continue;
    }
    const line = lines[i] ?? '';
    if (line.startsWith('*** Add File:')) {
      const { content, next } = parseAddContent(lines, head.next);
      hunks.push({ type: 'add', path: head.filePath, contents: content });
      i = next;
    } else if (line.startsWith('*** Delete File:')) {
      hunks.push({ type: 'delete', path: head.filePath });
      i = head.next;
    } else if (line.startsWith('*** Update File:')) {
      const { chunks, next } = parseChunks(lines, head.next);
      hunks.push(
        head.movePath === undefined
          ? { type: 'update', path: head.filePath, chunks }
          : { type: 'update', path: head.filePath, movePath: head.movePath, chunks },
      );
      i = next;
    } else {
      i++;
    }
  }
  return { hunks };
}

function normalizeUnicode(text: string): string {
  return text
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/…/g, '...')
    .replace(new RegExp(String.fromCharCode(0xa0), "g"), " ");
}

type Compare = (a: string, b: string) => boolean;

function tryMatch(lines: string[], pattern: string[], startIndex: number, compare: Compare, eof: boolean): number {
  const matchesAt = (at: number): boolean => pattern.every((p, j) => compare(lines[at + j] ?? '', p));
  if (eof) {
    const fromEnd = lines.length - pattern.length;
    if (fromEnd >= startIndex && matchesAt(fromEnd)) return fromEnd;
  }
  for (let i = startIndex; i <= lines.length - pattern.length; i++) {
    if (matchesAt(i)) return i;
  }
  return -1;
}

/** Four passes, each looser than the last: exact, trailing whitespace ignored, trimmed, unicode punctuation folded. */
function seekSequence(lines: string[], pattern: string[], startIndex: number, eof = false): number {
  if (pattern.length === 0) return -1;
  const passes: Compare[] = [
    (a, b) => a === b,
    (a, b) => a.trimEnd() === b.trimEnd(),
    (a, b) => a.trim() === b.trim(),
    (a, b) => normalizeUnicode(a.trim()) === normalizeUnicode(b.trim()),
  ];
  for (const compare of passes) {
    const found = tryMatch(lines, pattern, startIndex, compare, eof);
    if (found !== -1) return found;
  }
  return -1;
}

function computeReplacements(
  originalLines: string[],
  filePath: string,
  chunks: UpdateFileChunk[],
): Array<[number, number, string[]]> {
  const replacements: Array<[number, number, string[]]> = [];
  let lineIndex = 0;

  for (const chunk of chunks) {
    if (chunk.changeContext) {
      const contextIdx = seekSequence(originalLines, [chunk.changeContext], lineIndex);
      if (contextIdx === -1) throw new Error(`Failed to find context '${chunk.changeContext}' in ${filePath}`);
      lineIndex = contextIdx + 1;
    }

    // pure addition: append at the end of the file
    if (chunk.oldLines.length === 0) {
      const insertionIdx =
        originalLines.length > 0 && originalLines[originalLines.length - 1] === ''
          ? originalLines.length - 1
          : originalLines.length;
      replacements.push([insertionIdx, 0, chunk.newLines]);
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);

    // a trailing blank line in the chunk often is not in the file: retry without it
    if (found === -1 && pattern.length > 0 && pattern[pattern.length - 1] === '') {
      pattern = pattern.slice(0, -1);
      if (newSlice.length > 0 && newSlice[newSlice.length - 1] === '') newSlice = newSlice.slice(0, -1);
      found = seekSequence(originalLines, pattern, lineIndex, chunk.isEndOfFile);
    }

    if (found === -1) throw new Error(`Failed to find expected lines in ${filePath}:\n${chunk.oldLines.join('\n')}`);
    replacements.push([found, pattern.length, newSlice]);
    lineIndex = found + pattern.length;
  }

  replacements.sort((a, b) => a[0] - b[0]);
  return replacements;
}

/** Applies the chunks to `originalText` and returns the new content (always newline-terminated) and BOM state. */
export function deriveNewContents(
  filePath: string,
  chunks: UpdateFileChunk[],
  originalText: string,
): { content: string; bom: boolean } {
  const original = splitBom(originalText);
  const originalLines = original.text.split('\n');
  if (originalLines.length > 0 && originalLines[originalLines.length - 1] === '') originalLines.pop();

  const result = [...originalLines];
  const replacements = computeReplacements(originalLines, filePath, chunks);
  // bottom-up so earlier indexes stay valid
  for (let i = replacements.length - 1; i >= 0; i--) {
    const entry = replacements[i];
    if (!entry) continue;
    result.splice(entry[0], entry[1], ...entry[2]);
  }
  if (result.length === 0 || result[result.length - 1] !== '') result.push('');

  const next = splitBom(result.join('\n'));
  return { content: next.text, bom: original.bom || next.bom };
}
