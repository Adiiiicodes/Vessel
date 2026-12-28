// Pure helpers that turn numbers, ids and tool arguments into the short human text of the stderr stream.

export const tok = (n: number): string => (n < 1000 ? String(Math.round(n)) : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(2)}M`);
export const dur = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
};
export const usd = (n: number): string => `$${n >= 1 ? n.toFixed(2) : n.toFixed(4)}`;
export const pct = (part: number, whole: number): string => `${whole > 0 ? Math.round((part / whole) * 100) : 0}%`;

/** `ses_ab12`: ids put a descending timestamp first, so the readable short form is the RANDOM tail. */
export const shortId = (id: string): string => {
  const at = id.indexOf('_');
  return at > 0 ? `${id.slice(0, at)}_${id.slice(-4)}` : id.slice(-8);
};

export const oneLine = (text: string, max = 120): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const rel = (path: string): string => path.replace(/^\/+/, '');
const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const lines = (value: unknown): number => (typeof value === 'string' && value !== '' ? value.split('\n').length : 0);

/** Short summary of a tool call's arguments (paths, command head, sizes). The redactor still runs over the result. */
export function toolArgs(tool: string, input: Record<string, unknown>, exit?: number | null): string {
  const file = str(input['filePath']) ?? str(input['path']);
  switch (tool) {
    case 'write':
      return `${file ? rel(file) : '?'} (+${lines(input['content'])} lines)`;
    case 'edit':
      return `${file ? rel(file) : '?'} (-${lines(input['oldString'])} +${lines(input['newString'])} lines)`;
    case 'read':
      return `${file ? rel(file) : '?'}${typeof input['offset'] === 'number' ? ` @${String(input['offset'])}` : ''}`;
    case 'bash':
      return `"${oneLine(str(input['command']) ?? '', 120)}"${exit === undefined ? '' : ` exit ${exit === null ? 'killed' : String(exit)}`}`;
    case 'glob':
    case 'grep':
      return `${str(input['pattern']) ?? '?'}${file ? ` in ${rel(file)}` : ''}`;
    case 'task':
      return `${str(input['subagent_type']) ?? '?'} "${oneLine(str(input['description']) ?? '', 60)}"`;
    case 'webfetch':
      return str(input['url']) ?? '?';
    case 'websearch':
    case 'docs_search':
    case 'find_image':
      return `"${oneLine(str(input['query']) ?? '', 80)}"`;
    case 'todowrite':
      return `${Array.isArray(input['todos']) ? input['todos'].length : 0} todos`;
    case 'multiedit':
    case 'write_files':
    case 'read_many': {
      const list = ['edits', 'files', 'paths'].map((k) => input[k]).find(Array.isArray) as unknown[] | undefined;
      return `${list ? list.length : 0} files`;
    }
    default: {
      const first = Object.entries(input).find(([, v]) => typeof v === 'string' || typeof v === 'number');
      return first ? `${first[0]}=${oneLine(String(first[1]), 60)}` : '';
    }
  }
}
