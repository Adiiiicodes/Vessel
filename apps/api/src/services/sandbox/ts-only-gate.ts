// ts-only-gate.ts — every server-side file WE author is TypeScript, including
// inside a JavaScript repository.
//
// ── THE DEFECT ────────────────────────────────────────────────────────────────
// An import run against `codebydurvesh/movie-details-project` — a JavaScript MERN
// monorepo — produced a module whose backend half was JavaScript. Nothing was
// broken about that build; it compiled, it ran, and it was still wrong, because
// the platform's contract is that the code IT writes is TypeScript.
//
// It happened because an extend/partial run is told the repo's language as a FACT
// and is then told to follow the repo's conventions:
//
//   • `existing-context.ts` emits `Stack: languages=javascript; …`
//   • the companion-backend blocks say "Follow the conventions THIS repo already
//     uses" (pipeline.service.ts, EXTEND_MOBILE/WEB_BACKEND_PREAMBLE)
//   • and a partial run gets NO scaffold preamble at all, so the greenfield
//     "…+ TypeScript…" framing that carries the language on every other path
//     never reaches it.
//
// "Follow the repo's conventions" is CORRECT for formatting, folder layout and
// idiom. It is wrong for language, and nothing said so. That distinction is the
// whole content of TS_ONLY_SERVER_RULE below.
//
// ── THE NET ───────────────────────────────────────────────────────────────────
// The prompt rule is necessary and not sufficient — a directive the model reads
// is a directive the model can drop. This module also carries the deterministic
// check: list the files THIS GENERATION created, keep the ones that are server
// code in JavaScript, and hand them to the repair loop as an ordinary
// CleanBuildFinding.
//
// Deliberately NOT a model call, for the same reasons page-wiring-gate.ts is not:
// it is a path filter over a git change-set, so it costs nothing, cannot
// hallucinate, and clears itself the moment the files are rewritten.
//
// SCOPED TO WHAT WE CREATED. The user's own tree is theirs — a repo full of
// `.js` is not a finding, and a `.js` file of theirs that we EDITED is not one
// either (rewiring a page to call the new API is exactly what an extend run is
// for). Only files that did not exist at the base commit count, which is the
// same "added ∪ untracked" definition `partial/change-set.ts` delivers the PR
// from.

import { sandboxGitEnv } from '../../utils/sandbox-git.util.js';
import type { CleanBuildFinding } from './clean-build-gate.js';

/**
 * The prompt directive. Placed next to the file-emission rules on every path
 * that can write server code (see `buildAstraPrompt`), never at the bottom of
 * the prompt — later text out-shouts earlier text, and the sentence this has to
 * beat ("follow the conventions THIS repo already uses") sits mid-prompt.
 *
 * Says what it is NOT, twice, on purpose. The two ways this rule gets
 * misapplied are (a) the model reformats the user's repo to our house style
 * because it read "TypeScript" as "our conventions win", and (b) the model
 * renames a `.js` to `.ts`, leaves every value implicitly `any`, and calls it
 * done.
 */
export const TS_ONLY_SERVER_RULE =
  '\n\n--- Server-side code you write is TypeScript. No exceptions. ---\n' +
  'Every NEW file you create that runs on a server MUST be TypeScript (`.ts`): route ' +
  'handlers and controllers, database access and schema, middleware, config and env ' +
  'loading, seeds, server-side scripts, and any glue between them. Give them real types — ' +
  'typed request bodies, typed query results, typed exports.\n' +
  'THIS HOLDS EVEN WHEN THE REPOSITORY YOU ARE WORKING IN IS JAVASCRIPT. Match this ' +
  "repo's formatting, its folder layout, its naming and its idioms — but NOT its " +
  'language. The build tooling for the code you add is TypeScript-aware (`tsx`/`tsc`), so ' +
  'a `.ts` file in a JavaScript repo builds and runs.\n' +
  'Never create a server-side `.js`, `.jsx`, `.cjs` or `.mjs` file. The ONLY JavaScript ' +
  'files you may add are build/tool configs that must stay JavaScript by convention ' +
  '(`*.config.js`, `*.config.mjs`, `.eslintrc.js`).\n' +
  'A `.js` file renamed to `.ts`, or a `.ts` file whose every value is `any`, does not ' +
  'satisfy this.\n' +
  "The user's OWN existing files are theirs: keep editing them in whatever language they " +
  'are already written in, and do not convert them. This rule is about the files YOU create.\n';

