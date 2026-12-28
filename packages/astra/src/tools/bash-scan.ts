import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Language, Parser, type Node } from 'web-tree-sitter';
import { bashPrefix } from './bash-arity.js';
import { containsPath } from './support.js';

/**
 * Permission scan of a bash command line. The command is parsed with tree-sitter-bash and every simple command
 * found (including those inside pipelines, lists and subshells) contributes:
 *  - an `external_directory` directory when a file-touching command (rm, cp, mv, cat, ...) names a path outside
 *    the instance;
 *  - a `bash` pattern (the command text, redirections included) plus an `always` pattern (`<arity prefix> *`).
 * `cd`-like commands never produce a bash pattern.
 */

const CWD = new Set(['cd', 'chdir', 'popd', 'pushd']);
const FILES = new Set([...CWD, 'rm', 'cp', 'mv', 'mkdir', 'touch', 'chmod', 'chown', 'cat']);

const WORD_TYPES = new Set(['command_name', 'command_name_expr', 'word', 'string', 'raw_string', 'concatenation']);

export interface Scan {
  dirs: Set<string>;
  patterns: Set<string>;
  always: Set<string>;
}

let parserPromise: Promise<Parser> | undefined;

function loadParser(): Promise<Parser> {
  parserPromise ??= (async () => {
    const require = createRequire(import.meta.url);
    const treeWasm = require.resolve('web-tree-sitter/tree-sitter.wasm');
    await Parser.init({ locateFile: () => treeWasm });
    const language = await Language.load(require.resolve('tree-sitter-bash/tree-sitter-bash.wasm'));
    const parser = new Parser();
    parser.setLanguage(language);
    return parser;
  })();
  parserPromise.catch(() => {
    parserPromise = undefined; // let the next call retry
  });
  return parserPromise;
}

/** The words of a simple command: name and arguments, no redirections or assignments. */
function words(node: Node): string[] {
  const out: string[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && WORD_TYPES.has(child.type)) out.push(child.text);
  }
  return out;
}

function sourceOf(node: Node): string {
  return (node.parent?.type === 'redirected_statement' ? node.parent.text : node.text).trim();
}

function unquote(text: string): string {
  if (text.length < 2) return text;
  const first = text[0];
  const last = text[text.length - 1];
  return (first === '"' || first === "'") && first === last ? text.slice(1, -1) : text;
}

function home(text: string): string {
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(os.homedir(), text.slice(2));
  return text;
}

/** Contains an expansion we cannot resolve statically. */
function dynamic(text: string): boolean {
  if (text.startsWith('(') || text.startsWith('@(')) return true;
  return text.includes('$(') || text.includes('${') || text.includes('`') || text.includes('$');
}

