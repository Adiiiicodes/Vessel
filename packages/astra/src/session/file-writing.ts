// Live code view (flag `sse.toolInputDeltas`): turns the raw argument text of one streaming `write` / `edit` / `multiedit` /
// `write_files` call into `astra.file.writing` frames (shape and ordering: events/types.ts `FileWritingProps`). Only reads
// what the stream already delivers: nothing here touches the request, the part state machine or the order of other events.
// `feed`/`close` are synchronous; the 40 ms flush timer is the only async part and publishes straight to the bus.
import type { FileWritingProps } from '../events/index.js';
import { JsonStringStream, type JsonPath } from './tool-input-stream.js';

export const FLUSH_MS = 40;
export const MAX_FRAME_CHARS = 8 * 1024;
/** streamed text per entry; past it the entry aborts (`too_large`) and the finished file still arrives through the normal events */
export const MAX_ENTRY_CHARS = 256 * 1024;
/** `oldString` is only context for the edit view: streamed up to here, the rest is dropped (the entry goes on with `newString`) */
export const MAX_OLD_STRING_CHARS = 16 * 1024;
const MAX_PATH_CHARS = 4096;

type Tool = FileWritingProps['tool'];
type Field = NonNullable<FileWritingProps['field']>;
export type FileWritingFrame = Omit<FileWritingProps, 'sessionID' | 'callID' | 'tool' | 'seq'>;

const SHAPES: Record<Tool, { array?: 'files' | 'edits'; op: 'write' | 'edit'; fields: readonly Field[] }> = {
  write: { op: 'write', fields: ['content'] },
  edit: { op: 'edit', fields: ['oldString', 'newString'] },
  multiedit: { array: 'edits', op: 'edit', fields: ['oldString', 'newString'] },
  write_files: { array: 'files', op: 'write', fields: ['content'] },
};

export function liveTool(name: string): Tool | undefined {
  const id = name.toLowerCase();
  return id === 'write' || id === 'edit' || id === 'multiedit' || id === 'write_files' ? id : undefined;
}

/** `.env`, `.env.local`, `prod.env`: nothing about these files is ever streamed. */
export function isEnvPath(file: string): boolean {
  const base = (file.split(/[\\/]/).pop() ?? '').toLowerCase();
  return base.startsWith('.env') || base.endsWith('.env');
}

interface Entry {
  index: number;
  pathBuf: string;
  path?: string;
  started: boolean;
  /** end or abort frame sent */
  done: boolean;
  /** `.env` path or over the cap: no more frames, no buffering */
  dead: boolean;
  /** text that arrived before the path was known */
  held: { field: Field; text: string }[];
  /** chars streamed so far, all fields */
  total: number;
  oldChars: number;
  sent: Partial<Record<Field, number>>;
}

interface Pending {
  entry: Entry;
  field: Field;
  text: string;
}

export class FileWritingTracker {
  private readonly stream = new JsonStringStream();
  private readonly shape: (typeof SHAPES)[Tool];
  private readonly entries = new Map<number, Entry>();
  private pending: Pending[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    tool: Tool,
    private readonly emit: (frame: FileWritingFrame) => void,
  ) {
    this.shape = SHAPES[tool];
  }

  /** Raw argument text of the call, any chunk size. */
  feed(text: string): void {
    if (this.closed || !text) return;
    for (const event of this.stream.push(text)) {
      if (event.type === 'exit') this.onExit(event.path);
      else if (event.type === 'chunk') this.onChunk(event.path, event.text);
      else if (event.type === 'close') this.onClose(event.path);
    }
  }

  /** The call's input ended (or the step did): every started entry whose object did not close is cut. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.flush();
    for (const entry of this.entries.values()) if (entry.started && !entry.done) this.finish(entry, 'abort', 'cut');
  }

  /** index and field of a string path; `undefined` for anything that is not one of this tool's entry fields */
  private locate(path: JsonPath): { index: number; field: string } | undefined {
    const { array } = this.shape;
    if (!array) return path.length === 1 && typeof path[0] === 'string' ? { index: 0, field: path[0] } : undefined;
    return path.length === 3 && path[0] === array && typeof path[1] === 'number' && typeof path[2] === 'string' ? { index: path[1], field: path[2] } : undefined;
  }

