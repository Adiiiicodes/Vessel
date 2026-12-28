import { PermissionDeniedError } from '../../permission/errors.js';
import { readFingerprint } from '../read.js';
import { defineParams, defineTool, objectArray, optNonNegativeInt, str } from '../schema.js';
import type { ToolAttachment, ToolDefinition } from '../types.js';

export const MAX_READ_PATHS = 20;
/** Once this much has been returned the remaining paths are not read; the model asks for them in the next call. */
export const MAX_READ_MANY_BYTES = 100 * 1024;

const params = defineParams<{ paths: { filePath: string; offset?: number; limit?: number }[] }>({
  paths: objectArray(
    {
      filePath: str('Absolute path of the file or directory'),
      offset: optNonNegativeInt('First line to return, counting from 1'),
      limit: optNonNegativeInt('Maximum lines to return (default 2000)'),
    },
    'The files or directories to read.',
  ),
});

const DESCRIPTION = [
  'Read several files or directories in one call. Use it instead of separate read calls whenever you know more than one path you need.',
  'Each entry behaves exactly like the read tool (line numbers, offset and limit, directory listings, images) and appears in the result under its own header, in the order given. A path that cannot be read reports its error and the others still return.',
  `Limits: ${MAX_READ_PATHS} paths per call and about ${MAX_READ_MANY_BYTES / 1024} KB of output; paths left unread are named so you can request them next.`,
].join('\n');

/** `read` is the registry's own read tool (dedupe, nested instructions and the 3D checkpoint stay shared), bound by `attach`. */
export function createReadManyTool(): ToolDefinition {
  let read: ToolDefinition | undefined;
  const tool = defineTool({
    id: 'read_many',
    description: DESCRIPTION,
    params,
    async execute(args, ctx) {
      if (!read) throw new Error('read_many is not attached to the read tool');
      const { paths } = args;
      if (paths.length === 0) throw new Error('paths is empty: give at least one path.');
      if (paths.length > MAX_READ_PATHS) throw new Error(`Too many paths (${paths.length}, the limit is ${MAX_READ_PATHS}): split the batch into several calls.`);

      const blocks: string[] = [];
      const fingerprints: string[] = [];
      const attachments: ToolAttachment[] = [];
      const loaded: string[] = [];
      const unread: string[] = [];
      let bytes = 0;
      let failed = 0;
      for (const [i, entry] of paths.entries()) {
        const header = `--- file ${i + 1} of ${paths.length} ---`;
        if (bytes >= MAX_READ_MANY_BYTES) {
          unread.push(entry.filePath);
          continue;
        }
        try {
          const result = await read.run({ filePath: entry.filePath, ...(entry.offset === undefined ? {} : { offset: entry.offset }), ...(entry.limit === undefined ? {} : { limit: entry.limit }) }, ctx);
          blocks.push(`${header}\n${result.output}`);
          fingerprints.push(readFingerprint([result.output]));
          attachments.push(...(result.attachments ?? []));
          loaded.push(...(Array.isArray(result.metadata['loaded']) ? (result.metadata['loaded'] as string[]) : []));
          bytes += Buffer.byteLength(result.output);
        } catch (error) {
          // a rule that denies the path is reported for that path only; a user's reject, an abort or anything else ends the call like read would
          if (!(error instanceof PermissionDeniedError)) throw error;
          failed++;
          blocks.push(`${header}\n<path>${entry.filePath}</path>\n<error>${error.message}</error>`);
        }
      }
      if (unread.length > 0) blocks.push(`--- not read (output limit reached) ---\n${unread.join('\n')}\nCall read_many again with these paths.`);
      return {
        title: `${paths.length} paths`,
        output: blocks.join('\n\n'),
        // `truncated` is set so the registry's generic head-cut never drops the trailing files; `fingerprints` lets `read` recognise an unchanged re-read
        metadata: { preview: `${paths.length - unread.length - failed} of ${paths.length} paths read`, truncated: unread.length > 0, loaded, fingerprints },
        ...(attachments.length > 0 ? { attachments } : {}),
      };
    },
  });
  return {
    ...tool,
    attach(builtin) {
      read = builtin.get('read');
    },
  };
}
