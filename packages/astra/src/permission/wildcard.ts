/**
 * Permission wildcard matching. `*` matches any run of characters (including `/` and newlines), `?` any single
 * character; everything else is literal. A trailing ` *` makes the last segment optional, so `ls *` matches `ls`.
 * Backslashes are normalised to `/` on both sides. Matching is case-insensitive on Windows only.
 */
export function wildcardMatch(input: string, pattern: string): boolean {
  const normalized = input.replaceAll('\\', '/');
  let escaped = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  if (escaped.endsWith(' .*')) escaped = escaped.slice(0, -3) + '( .*)?';
  return new RegExp('^' + escaped + '$', process.platform === 'win32' ? 'si' : 's').test(normalized);
}
