// Config text handling: `{env:}` / `{file:}` substitution BEFORE parsing, and a small JSONC reader.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

export class ConfigInvalidError extends Error {
  constructor(
    readonly source: string,
    message: string,
    readonly issues: { path: string[]; message: string }[] = [],
  ) {
    super(message);
    this.name = 'ConfigInvalidError';
  }
}

export interface SubstituteOptions {
  /** Directory relative `{file:...}` paths resolve against. */
  dir: string;
  /** Label for error messages. */
  source: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Same quirks as the old harness (02 section 11.11): `{env:NAME}` is replaced first, raw and unescaped
 * (a missing variable becomes ""), so a prompt containing those literals breaks the config; `{file:path}` is
 * replaced with the trimmed file content JSON-escaped (without quotes), skipped when its line starts with `//`,
 * and a missing file is a config error.
 */
export function substitute(text: string, options: SubstituteOptions): string {
  const env = options.env ?? process.env;
  const withEnv = text.replace(/\{env:([^}]+)\}/g, (_, name: string) => env[name] ?? '');
  const matches = [...withEnv.matchAll(/\{file:[^}]+\}/g)];
  if (matches.length === 0) return withEnv;

  let out = '';
  let cursor = 0;
  for (const match of matches) {
    const token = match[0];
    const index = match.index;
    out += withEnv.slice(cursor, index);
    cursor = index + token.length;

    const lineStart = withEnv.lastIndexOf('\n', index - 1) + 1;
    if (withEnv.slice(lineStart, index).trimStart().startsWith('//')) {
      out += token;
      continue;
    }

    let filePath = token.slice('{file:'.length, -1);
    if (filePath.startsWith('~/')) filePath = resolve(homedir(), filePath.slice(2));
    const resolved = isAbsolute(filePath) ? filePath : resolve(options.dir, filePath);
    let content: string;
    try {
      content = readFileSync(resolved, 'utf8').trim();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason = code === 'ENOENT' ? ` ${resolved} does not exist` : '';
      throw new ConfigInvalidError(options.source, `bad file reference: "${token}"${reason}`);
    }
    out += JSON.stringify(content).slice(1, -1);
  }
  return out + withEnv.slice(cursor);
}

/** Strip `//` and block comments and trailing commas (outside strings), then `JSON.parse`. */
export function parseJsonc(text: string, source: string): unknown {
  let out = '';
  let plain = '';
  const flush = (): void => {
    out += plain.replace(/,(\s*[}\]])/g, '$1');
    plain = '';
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    const next = text[i + 1];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      flush();
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      plain += ch;
      i++;
    }
  }
  flush();
  if (out.trim() === '') return undefined;
  try {
    return JSON.parse(out) as unknown;
  } catch (error) {
    throw new ConfigInvalidError(source, `invalid JSON in config: ${(error as Error).message}`);
  }
}
