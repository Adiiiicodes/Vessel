import { createReadStream } from 'node:fs';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promptText } from '../prompts/index.js';
import type { ToolDeps } from './deps.js';
import { defineParams, defineTool, optNonNegativeInt, str } from './schema.js';
import { assertExternalDirectory } from './support.js';
import type { Metadata, ToolContext, ToolDefinition, ToolMessage, ToolResult } from './types.js';

const DEFAULT_READ_LIMIT = 2000;
const MAX_LINE_LENGTH = 2000;
const MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`;
const MAX_BYTES = 50 * 1024;
const MAX_BYTES_LABEL = `${MAX_BYTES / 1024} KB`;
const SAMPLE_BYTES = 4096;
const SUPPORTED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/**
 * Re-read dedupe. A run that re-reads a file it already holds burns its context window (one generation spent
 * ~76% of it re-reading a 66 KB AGENTS.md six times). The guard is narrow on purpose:
 * - keyed by (session, path, offset, limit): paging through a file with a new offset is never stubbed;
 * - the stored value fingerprints the exact lines returned, so an edited file re-reads in full;
 * - only whole text reads take part (directories, images, PDFs and binaries return earlier);
 * - the first 20 lines are still returned so the model can re-anchor;
 * - the earlier result must still be in context, uncompacted and unchanged (retention check), otherwise the body
 *   is sent again.
 * State is per registry instance (cleared on dispose) and bounded to 512 entries.
 */
const READ_DEDUP_MAX_ENTRIES = 512;
const READ_DEDUP_STUB_LINES = 20;

/**
 * A 3D starter carries a large component and motion library. Without a checkpoint the model can survey it until
 * the host's wall-clock watchdog fires without a single product-code write. After this many completed reads with no
 * product-source write, read returns a checkpoint message instead of content.
 */
export const THREE_D_PREWRITE_READ_LIMIT = 12;
const PRODUCT_SOURCE_PATH = /(?:^|[/\\])(?:app|components|src)(?:[/\\]).*\.(?:[cm]?[jt]sx?|css|html)$/i;
const PATCH_PRODUCT_SOURCE = /\*\*\* (?:Add|Update) File: .*\.(?:[cm]?[jt]sx?|css|html)\s*$/im;

function hasProductSourceWrite(messages: ToolMessage[]): boolean {
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'tool' || part.state?.status !== 'completed') continue;
      const input = (part.state.input ?? {}) as Record<string, unknown>;
      if (part.tool === 'write' || part.tool === 'edit') {
        const filePath = typeof input['filePath'] === 'string' ? input['filePath'] : '';
        if (PRODUCT_SOURCE_PATH.test(filePath)) return true;
      }
      // Phase 3 multi-op tools (flag `tools.multiOp`): the file paths sit in `edits[]` / `files[]`
      if (part.tool === 'multiedit' || part.tool === 'write_files') {
        const rows = input[part.tool === 'multiedit' ? 'edits' : 'files'];
        if (Array.isArray(rows) && rows.some((row) => PRODUCT_SOURCE_PATH.test(String((row as { filePath?: unknown } | null)?.filePath ?? '')))) return true;
      }
      if (part.tool === 'apply_patch') {
        const patch = typeof input['patchText'] === 'string' ? input['patchText'] : '';
        if (PATCH_PRODUCT_SOURCE.test(patch)) return true;
      }
    }
  }
  return false;
}

function completedReadCount(messages: ToolMessage[]): number {
  let count = 0;
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'tool' && part.tool === 'read' && part.state?.status === 'completed') count++;
      // a read_many call spends one read per path
      if (part.type === 'tool' && part.tool === 'read_many' && part.state?.status === 'completed') {
        const paths = (part.state.input as { paths?: unknown } | undefined)?.paths;
        count += Array.isArray(paths) ? paths.length : 1;
      }
    }
  }
  return count;
}

/** Two interleaved FNV-1a passes over the text, prefixed with line and character counts. A change detector only. */
export function readFingerprint(lines: string[]): string {
  let hi = 0x811c9dc5;
  let lo = 0x811c9dc5;
  const text = lines.join('\n');
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    hi = Math.imul(hi ^ c, 0x01000193) >>> 0;
    lo = Math.imul(lo ^ (c + i), 0x01000193) >>> 0;
  }
  return `${lines.length}:${text.length}:${hi.toString(36)}${lo.toString(36)}`;
}

const BINARY_EXTENSIONS = new Set([
  '.zip', '.tar', '.gz', '.exe', '.dll', '.so', '.class', '.jar', '.war', '.7z', '.doc', '.docx', '.xls', '.xlsx',
  '.ppt', '.pptx', '.odt', '.ods', '.odp', '.bin', '.dat', '.obj', '.o', '.a', '.lib', '.wasm', '.pyc', '.pyo',
]);

function isBinaryFile(filepath: string, bytes: Buffer): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(filepath).toLowerCase())) return true;
  if (bytes.length === 0) return false;
  let nonPrintable = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) nonPrintable++;
  }
  return nonPrintable / bytes.length > 0.3;
}

const EXTENSION_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

const startsWith = (bytes: Buffer, prefix: number[], offset = 0): boolean =>
  prefix.every((value, index) => bytes[offset + index] === value);

/** Magic bytes win over the extension. */
function sniffMime(bytes: Buffer, filepath: string): string {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (startsWith(bytes, [0x42, 0x4d])) return 'image/bmp';
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return EXTENSION_MIME[path.extname(filepath).toLowerCase()] ?? 'application/octet-stream';
}

interface LineWindow {
  raw: string[];
  count: number;
  cut: boolean;
  more: boolean;
  offset: number;
}

/** Streams the file as lines (\n, \r\n or \r terminated; a final unterminated line counts). */
async function readWindow(filepath: string, opts: { limit: number; offset: number }): Promise<LineWindow> {
  const start = opts.offset - 1;
  const raw: string[] = [];
  const flags = { bytes: 0, count: 0, cut: false, more: false, done: false };

  // returns false when the consumer wants no more lines
  const onLine = (text: string): boolean => {
    if (flags.done) return false;
    flags.count += 1;
    if (flags.count <= start) return true;
    if (raw.length >= opts.limit) {
      flags.more = true;
      return true;
    }
    const line = text.length > MAX_LINE_LENGTH ? text.substring(0, MAX_LINE_LENGTH) + MAX_LINE_SUFFIX : text;
    const size = Buffer.byteLength(line, 'utf-8') + (raw.length > 0 ? 1 : 0);
    if (flags.bytes + size <= MAX_BYTES) {
      raw.push(line);
      flags.bytes += size;
      return true;
    }
    flags.cut = true;
    flags.more = true;
    flags.done = true;
    return true;
  };

  const stream = createReadStream(filepath, { encoding: 'utf8' });
  let rest = '';
  let stopped = false;
  try {
    for await (const chunk of stream) {
      rest += String(chunk);
      const re = /\r\n|\n|\r/g;
      let from = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(rest)) !== null) {
        // a trailing \r may be the first half of \r\n: wait for the next chunk
        if (match[0] === '\r' && match.index === rest.length - 1) break;
        if (!onLine(rest.slice(from, match.index))) {
          stopped = true;
          break;
        }
        from = match.index + match[0].length;
      }
      rest = rest.slice(from);
      if (stopped) break;
    }
  } finally {
    stream.destroy();
  }
  if (!stopped) {
    if (rest.endsWith('\r')) rest = rest.slice(0, -1);
    if (rest !== '') onLine(rest);
  }
  return { raw, count: flags.count, cut: flags.cut, more: flags.more, offset: opts.offset };
}

async function list(filepath: string): Promise<string[]> {
  const entries = await readdir(filepath, { withFileTypes: true });
  const names = await Promise.all(
    entries.map(async (entry) => {
      if (entry.isDirectory()) return entry.name + '/';
      if (!entry.isSymbolicLink()) return entry.name;
      const target = await stat(path.join(filepath, entry.name)).catch(() => undefined);
      return target?.isDirectory() ? entry.name + '/' : entry.name;
    }),
  );
  return names.sort((a, b) => a.localeCompare(b));
}

async function miss(filepath: string): Promise<never> {
  const dir = path.dirname(filepath);
  const base = path.basename(filepath);
  const items = await readdir(dir)
    .then((all) =>
      all
        .filter((item) => item.toLowerCase().includes(base.toLowerCase()) || base.toLowerCase().includes(item.toLowerCase()))
        .map((item) => path.join(dir, item))
        .slice(0, 3),
    )
    .catch(() => [] as string[]);
  if (items.length > 0) throw new Error(`File not found: ${filepath}\n\nDid you mean one of these?\n${items.join('\n')}`);
  throw new Error(`File not found: ${filepath}`);
}

async function readSample(filepath: string, size: number): Promise<Buffer> {
  if (size === 0) return Buffer.alloc(0);
  const handle = await open(filepath, 'r');
  try {
    const bytes = new Uint8Array(Math.min(SAMPLE_BYTES, size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return Buffer.from(bytes.buffer, 0, bytesRead);
  } finally {
    await handle.close();
  }
}

interface SeenRead {
  fingerprint: string;
  outputFingerprint: string;
  at: number;
  messageID: string;
  callID?: string | undefined;
}

const params = defineParams<{ filePath: string; offset?: number; limit?: number }>({
  filePath: str('The absolute path to the file or directory to read'),
  offset: optNonNegativeInt('The line number to start reading from (1-indexed)'),
  limit: optNonNegativeInt('The maximum number of lines to read (defaults to 2000)'),
});

/** Stateful (dedupe cache): create one per instance and call `reset()` on dispose. */
export interface ReadTool extends ToolDefinition {
  reset(): void;
}

export function createReadTool(deps: ToolDeps): ReadTool {
  const seen = new Map<string, SeenRead>();
  const remember = (key: string, entry: SeenRead): void => {
    // re-inserting moves the key to the end, so eviction drops the least recently READ entry
    seen.delete(key);
    seen.set(key, entry);
    while (seen.size > READ_DEDUP_MAX_ENTRIES) {
      const oldest = seen.keys().next();
      if (oldest.done) break;
      seen.delete(oldest.value);
    }
  };

  const isThreeDBuild = async (ctx: ToolContext): Promise<boolean> => {
    for (const marker of new Set([path.join(ctx.worktree, '.astra-motion'), path.join(ctx.directory, '.astra-motion')])) {
      const value = await readFile(marker, 'utf8').catch(() => undefined);
      if (value?.trim() === '3d') return true;
    }
    return false;
  };

  const tool = defineTool({
    id: 'read',
    description: promptText('tools/read.txt'),
    params,
    async execute(args, ctx): Promise<ToolResult> {
      let filepath = args.filePath;
      if (!path.isAbsolute(filepath)) filepath = path.resolve(ctx.directory, filepath);
      const title = path.relative(ctx.worktree, filepath);

      const info = await stat(filepath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
      });

      await assertExternalDirectory(ctx, filepath, {
        bypass: Boolean(ctx.extra?.bypassCwdCheck),
        kind: info?.isDirectory() ? 'directory' : 'file',
      });

      await ctx.ask({
        permission: 'read',
        patterns: [path.relative(ctx.worktree, filepath)],
        always: ['*'],
        metadata: {},
      });

      if (
        (await isThreeDBuild(ctx)) &&
        !hasProductSourceWrite(ctx.messages) &&
        completedReadCount(ctx.messages) >= THREE_D_PREWRITE_READ_LIMIT
      ) {
        const output = [
          `<path>${filepath}</path>`,
          `<type>${info?.isDirectory() ? 'directory' : 'file'}</type>`,
          '<content>',
          '3D BUILD CHECKPOINT: exploration budget exhausted before the first product-code write.',
          'Stop surveying the starter library. Implement the first vertical slice now: write the custom scene/product component and mount it from the page.',
          'Keep that first pass minimal and runnable. After a write under app/, components/, or src/, source reads resume for bounded polish and verification.',
          'Do not wait for a user response inside this build turn.',
          '</content>',
        ].join('\n');
        return {
          title,
          output,
          metadata: {
            preview: '3D build checkpoint: write the first vertical slice before reading more files.',
            truncated: true,
            loaded: [] as string[],
          },
        };
      }

      if (!info) return miss(filepath);

      if (info.isDirectory()) {
        const items = await list(filepath);
        const limit = args.limit ?? DEFAULT_READ_LIMIT;
        const offset = args.offset || 1;
        const startIndex = offset - 1;
        const sliced = items.slice(startIndex, startIndex + limit);
        const truncated = startIndex + sliced.length < items.length;
        return {
          title,
          output: [
            `<path>${filepath}</path>`,
            `<type>directory</type>`,
            `<entries>`,
            sliced.join('\n'),
            truncated
              ? `\n(Showing ${sliced.length} of ${items.length} entries. Use 'offset' parameter to read beyond entry ${offset + sliced.length})`
              : `\n(${items.length} entries)`,
            `</entries>`,
          ].join('\n'),
          metadata: {
            preview: sliced.slice(0, 20).join('\n'),
            truncated,
            loaded: [] as string[],
            display: { type: 'directory', path: filepath, entries: sliced, offset, totalEntries: items.length, truncated },
          },
        };
      }

      const loaded = await deps.instructions.resolve(ctx.messages, filepath, ctx.messageID);
      const sample = await readSample(filepath, Number(info.size));
      const mime = sniffMime(sample, filepath);
      const isPdf = mime === 'application/pdf';

      if (SUPPORTED_IMAGE_MIMES.has(mime) || isPdf) {
        const bytes = await readFile(filepath);
        const message = isPdf ? 'PDF read successfully' : 'Image read successfully';
        return {
          title,
          output: message,
          metadata: { preview: message, truncated: false, loaded: loaded.map((item) => item.filepath) },
          attachments: [{ type: 'file', mime, url: `data:${mime};base64,${bytes.toString('base64')}` }],
        };
      }

      if (isBinaryFile(filepath, sample)) throw new Error(`Cannot read binary file: ${filepath}`);

      const limit = args.limit ?? DEFAULT_READ_LIMIT;
      const offset = args.offset || 1;
      const file = await readWindow(filepath, { limit, offset });
      if (file.count < file.offset && !(file.count === 0 && file.offset === 1)) {
        throw new Error(`Offset ${file.offset} is out of range for this file (${file.count} lines)`);
      }

      let output = [`<path>${filepath}</path>`, `<type>file</type>`, '<content>\n'].join('\n');
      output += file.raw.map((line, i) => `${i + file.offset}: ${line}`).join('\n');

      const last = file.offset + file.raw.length - 1;
      const next = last + 1;
      const truncated = file.more || file.cut;
      if (file.cut) {
        output += `\n\n(Output capped at ${MAX_BYTES_LABEL}. Showing lines ${file.offset}-${last}. Use offset=${next} to continue.)`;
      } else if (file.more) {
        output += `\n\n(Showing lines ${file.offset}-${last} of ${file.count}. Use offset=${next} to continue.)`;
      } else {
        output += `\n\n(End of file - total ${file.count} lines)`;
      }
      output += '\n</content>';

      const dedupKey = `${ctx.sessionID}\0${filepath}\0${offset}\0${limit}`;
      const fingerprint = readFingerprint(file.raw);
      const previous = seen.get(dedupKey);
      // Same bytes on disk do not mean the model still has the earlier result: compaction and truncation can
      // drop its body, so the earlier tool part must still be present, completed, uncompacted and unchanged.
      const retained =
        previous?.callID !== undefined &&
        previous.callID !== '' &&
        ctx.messages.some(
          (message) =>
            message.info.id === previous.messageID &&
            message.parts.some(
              (part) =>
                part.type === 'tool' &&
                part.callID === previous.callID &&
                part.state?.status === 'completed' &&
                !part.state.time?.compacted &&
                (part.tool === 'read_many'
                  ? // the earlier body sits inside a read_many result: it records one output fingerprint per path
                    ((part.state.metadata?.['fingerprints'] as unknown[] | undefined) ?? []).includes(previous.outputFingerprint)
                  : readFingerprint([part.state.output ?? '']) === previous.outputFingerprint),
            ),
        );
      const omitBody = previous !== undefined && previous.fingerprint === fingerprint && retained;
      if (omitBody) {
        const ago = Math.max(0, ctx.messages.length - previous.at);
        const head = file.raw.slice(0, READ_DEDUP_STUB_LINES);
        output = [
          `<path>${filepath}</path>`,
          `<type>file</type>`,
          '<content>\n',
          head.map((line, i) => `${i + file.offset}: ${line}`).join('\n'),
          '',
          `(file unchanged since your previous read ${ago === 0 ? 'earlier in this turn' : `${ago} steps ago`}; contents omitted — you already have them. ${file.count} lines total.)`,
          '</content>',
        ].join('\n');
      }

      if (loaded.length > 0) {
        output += `\n\n<system-reminder>\n${loaded.map((item) => item.content).join('\n\n')}\n</system-reminder>`;
      }

      if (!omitBody) {
        remember(dedupKey, {
          fingerprint,
          outputFingerprint: readFingerprint([output]),
          at: ctx.messages.length,
          messageID: ctx.messageID,
          callID: ctx.callID,
        });
      }

      const metadata: Metadata = {
        preview: file.raw.slice(0, 20).join('\n'),
        truncated,
        loaded: loaded.map((item) => item.filepath),
        display: {
          type: 'file',
          path: filepath,
          text: file.raw.join('\n'),
          lineStart: file.offset,
          lineEnd: last,
          totalLines: file.count,
          truncated,
        },
      };
      return { title, output, metadata };
    },
  });

  return { ...tool, reset: () => seen.clear() };
}
