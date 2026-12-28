import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { newToolOutputId } from '../ids/index.js';

export const MAX_LINES = 2000;
export const MAX_BYTES = 50 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type TruncateResult =
  | { content: string; truncated: false }
  | { content: string; truncated: true; outputPath: string };

export interface TruncateOptions {
  maxLines?: number;
  maxBytes?: number;
  direction?: 'head' | 'tail';
}

export interface Limits {
  maxLines: number;
  maxBytes: number;
}

/**
 * Writes oversized tool output to a file in the tool-output dir and returns a preview plus a hint to inspect the
 * file. Head direction keeps the start (generic wrapper), tail keeps the end (bash).
 */
export class OutputTruncator {
  readonly limits: Limits;

  constructor(
    readonly dir: string,
    limits?: Partial<Limits>,
  ) {
    this.limits = { maxLines: limits?.maxLines ?? MAX_LINES, maxBytes: limits?.maxBytes ?? MAX_BYTES };
  }

  /** Persists `text` under a fresh `tool_<id>` name and returns the path. */
  async write(text: string): Promise<string> {
    const file = path.join(this.dir, newToolOutputId());
    await mkdir(this.dir, { recursive: true });
    await writeFile(file, text);
    return file;
  }

  /**
   * @param canRunTasks whether the calling agent may use the task tool (decides which hint text is used).
   */
  async output(text: string, options: TruncateOptions = {}, canRunTasks = false): Promise<TruncateResult> {
    const maxLines = options.maxLines ?? this.limits.maxLines;
    const maxBytes = options.maxBytes ?? this.limits.maxBytes;
    const direction = options.direction ?? 'head';
    const lines = text.split('\n');
    const totalBytes = Buffer.byteLength(text, 'utf-8');

    if (lines.length <= maxLines && totalBytes <= maxBytes) return { content: text, truncated: false };

    const out: string[] = [];
    let bytes = 0;
    let hitBytes = false;

    if (direction === 'head') {
      for (let i = 0; i < lines.length && i < maxLines; i++) {
        const line = lines[i] ?? '';
        const size = Buffer.byteLength(line, 'utf-8') + (i > 0 ? 1 : 0);
        if (bytes + size > maxBytes) {
          hitBytes = true;
          break;
        }
        out.push(line);
        bytes += size;
      }
    } else {
      for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
        const line = lines[i] ?? '';
        const size = Buffer.byteLength(line, 'utf-8') + (out.length > 0 ? 1 : 0);
        if (bytes + size > maxBytes) {
          hitBytes = true;
          break;
        }
        out.unshift(line);
        bytes += size;
      }
    }

    const removed = hitBytes ? totalBytes - bytes : lines.length - out.length;
    const unit = hitBytes ? 'bytes' : 'lines';
    const preview = out.join('\n');
    const file = await this.write(text);

    const hint = canRunTasks
      ? `The tool call succeeded but the output was truncated. Full output saved to: ${file}\nUse the Task tool to have explore agent process this file with Grep and Read (with offset/limit). Do NOT read the full file yourself - delegate to save context.`
      : `The tool call succeeded but the output was truncated. Full output saved to: ${file}\nUse Grep to search the full content or Read with offset/limit to view specific sections.`;

    return {
      content:
        direction === 'head'
          ? `${preview}\n\n...${removed} ${unit} truncated...\n\n${hint}`
          : `...${removed} ${unit} truncated...\n\n${hint}\n\n${preview}`,
      truncated: true,
      outputPath: file,
    };
  }

  /** Removes `tool_*` files older than seven days (by the timestamp inside the id). */
  async cleanup(now: number = Date.now()): Promise<void> {
    const entries = await readdir(this.dir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (!entry.startsWith('tool_')) continue;
      const hex = entry.slice('tool_'.length, 'tool_'.length + 12);
      if (!/^[0-9a-f]{12}$/.test(hex)) continue;
      const stamp = Number(BigInt('0x' + hex) / 0x1000n);
      if (stamp >= now - RETENTION_MS) continue;
      await rm(path.join(this.dir, entry), { force: true }).catch(() => undefined);
    }
  }
}
