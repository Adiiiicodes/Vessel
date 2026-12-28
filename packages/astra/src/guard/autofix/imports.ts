// Import healer (09 section 6.3): `Cannot find name 'Button'` for a component that some file under src/ exports gets its
// missing `import { Button } from '@/...'`. Port of PASS 3 of IMPORT_HEAL_SCRIPT (src/services/sandbox/pipeline.service.ts):
// same preference (components/ui first, then the shortest path), same `@/` = `src/` assumption, never stubs a name that is
// not exported anywhere (that is a typo or a third-party package, which the model must decide).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Fixer } from './index.js';

const SRC_RE = /\.(tsx?|jsx?)$/;
const SKIP = new Set(['node_modules', '.next', '.git', 'dist', 'build']);
const TS2304 = /^(.+?)\(\d+,\d+\): error TS2304: Cannot find name '([A-Z][\w$]*)'/;

function walk(dir: string, acc: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (SRC_RE.test(e.name)) acc.push(p);
  }
  return acc;
}

/** exported PascalCase name -> `@/`-relative module paths (no extension) */
function exportIndex(src: string): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const add = (name: string, rel: string): void => {
    if (/^[A-Z]/.test(name)) index.set(name, [...(index.get(name) ?? []), rel]);
  };
  for (const f of walk(src)) {
    const text = readFileSync(f, 'utf8');
    const rel = path.relative(src, f).split(path.sep).join('/').replace(SRC_RE, '');
    for (const m of text.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]!, rel);
    for (const m of text.matchAll(/export\s*\{([^}]*)\}(?!\s*from)/g)) for (const part of m[1]!.split(',')) add(part.trim().split(/\s+as\s+/).pop()!.trim(), rel);
  }
  return index;
}

export const importFixer: Fixer = {
  name: 'import-heal',
  applies: (failure) => failure.output.split('\n').some((l) => TS2304.test(l.trim())),
  async run({ cwd, files, failure }) {
    const src = path.join(cwd, 'src');
    const wanted = new Map<string, Set<string>>();
    for (const line of failure.output.split('\n')) {
      const m = TS2304.exec(line.trim());
      if (!m) continue;
      const file = path.resolve(cwd, m[1]!.replace(/^\.\//, ''));
      if (files.includes(file)) wanted.set(file, (wanted.get(file) ?? new Set()).add(m[2]!));
    }
    if (wanted.size === 0) return;
    const index = exportIndex(src);
    for (const [file, names] of wanted) {
      const own = path.relative(src, file).split(path.sep).join('/').replace(SRC_RE, '');
      const ui = (r: string): number => (/components\/ui\//.test(r) ? 0 : 1);
      const adds: string[] = [];
      for (const name of names) {
        const rel = (index.get(name) ?? []).filter((r) => r !== own).sort((a, b) => ui(a) - ui(b) || a.length - b.length)[0];
        if (rel) adds.push(`import { ${name} } from '@/${rel}';`);
      }
      if (adds.length === 0) continue;
      const text = readFileSync(file, 'utf8');
      const at = text.match(/^\s*['"]use (?:client|server)['"];?\s*\n/)?.[0].length ?? 0;
      writeFileSync(file, `${text.slice(0, at)}${adds.join('\n')}\n${text.slice(at)}`);
    }
  },
};
