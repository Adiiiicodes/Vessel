/**
 * Extension → Monaco language id.
 *
 * There were FOUR copies of this map before: one in the project page, one
 * inline inside the page's `file:content` handler, one in `CodeEditor`, and a
 * fourth that did not exist at all — the status bar rendered the word
 * "Language:" with nothing after it, because it had no map to consult and no
 * value to show. They had drifted: the page's copy knew nine extensions, the
 * inline one knew the same nine, and neither knew `yml`, `sh` or `go`.
 *
 * One map, one function, and the status bar can finally name the language of
 * the file that is open.
 */

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  rb: 'ruby',
  php: 'php',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  json: 'json',
  jsonc: 'json',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
  md: 'markdown',
  mdx: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  sql: 'sql',
  xml: 'xml',
  svg: 'xml',
  dockerfile: 'dockerfile',
};

/** Files with no extension whose NAME is the language hint. */
const LANGUAGE_BY_FILENAME: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  '.gitignore': 'plaintext',
  '.env': 'ini',
};

/**
 * The Monaco language id for a workspace path. `plaintext` for anything
 * unrecognised — never undefined, because "no language" renders as a blank in
 * the status bar and that is the bug this replaces.
 */
export function detectLanguage(filepath: string | null | undefined): string {
  if (!filepath) return 'plaintext';

  const name = filepath.split('/').pop()?.toLowerCase() ?? '';
  const byName = LANGUAGE_BY_FILENAME[name];
  if (byName) return byName;

  const ext = name.includes('.') ? name.split('.').pop() : undefined;
  return (ext && LANGUAGE_BY_EXTENSION[ext]) || 'plaintext';
}

/** The last segment of a path — what a tab and the status bar display. */
export function basename(filepath: string): string {
  return filepath.split('/').pop() || filepath;
}