/**
 * Does this run get the TS-only rule and the check?
 *
 * The two shapes where we author server code into a workspace that is not one of
 * our own all-TypeScript templates:
 *
 *   • `partial` — an import/extend/convert run over the user's cloned repo. This
 *     is where the language actually gets mirrored, and it covers EVERY scope,
 *     not just the two backend ones: the reported defect was a `mobile_app`
 *     scope, which stages no `server/` at all and still wrote backend files.
 *   • `companionBackend` — a `server/` workspace was staged. Ours, TypeScript by
 *     construction, and the model can still drop a `.js` beside it.
 *
 * A plain greenfield build is excluded: the workspace IS a TypeScript template
 * and its scaffold preamble already says so, so the rule would be noise in the
 * prompt of every website we build.
 */
export function shouldCheckTsOnly(opts: { partial: boolean; companionBackend: boolean }): boolean {
  return opts.partial || opts.companionBackend;
}

/** One workspace to check, and the engine whose session repairs it. */
export interface TsOnlyWorkspace<E extends string = string> {
  engine: E;
  workDir: string;
}

/**
 * WHICH directories this gate runs against.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * Import run-2 (generation 0ed4ed6f) logged
 * `ts_only_check {workDir:"/app/website", …}` while the module it had just
 * generated sat at `/app/mobile-app`. The gate inspected the wrong workspace and
 * reported a pass over code it never looked at.
 *
 * The cause is a layout assumption baked into the CALL SITE, not into the check.
 * `pipeline.service.ts` branches on `layout.finalEngine`: `!== 'mobile'` takes the
 * web block (workDir `/app/website` when dual), `=== 'mobile'` takes the mobile
 * block. A `mobile_app` import over a web repo makes `finalEngine` **'both'** —
 * existing engine anton, target engine dax — so it took the WEB block, checked
 * the user's restructured web side, and the only directory this run actually
 * authored was never checked at all.
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 * A gate over "files we created" must run over EVERY directory we created into,
 * which is exactly `engines × outputDirFor` — the same pairing that decided
 * where each engine writes (`output_layout_decided`). Not the final engine, not
 * the lane: those describe what the PROJECT is, and this gate is about what THIS
 * RUN wrote.
 *
 * The companion `server/` needs no entry: it is staged INSIDE one of these dirs
 * (`stageMobileBackendTemplate(outputDirFor(backendEngine))`), and the probe
 * looks at the whole workspace, so it is covered wherever it landed.
 *
 * Deduped by directory — a single-engine run has one, a dual run has one per
 * engine, and two engines sharing `/app` must not be probed (or repaired) twice.
 */
export function tsOnlyGateWorkspaces<E extends string>(opts: {
  /** The engines that RAN in this generation, not the project's final engine. */
  engines: readonly E[];
  outputDirFor: (engine: E) => string;
}): TsOnlyWorkspace<E>[] {
  const seen = new Set<string>();
  const out: TsOnlyWorkspace<E>[] = [];
  for (const engine of opts.engines) {
    const workDir = opts.outputDirFor(engine);
    if (seen.has(workDir)) continue;
    seen.add(workDir);
    out.push({ engine, workDir });
  }
  return out;
}

/** Path segments that make a file server code beyond argument. */
const SERVER_DIR_SEGMENTS: ReadonlySet<string> = new Set(['server', 'backend']);

/** Next.js route handlers — server code living inside a frontend tree. */
const NEXT_SERVER_ROUTE = /(^|\/)(app|src\/app)\/(.+\/)?route\.(js|jsx|cjs|mjs)$/;
const NEXT_PAGES_API = /(^|\/)(pages|src\/pages)\/api\//;