/** The literal part of a path before the first glob character; undefined when it starts with one. */
function globPrefix(text: string): string | undefined {
  const match = /[?*[]/.exec(text);
  if (!match) return text;
  if (match.index === 0) return undefined;
  return text.slice(0, match.index);
}

function pathArgs(list: string[]): string[] {
  const name = list[0];
  return list.slice(1).filter((item) => !item.startsWith('-') && !(name === 'chmod' && item.startsWith('+')));
}

function isDir(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** A `cd` inside one of these runs in a subshell: its directory is gone when the construct ends. */
const SUBSHELL_PARENTS = new Set(['subshell', 'pipeline', 'command_substitution', 'process_substitution']);
const inSubshell = (node: Node): boolean => {
  for (let parent = node.parent; parent; parent = parent.parent) if (SUBSHELL_PARENTS.has(parent.type)) return true;
  return false;
};

/**
 * `trackCd` (flag `tools.cdTrack`): a path is resolved against the directory the command runs in, which is the call's own directory until a `cd` in the
 * same command line changes it. Without it every path is resolved against the call's own directory, so `cd /app/backend/src && ...; cd ..` asked for `/app`
 * (the parent of the call's `/app/website`), not `/app/backend`, and the whole command, a 9,700-token write, was denied unrun (doc 42, "Build turn").
 * Only a literal `cd` outside a subshell moves the tracked directory; `cd` into a directory this scan already asked permission for.
 */
export async function scanBashCommand(
  command: string,
  input: { cwd: string; directory: string; worktree: string; trackCd?: boolean },
): Promise<Scan> {
  const parser = await loadParser();
  const tree = parser.parse(command);
  if (!tree) throw new Error('Failed to parse command');
  try {
    const scan: Scan = { dirs: new Set(), patterns: new Set(), always: new Set() };
    const instance = { directory: input.directory, worktree: input.worktree };
    let cwd = input.cwd;

    for (const node of tree.rootNode.descendantsOfType('command')) {
      if (!node) continue;
      const tokens = words(node);
      const name = tokens[0];

      if (name && FILES.has(name)) {
        for (const arg of pathArgs(tokens)) {
          const literal = globPrefix(home(unquote(arg)));
          if (!literal || dynamic(literal)) continue;
          const resolved = path.resolve(cwd, literal);
          if (containsPath(resolved, instance)) continue;
          scan.dirs.add(isDir(resolved) ? resolved : path.dirname(resolved));
        }
      }
      if (input.trackCd && name && CWD.has(name) && !inSubshell(node)) {
        const [target, ...rest] = pathArgs(tokens);
        const literal = target === undefined || rest.length > 0 || target === '-' ? undefined : home(unquote(target));
        if (literal && !dynamic(literal) && !/[?*[]/.test(literal)) cwd = path.resolve(cwd, literal);
      }

      if (tokens.length > 0 && (!name || !CWD.has(name))) {
        scan.patterns.add(sourceOf(node));
        scan.always.add(bashPrefix(tokens).join(' ') + ' *');
      }
    }

    if (!containsPath(input.cwd, instance)) scan.dirs.add(input.cwd);
    return scan;
  } finally {
    tree.delete();
  }
}

/** Commands that walk a whole tree when given `/`: the searches and listings a model reaches for to "find that file". */
const TREE_WALKERS = new Set(['find', 'grep', 'egrep', 'fgrep', 'rg', 'fd', 'du', 'tree', 'ls']);

/** A path argument that names the filesystem root (`/`, `/.`, `/*`, `//`). */
const isRoot = (arg: string): boolean => /^\/+(\.|\*)?$/.test(arg);

/**
 * The tree-walking command that starts at the filesystem root, or undefined. `find / -name x` on the sandbox took 105 s and
 * returned nothing the model could not have read from its prompt (doc 36, T2s34), so the bash tool refuses it up front
 * (flag `tools.failFast`) and says where the known files live.
 *
 * Deliberately narrow: only a literal root path argument counts, `find / -maxdepth 1` or `-maxdepth 2` is cheap and allowed,
 * and `grep` / `ls` count only when asked to recurse. Anything it cannot read statically (a variable, a substitution) is allowed.
 */
export async function wholeFilesystemScan(command: string): Promise<string | undefined> {
  const parser = await loadParser();
  const tree = parser.parse(command);
  if (!tree) return undefined;
  try {
    for (const node of tree.rootNode.descendantsOfType('command')) {
      if (!node) continue;
      const tokens = words(node).map(unquote);
      const name = tokens[0]?.split('/').pop();
      if (!name || !TREE_WALKERS.has(name)) continue;
      const args = tokens.slice(1);
      const flags = args.filter((a) => a.startsWith('-'));
      if (name === 'grep' || name === 'egrep' || name === 'fgrep') {
        const recursive = flags.some((f) => (/^-[a-zA-Z]*[rR]/.test(f) && !f.startsWith('--')) || f === '--recursive' || f === '--dereference-recursive');
        if (!recursive) continue;
      }
      if (name === 'ls' && !flags.some((f) => /^-[a-zA-Z]*R/.test(f) || f === '--recursive')) continue;
      if (!args.some((a) => !a.startsWith('-') && isRoot(a))) continue;
      // the node text, not the words: a bare number is a `number` node, which `words` skips
      const depth = /(?:^|\s)-maxdepth\s+(\d+)/.exec(node.text)?.[1];
      if (name === 'find' && depth !== undefined && Number(depth) <= 2) continue;
      return name;
    }
    return undefined;
  } finally {
    tree.delete();
  }
}
