// CONTRACT SYNC GATE — the TypeScript contract vs. its Go mirror.
//
// packages/contract/src/events/*.ts and apps/hub/internal/contract/events.go
// carry the same event names twice, because the Go hub cannot import a
// TypeScript package and a generated file would need a generator that runs
// before every build in three toolchains.
//
// The failure mode duplication creates is silent. A hub whose constant says
// `file:writen` compiles, vets, passes its own tests and starts — and then
// every `file:write` frame falls through its switch and is dropped. Nothing
// errors; the editor just stops saving. That is the class of bug this script
// exists to turn into a red CI job.
//
// WHAT IT COMPARES
//   1. TS ClientEvents / ServerEvents / StreamEvents  ⟷  the Go constants.
//   2. The Go constants  ⟷  the Go slices that enumerate them. A constant no
//      slice lists is a constant the hub's own IsClientEvent() cannot see, so
//      the two halves of the Go file have to agree as well.
//   3. TS CONTRACT_VERSION  ⟷  Go ContractVersion.
//
// It reads the BUILT package (dist), not the source, because dist is what every
// consumer actually loads — a contract that only agrees before compilation is
// not the one shipping.
//
// Run: pnpm check:contract   (requires `pnpm --filter @vessel/contract build`)

import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/** Walk up from this file until the workspace root (the one with pnpm-workspace.yaml). */
function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not find pnpm-workspace.yaml above ${start}`);
}

const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));
const DIST_DIR = join(REPO_ROOT, 'packages/contract/dist/events');
const GO_FILE = join(REPO_ROOT, 'apps/hub/internal/contract/events.go');

type Group = 'client' | 'server' | 'stream';
const GROUPS: Group[] = ['client', 'server', 'stream'];

// ── The TypeScript side ──────────────────────────────────────────────────────

interface TsSide {
  version: number;
  names: Record<Group, Set<string>>;
}

function loadTypeScriptSide(): TsSide {
  const socketPath = join(DIST_DIR, 'socket.js');
  const streamPath = join(DIST_DIR, 'stream.js');

  for (const p of [socketPath, streamPath]) {
    if (!existsSync(p)) {
      fail(
        `built contract not found at ${p}\n` +
          `  run: pnpm --filter @vessel/contract build`,
      );
    }
  }

  const socket = require(socketPath) as {
    CONTRACT_VERSION: number;
    ClientEvents: Record<string, string>;
    ServerEvents: Record<string, string>;
  };
  const stream = require(streamPath) as {
    StreamEvents: Record<string, string>;
  };

  return {
    version: socket.CONTRACT_VERSION,
    names: {
      client: new Set(Object.values(socket.ClientEvents)),
      server: new Set(Object.values(socket.ServerEvents)),
      stream: new Set(Object.values(stream.StreamEvents)),
    },
  };
}

// ── The Go side ──────────────────────────────────────────────────────────────

interface GoSide {
  version: number | null;
  /** Event name → the Go identifier that declares it. */
  consts: Record<Group, Map<string, string>>;
  /** What each `var XEvents = []string{…}` slice enumerates, as identifiers. */
  sliceIdents: Record<Group, string[]>;
}

/**
 * Anchored on the IDENTIFIER PREFIX rather than on "any string literal in the
 * file", so gofmt's alignment, comments, blank lines and the grouping of the
 * const blocks are all irrelevant — and so the non-event constants next to them
 * (SSEHeartbeatComment, …) are not mistaken for events.
 */
const GO_CONST_RE =
  /^[\t ]*(?:const[\t ]+)?(Client|Server|Stream)([A-Za-z0-9_]*)[\t ]*=[\t ]*"((?:[^"\\]|\\.)*)"/gm;

function loadGoSide(): GoSide {
  if (!existsSync(GO_FILE)) fail(`Go mirror not found at ${GO_FILE}`);
  const src = readFileSync(GO_FILE, 'utf8');

  const consts: GoSide['consts'] = {
    client: new Map(),
    server: new Map(),
    stream: new Map(),
  };
  const identToName = new Map<string, string>();

  for (const m of src.matchAll(GO_CONST_RE)) {
    const group = m[1]!.toLowerCase() as Group;
    const ident = `${m[1]!}${m[2]!}`;
    const value = m[3]!;
    // `ClientEvents = []string{…}` has no quoted RHS so it cannot reach here,
    // but a future `ClientSomething = "x"` inside a slice would — guard anyway.
    if (ident.endsWith('Events')) continue;
    consts[group].set(value, ident);
    identToName.set(ident, value);
  }

  const sliceIdents: GoSide['sliceIdents'] = { client: [], server: [], stream: [] };
  for (const group of GROUPS) {
    const varName = `${group[0]!.toUpperCase()}${group.slice(1)}Events`;
    const re = new RegExp(`(?:var\\s+)?${varName}\\s*=\\s*\\[\\]string\\{([\\s\\S]*?)\\n\\}`, 'm');
    const body = re.exec(src);
    if (!body) {
      fail(`Go mirror has no \`var ${varName} = []string{…}\` — the set is not enumerable`);
    }
    sliceIdents[group] = [...body![1]!.matchAll(/^[\t ]*([A-Za-z0-9_]+)[\t ]*,/gm)].map(
      (m) => m[1]!,
    );
  }

  // `const ContractVersion = 1` at file scope, or a bare `ContractVersion = 1`
  // inside a `const (…)` block — both are valid Go and both must be found.
  const versionMatch = /^[\t ]*(?:const[\t ]+)?ContractVersion[\t ]*=[\t ]*(\d+)/m.exec(src);

  return {
    version: versionMatch ? Number(versionMatch[1]) : null,
    consts,
    sliceIdents,
  };
}