/**
 * JavaScript files that are legitimately JavaScript, and must never produce a
 * finding.
 *
 * Derived from what our own templates actually ship, not from a general idea of
 * what a config looks like. Every JavaScript file under
 * `sandbox-base/resources/templates/` is one of exactly five things:
 * `babel.config.js` and `metro.config.js` (mobile-expo), `next.config.mjs` and
 * `postcss.config.mjs` (each web template), and `scripts/gen-manifest.mjs`
 * (web-crud-db). The first four are build/tool configs whose loader reads them
 * as JavaScript.
 *
 * Generalised to the two naming conventions those follow, so the same allowance
 * covers the equivalents a model reaches for (`tailwind.config.js`,
 * `jest.config.js`, `drizzle.config.js`, `eslint.config.js`, `.eslintrc.js`,
 * `.prettierrc.cjs`) without becoming "anything with the word config in it":
 *
 *   1. `<name>.config.{js,cjs,mjs}`
 *   2. `.<name>rc.{js,cjs,mjs}`
 *
 * `scripts/gen-manifest.mjs` is deliberately NOT allowlisted: it is a script, not
 * a config, and it only exists in a frontend template — it can never appear
 * under a `server/`|`backend/` segment, so it is out of the check's scope
 * already. A script we add to a SERVER workspace is server code and gets the
 * finding, which is the intended answer.
 */
const ALLOWED_JS_CONFIG = /(^|\/)([^/]+\.config\.(js|cjs|mjs)|\.[A-Za-z0-9_-]+rc\.(js|cjs|mjs))$/;

/**
 * The extensions this check is about. The probe already filters to these in the
 * shell, so re-testing here is redundant on the live path — and it is exactly
 * the redundancy worth having: without it a caller that hands over a raw
 * change-set would get every `.ts` file it created reported as a violation of
 * the TypeScript rule.
 */
const JS_EXTENSION = /\.(js|jsx|cjs|mjs)$/;

/** Is this path server-side code, by a rule with no ambiguous reading? */
export function isServerSidePath(path: string): boolean {
  const segments = path.split('/');
  // Directory segments only — a file literally named `server.js` at the root of
  // a frontend is not evidence of a server workspace.
  if (segments.slice(0, -1).some((s) => SERVER_DIR_SEGMENTS.has(s))) return true;
  return NEXT_SERVER_ROUTE.test(path) || NEXT_PAGES_API.test(path);
}

/** Is this a build/tool config that is allowed to stay JavaScript? */
export function isAllowedJsConfig(path: string): boolean {
  return ALLOWED_JS_CONFIG.test(path);
}

/**
 * The offending subset of a created-file list: server code, in JavaScript, that
 * is not an allowlisted config.
 *
 * Pure and exported so the scoping is testable without a container — this
 * predicate, not the probe, is what keeps the user's own tree out of the finding.
 */
export function serverJsOffenders(created: readonly string[]): string[] {
  return created
    .filter((p) => JS_EXTENSION.test(p) && isServerSidePath(p) && !isAllowedJsConfig(p))
    .sort();
}

/** How many paths the probe will print. A finding needs examples, not an inventory. */
const MAX_PROBE_PATHS = 200;
/** How many paths the finding names. Beyond this the model has enough to go on. */
const MAX_NAMED_IN_FINDING = 8;

/** Parsed result of the in-container probe. */
export interface TsOnlyProbe {
  /** The probe could not run, or its output was truncated. No verdict. */
  inconclusive: boolean;
  /** How the created-file set was determined. Diagnostics. */
  mode: 'git' | 'staged' | 'tree' | 'none' | null;
  /** JavaScript files this generation created (workspace-relative). */
  createdJs: string[];
}

