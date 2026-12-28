// Incremental JSON tokenizer for streamed tool-call arguments (flag `sse.toolInputDeltas`). Fed raw text chunks of any size
// it yields the DECODED text of every string VALUE as it is produced, keyed by its path (`['files', 1, 'content']`), plus
// an `exit` event when an object/array closes. It never parses partial JSON: a state machine over the characters.
// Handles escapes (`\n \" \\ \/ \b \f \r \t \uXXXX`) split at any chunk boundary, withholds a trailing high surrogate until
// its pair arrives (so a frame never ends inside an emoji), skips numbers/bools/null, and tolerates DeepSeek's
// `{"a": 1, "b": "x"}` spacing and truncated or slightly malformed input (best effort, never throws).

export type JsonPath = (string | number)[];

export type JsonStrEvent =
  | { type: 'open'; path: JsonPath }
  | { type: 'chunk'; path: JsonPath; text: string }
  | { type: 'close'; path: JsonPath }
  | { type: 'exit'; path: JsonPath };

interface Frame {
  arr: boolean;
  key: string;
  idx: number;
  /** obj: key | colon | value | comma; arr: value | comma */
  state: 'key' | 'colon' | 'value' | 'comma';
}

const KEY_CAP = 256;
const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const SIMPLE: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };

export class JsonStringStream {
  private readonly stack: Frame[] = [];
  private mode: 'ready' | 'str' | 'scalar' = 'ready';
  private isKey = false;
  private esc: 0 | 1 | 2 = 0;
  private hex = '';
  private held = '';
  private keyBuf = '';
  private valuePath: JsonPath = [];

  private pathOf(frames: Frame[]): JsonPath {
    return frames.map((f) => (f.arr ? f.idx : f.key));
  }

  push(input: string): JsonStrEvent[] {
    const events: JsonStrEvent[] = [];
    let i = 0;
    while (i < input.length) {
      if (this.mode === 'str') {
        i = this.readString(input, i, events);
        continue;
      }
      const c = input[i] as string;
      if (this.mode === 'scalar') {
        if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\r' || c === '\n') {
          this.mode = 'ready';
          this.afterValue();
        } else i++;
        continue;
      }
      i++;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') continue;
      this.step(c, events);
    }
    return events;
  }

  private top(): Frame | undefined {
    return this.stack[this.stack.length - 1];
  }

  private afterValue(): void {
    const top = this.top();
    if (top) top.state = 'comma';
  }

  private beginValue(c: string): void {
    if (c === '{') this.stack.push({ arr: false, key: '', idx: 0, state: 'key' });
    else if (c === '[') this.stack.push({ arr: true, key: '', idx: 0, state: 'value' });
    else if (c === '"') this.startString(false);
    else if (c !== ',' && c !== '}' && c !== ']' && c !== ':') this.mode = 'scalar';
  }

  private closeContainer(events: JsonStrEvent[]): void {
    this.stack.pop();
    events.push({ type: 'exit', path: this.pathOf(this.stack) });
    this.afterValue();
  }

  private startString(isKey: boolean): void {
    this.mode = 'str';
    this.isKey = isKey;
    this.esc = 0;
    this.hex = '';
    this.held = '';
    this.keyBuf = '';
  }

  /** One structural character in mode `ready`. */
  private step(c: string, events: JsonStrEvent[]): void {
    const top = this.top();
    if (!top) {
      if (c === '"') {
        this.startString(false);
        this.valuePath = [];
        events.push({ type: 'open', path: [] });
      } else if (c === '{' || c === '[') this.beginValue(c);
      return;
    }
    if (!top.arr) {
      if (top.state === 'key') {
        if (c === '"') this.startString(true);
        else if (c === '}') this.closeContainer(events);
      } else if (top.state === 'colon') {
        if (c === ':') top.state = 'value';
      } else if (top.state === 'value') this.beginValueIn(c, events);
      else if (c === ',') top.state = 'key';
      else if (c === '}') this.closeContainer(events);
      return;
    }
    if (top.state === 'value') {
      if (c === ']') this.closeContainer(events);
      else this.beginValueIn(c, events);
    } else if (c === ',') {
      top.idx++;
      top.state = 'value';
    } else if (c === ']') this.closeContainer(events);
  }

  private beginValueIn(c: string, events: JsonStrEvent[]): void {
    this.beginValue(c);
    if (this.mode === 'str') {
      this.valuePath = this.pathOf(this.stack);
      events.push({ type: 'open', path: this.valuePath });
    }
  }

  /** Reads string characters from `start`; returns the next index. */
  private readString(s: string, start: number, events: JsonStrEvent[]): number {
    let out = '';
    let i = start;
    let closed = false;
    while (i < s.length && !closed) {
      if (this.esc === 0) {
        let j = i;
        while (j < s.length && s[j] !== '"' && s[j] !== '\\') j++;
        out += s.slice(i, j);
        i = j;
        if (i >= s.length) break;
        if (s[i++] === '"') closed = true;
        else this.esc = 1;
        continue;
      }
      const c = s[i++] as string;
      if (this.esc === 1) {
        if (c === 'u') {
          this.esc = 2;
          this.hex = '';
        } else {
          out += SIMPLE[c] ?? c;
          this.esc = 0;
        }
      } else {
        this.hex += c;
        if (this.hex.length === 4) {
          const code = parseInt(this.hex, 16);
          if (!Number.isNaN(code)) out += String.fromCharCode(code);
          this.esc = 0;
        }
      }
    }
    let text = this.held + out;
    this.held = '';
    if (!closed && text && isHigh(text.charCodeAt(text.length - 1))) {
      this.held = text.slice(-1);
      text = text.slice(0, -1);
    }
    if (this.isKey) {
      if (this.keyBuf.length < KEY_CAP) this.keyBuf += text;
    } else if (text) events.push({ type: 'chunk', path: this.valuePath, text });
    if (closed) {
      this.mode = 'ready';
      const top = this.top();
      if (this.isKey) {
        if (top) {
          top.key = this.keyBuf;
          top.state = 'colon';
        }
      } else {
        events.push({ type: 'close', path: this.valuePath });
        this.afterValue();
      }
    }
    return i;
  }
}