// ── Comparison ───────────────────────────────────────────────────────────────

function fail(message: string): never {
  console.error(`\ncontract sync FAILED\n\n  ${message}\n`);
  process.exit(1);
}

function sortedDiff(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter((x) => !b.has(x)).sort();
}

function main(): void {
  const ts = loadTypeScriptSide();
  const go = loadGoSide();
  const problems: string[] = [];

  if (go.version !== ts.version) {
    problems.push(
      `version mismatch: TS CONTRACT_VERSION=${ts.version}, Go ContractVersion=${
        go.version ?? '(not found)'
      }`,
    );
  }

  for (const group of GROUPS) {
    const tsNames = ts.names[group];
    const goNames = new Set(go.consts[group].keys());

    for (const name of sortedDiff(tsNames, goNames)) {
      problems.push(`${group}: "${name}" is in TypeScript but MISSING FROM GO`);
    }
    for (const name of sortedDiff(goNames, tsNames)) {
      problems.push(`${group}: "${name}" is in Go but MISSING FROM TYPESCRIPT`);
    }

    // The Go file's own two halves.
    const enumerated = new Set<string>();
    for (const ident of go.sliceIdents[group]) {
      const name = [...go.consts[group].entries()].find(([, id]) => id === ident)?.[0];
      if (name === undefined) {
        problems.push(
          `${group}: Go slice lists \`${ident}\`, which is not a ${group} event constant`,
        );
        continue;
      }
      enumerated.add(name);
    }
    for (const name of sortedDiff(goNames, enumerated)) {
      problems.push(
        `${group}: Go constant \`${go.consts[group].get(name)}\` ("${name}") is not in the ${group[0]!.toUpperCase()}${group.slice(1)}Events slice`,
      );
    }
  }

  const counts = GROUPS.map((g) => `${g}=${ts.names[g].size}`).join('  ');

  if (problems.length > 0) {
    console.error('\ncontract sync FAILED\n');
    for (const p of problems) console.error(`  ✗ ${p}`);
    console.error(
      `\n  TypeScript: packages/contract/src/events/{socket,stream}.ts` +
        `\n  Go:         apps/hub/internal/contract/events.go` +
        `\n  Both sides must carry the same event strings. ${problems.length} difference(s).\n`,
    );
    process.exit(1);
  }

  console.log(`contract v${ts.version} in sync — ${counts}`);
}

main();