/**
 * The probe, as one POSIX-sh command.
 *
 * Three modes, because the in-scope run shapes answer "which files did we
 * create?" differently:
 *
 *   • `git` — the workspace is a cloned user repo. Created = files ADDED against
 *     the base commit, plus untracked files. Exactly the union
 *     `partial/change-set.ts` builds the PR from, and exactly the definition
 *     that excludes the user's pre-existing tree. MODIFIED files are NOT
 *     included: editing the user's own `.js` is legitimate work.
 *   • `staged` — no git, but OUR staged-template markers are here, so the whole
 *     directory came from us and the whole directory is the created set.
 *     This is the DUAL case: a `mobile_app` import restructures the clone (gitdir
 *     included) into `/app/website` and builds the new app at the sibling
 *     `/app/mobile-app`, which is outside the worktree — the same blind spot
 *     `change-set.ts`'s extra-root scan exists to cover. Without this branch,
 *     pointing the gate at that directory answers `mode=none` and finds nothing,
 *     because there is no `server/` under an Expo app.
 *   • `tree` — no git and no markers, but a `server/` is present (a greenfield
 *     build with a staged companion backend). Everything under `server/` came
 *     from us.
 *
 * The marker test is what keeps `staged` honest, and it is exact:
 * `.vessel-template` / `.vessel-motion` are written by `stageStarterTemplate` and
 * exist ONLY in a workspace we staged. Without it, a whole-tree scan of a cloned
 * repo whose `.git` had been stripped (a resumed/dehydrated container) would
 * report every one of the USER'S `.js` files as ours — the exact false positive
 * the created-set definition exists to prevent.
 *
 * Anything else prints `TSONLY_MODE=none` and no paths. Every branch exits 0 and
 * prints the terminator: a check that cannot run must report "inconclusive", not
 * fail the generation and not claim a pass it never established.
 *
 * `baseSha` is interpolated into a shell command, so a non-hex value is dropped
 * rather than passed through (same guard, same reason, as `collectChangeSet`).
 */
export function buildTsOnlyProbe(workDir: string, baseSha: string | null | undefined): string {
  const w = JSON.stringify(workDir);
  const base = baseSha && /^[0-9a-f]{7,64}$/i.test(baseSha) ? baseSha : '';
  // Shared tail: JS only, no vendored/build output, deduped, capped, tagged.
  // The leading `sed` strips the `./` that `find .` prefixes, so a path reported
  // by the whole-tree scan reads the same as one git printed — the finding and
  // the repair prompt name paths back to the model, and `./server/db.js` would
  // be a path it cannot open.
  const filter =
    `sed 's|^\\./||' | ` +
    `grep -E '\\.(js|jsx|cjs|mjs)$' | ` +
    `grep -v -E '(^|/)(node_modules|\\.next|\\.next-verify|dist|build|out|coverage|\\.git)/' | ` +
    `sort -u | head -n ${MAX_PROBE_PATHS} | sed 's|^|TSONLY_FILE=|'`;
  // Regenerable trees the whole-tree scan must not descend into. The grep above
  // already drops them from the OUTPUT; pruning stops the walk, which is the
  // difference between one test and tens of thousands of stat() calls on a
  // workspace whose node_modules is a symlink into the baked template.
  const prune = ['node_modules', '.git', '.next', '.next-verify', '.expo', '.metro-cache',
    'dist', 'build', 'web-build', 'coverage', '.opencode', '.turbo', '.cache']
    .map((d) => `-name ${d}`)
    .join(' -o ');
  const addedByGit = base ? `git diff --name-only --diff-filter=A ${base} 2>/dev/null; ` : '';
  return (
    `cd ${w} 2>/dev/null || { echo TSONLY_NO_WORKDIR; echo TSONLY_DONE; exit 0; }; ` +
    sandboxGitEnv() +
    // `-e .git` before the rev-parse on purpose: rev-parse alone walks UP, so a
    // workspace that is not itself a repo would be answered by whatever repo
    // happens to sit above it. In a dual layout the gitdir moves to
    // /app/website, and the sibling /app/mobile-app must fall through to the
    // tree branch rather than diffing against the website's history.
    `if [ -e .git ] && git rev-parse --git-dir >/dev/null 2>&1; then ` +
    `echo TSONLY_MODE=git; ` +
    `{ ${addedByGit}git ls-files --others --exclude-standard 2>/dev/null; } | ${filter}; ` +
    // Our own staged workspace, outside any worktree: the whole directory is the
    // created set. Tested BEFORE `server/` so a staged app carrying a companion
    // backend is scanned whole rather than only under `server/`.
    `elif [ -f .vessel-template ] || [ -f .vessel-motion ]; then ` +
    `echo TSONLY_MODE=staged; ` +
    `find . \\( ${prune} \\) -prune -o -type f -print 2>/dev/null ` +
    `| ${filter}; ` +
    `elif [ -d server ]; then ` +
    `echo TSONLY_MODE=tree; ` +
    `find server \\( ${prune} \\) -prune -o -type f -print 2>/dev/null ` +
    `| ${filter}; ` +
    `else echo TSONLY_MODE=none; fi; ` +
    `echo TSONLY_DONE`
  );
}