  private entry(index: number): Entry {
    let entry = this.entries.get(index);
    if (!entry) {
      entry = { index, pathBuf: '', started: false, done: false, dead: false, held: [], total: 0, oldChars: 0, sent: {} };
      this.entries.set(index, entry);
    }
    return entry;
  }

  private onChunk(path: JsonPath, text: string): void {
    const at = this.locate(path);
    if (!at) return;
    const entry = this.entry(at.index);
    if (entry.dead || entry.done) return;
    if (at.field === 'filePath') {
      if (entry.pathBuf.length < MAX_PATH_CHARS) entry.pathBuf += text;
      return;
    }
    if (!(this.shape.fields as readonly string[]).includes(at.field)) return;
    const field = at.field as Field;
    let take = text;
    if (field === 'oldString') {
      take = text.slice(0, Math.max(0, MAX_OLD_STRING_CHARS - entry.oldChars));
      entry.oldChars += take.length;
    }
    const room = MAX_ENTRY_CHARS - entry.total;
    if (take.length > room) {
      take = take.slice(0, room);
      this.add(entry, field, take);
      entry.total = MAX_ENTRY_CHARS;
      this.flush();
      if (entry.started) this.finish(entry, 'abort', 'too_large');
      entry.dead = true;
      entry.held = [];
      return;
    }
    entry.total += take.length;
    if (take) this.add(entry, field, take);
  }

  /** a string value closed: only the path matters (the text fields are ended by their object) */
  private onClose(path: JsonPath): void {
    const at = this.locate(path);
    if (!at || at.field !== 'filePath') return;
    const entry = this.entry(at.index);
    if (entry.dead || entry.done || entry.started) return;
    if (isEnvPath(entry.pathBuf)) {
      entry.dead = true;
      entry.held = [];
      return;
    }
    entry.path = entry.pathBuf;
    entry.started = true;
    this.flush();
    this.emit({ index: entry.index, phase: 'start', path: entry.path, op: this.shape.op });
    for (const h of entry.held) this.add(entry, h.field, h.text);
    entry.held = [];
    this.flush();
  }

  private onExit(path: JsonPath): void {
    const { array } = this.shape;
    const index = array ? (path.length === 2 && path[0] === array && typeof path[1] === 'number' ? path[1] : undefined) : path.length === 0 ? 0 : undefined;
    if (index === undefined) return;
    const entry = this.entries.get(index);
    if (!entry || entry.done) return;
    if (entry.started) this.finish(entry, 'end');
    else entry.done = true; // closed without a usable path: nothing was ever announced
  }

  /** Queue decoded text: held until the path is known, else coalesced for the next flush. */
  private add(entry: Entry, field: Field, text: string): void {
    if (!entry.started) {
      const last = entry.held[entry.held.length - 1];
      if (last && last.field === field) last.text += text;
      else entry.held.push({ field, text });
      return;
    }
    const last = this.pending[this.pending.length - 1];
    if (last && last.entry === entry && last.field === field) last.text += text;
    else this.pending.push({ entry, field, text });
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, FLUSH_MS);
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const batch = this.pending;
    this.pending = [];
    for (const { entry, field, text } of batch) {
      if (entry.dead || entry.done) continue;
      for (let at = 0; at < text.length; ) {
        let end = Math.min(text.length, at + MAX_FRAME_CHARS);
        const lastCode = text.charCodeAt(end - 1);
        if (end < text.length && lastCode >= 0xd800 && lastCode <= 0xdbff) end--; // never cut a surrogate pair
        const offset = entry.sent[field] ?? 0;
        this.emit({ index: entry.index, phase: 'delta', field, offset, text: text.slice(at, end) });
        entry.sent[field] = offset + (end - at);
        at = end;
      }
    }
  }

  private finish(entry: Entry, phase: 'end' | 'abort', reason?: 'too_large' | 'cut'): void {
    this.flush();
    entry.done = true;
    this.emit({ index: entry.index, phase, ...(reason ? { reason } : {}) });
  }
}
