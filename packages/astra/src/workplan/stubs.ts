// Stub generation (docs/astra-rebuild/24 D4): a valid plan gets a placeholder for every unit entry file, written by the harness with no
// model tokens, so imports and routes resolve (and typecheck) during the fan-out. A file that already exists is never touched.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hasWildcard, normPath } from './files.js';
import type { Unit, WorkPlan } from './schema.js';

export const STUB_MARKER = 'astra:stub';

const isTs = (file: string): boolean => /\.tsx?$/.test(file);
const isJsx = (file: string): boolean => /\.[jt]sx$/.test(file);
const CODE = /\.(tsx?|jsx?|mjs|cjs)$/;

/** One export of a stub: `default` or a named symbol. */
function exportLine(file: string, symbol: string): string {
  const ts = isTs(file);
  if (isJsx(file)) {
    const body = symbol === 'default' ? 'export default function Stub()' : `export function ${symbol}()`;
    return `${body}${ts ? ': null' : ''} {\n  return null;\n}`;
  }
  const body = symbol === 'default' ? 'export default async function stub()' : `export async function ${symbol}()`;
  return `${body}${ts ? ': Promise<void>' : ''} {}`;
}

/** What each unit's entry files hold: the entry file plus every file named in `exports`, with the symbols the parent imports. */
export function stubFiles(unit: Unit): Map<string, string[]> {
  const files = new Map<string, string[]>();
  const add = (file: string, symbol: string): void => {
    const list = files.get(file) ?? [];
    if (!list.includes(symbol)) list.push(symbol);
    files.set(file, list);
  };
  const entry = unit.owns[0] === undefined ? undefined : normPath(unit.owns[0]);
  if (entry && !hasWildcard(entry) && CODE.test(entry) && (unit.kind === 'page' || unit.kind === 'screen')) add(entry, 'default');
  for (const exp of unit.exports ?? []) {
    const file = normPath(exp.file);
    if (!hasWildcard(file) && CODE.test(file)) add(file, exp.symbol);
  }
  return files;
}

export function writeStubs(plan: WorkPlan, directory: string): { created: string[]; existing: string[] } {
  const created: string[] = [];
  const existing: string[] = [];
  for (const unit of plan.units) {
    for (const [file, symbols] of stubFiles(unit)) {
      const target = path.resolve(directory, file);
      const rel = path.relative(directory, target);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue; // the validator rejects these; never write outside the directory
      if (existsSync(target)) {
        existing.push(file);
        continue;
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, `// ${STUB_MARKER} unit=${unit.id}\n${symbols.map((s) => exportLine(file, s)).join('\n\n')}\n`);
      created.push(file);
    }
  }
  return { created, existing };
}