/** Read the probe's markers back. Anything unrecognised ⇒ inconclusive. */
export function parseTsOnlyProbe(output: string): TsOnlyProbe {
  const out = output ?? '';
  // A truncated or errored exec must not read as "no JavaScript here". Require
  // the terminator AND a mode line before trusting an empty list.
  const mode = /TSONLY_MODE=(git|staged|tree|none)/.exec(out)?.[1] as TsOnlyProbe['mode'];
  if (!out.includes('TSONLY_DONE') || !mode) {
    return { inconclusive: true, mode: null, createdJs: [] };
  }
  const createdJs = [...out.matchAll(/TSONLY_FILE=(.+)/g)]
    .map((m) => (m[1] ?? '').trim())
    .filter((p) => p.length > 0);
  return { inconclusive: false, mode, createdJs };
}

/**
 * The finding, or null when nothing we wrote is server-side JavaScript.
 *
 * Conservative by construction, on the same bar as `pageWiringFinding`: an
 * inconclusive probe returns null, the user's own files are already excluded by
 * the probe's created-set definition, and allowlisted configs are excluded by
 * `serverJsOffenders`. A false positive costs a repair turn spent rewriting code
 * that was correct, which is worse than a miss.
 */
export function tsOnlyFinding(probe: TsOnlyProbe): CleanBuildFinding | null {
  if (probe.inconclusive) return null;
  const offenders = serverJsOffenders(probe.createdJs);
  if (offenders.length === 0) return null;
  const named = offenders.slice(0, MAX_NAMED_IN_FINDING);
  const rest = offenders.length - named.length;
  return {
    stage: 'language',
    message:
      `you created ${offenders.length} server-side file(s) in JavaScript: ` +
      `${named.join(', ')}${rest > 0 ? ` (and ${rest} more)` : ''}. ` +
      'Everything this platform writes on the server is TypeScript, whatever language the ' +
      'rest of the repository is in.',
  };
}

/**
 * The repair turn's prompt for a language finding.
 *
 * Kept separate from `renderRepairPrompt`'s compile guidance, and says so: the
 * standing "fix the reported cause only, do not refactor" rule is right for a
 * type error and wrong here, where the fix IS rewriting whole files. It also
 * states the two wrong fixes explicitly, because both are cheaper than the right
 * one and a model under a repair cap will reach for them — renaming the
 * extension, and deleting the file to make the check pass.
 */
export function renderTsOnlyRepairPrompt(
  offenders: readonly string[],
  attempt: number,
  maxAttempts: number,
): string {
  const list = offenders.map((p) => `- ${p}`).join('\n');
  return (
    '--- The server-side code you just wrote is in the wrong language. Rewrite it. ---\n' +
    `These files were created by this build (attempt ${attempt} of ${maxAttempts}). They are ` +
    'server-side code, and they are JavaScript:\n' +
    `${list}\n\n` +
    'Rewrite each one as TypeScript:\n' +
    '- Create the `.ts` file with the same behaviour, properly typed — typed request bodies, ' +
    'typed query results, typed exports. Then DELETE the `.js`/`.jsx`/`.cjs`/`.mjs` original ' +
    'and update every import that pointed at it.\n' +
    '- Renaming the file is not enough, and neither is typing everything as `any`.\n' +
    '- Do NOT delete the feature to make this go away — the code has to keep doing what it does.\n' +
    "- Do NOT convert the user's own pre-existing files. Only the files listed above are yours.\n" +
    '- Leave build/tool configs alone (`*.config.js`, `.eslintrc.js`); those are allowed to be ' +
    'JavaScript and are not in the list.\n' +
    'A large rewrite of these files is CORRECT here. Change nothing else.\n'
  );
}
