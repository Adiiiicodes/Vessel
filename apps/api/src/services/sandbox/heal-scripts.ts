// The programs this platform runs INSIDE a container, as text.
//
// Five Node scripts delivered base64 over `docker exec` - the dependency
// scanner, the import healer, the Tailwind theme healer and the two Expo entry
// healers - plus the two functions that build and parse the first one. They are
// JavaScript for a DIFFERENT runtime than ours: our `tsc` never sees them, the
// container's node does, and a syntax error in one surfaces mid-generation as a
// scan that returned nothing.
//
// 500 lines of foreign source sat in the middle of the pipeline service, which
// is 500 lines nobody could scroll past looking for the code that calls them.

import { PINNED_HEAL_DEP_VERSIONS } from './heal-pins.js';

/**
 * Node scanner run INSIDE the container to install undeclared dependencies. It
 * walks the app source, extracts bare import specifiers, resolves each to its
 * base package name (`@scope/pkg/sub` → `@scope/pkg`, `pkg/sub` → `pkg`), skips
 * relative/absolute/`@/`-alias paths and always-present packages, and
 * `npm install`s any that are missing from node_modules — pinning the ones in
 * `__PIN__` to a known-compatible version. Package names are validated against a
 * strict npm-name regex before they ever reach `npm install`. Delivered base64
 * to sidestep shell-escaping the regex. Emits `INSTALLED <spec>` /
 * `INSTALL_FAILED <spec>` lines the caller parses.
 *
 * `__INSTALL__` is the routing switch (see buildDepScanScript): `false` makes this
 * a pure SCAN — it still prints `INSTALL_MISSING <spec>` for every gap but never
 * runs npm, so the host can install through the resume delta prefix instead of
 * writing into a node_modules that is a symlink/farm over the read-only template.
 */
export const DEP_SCAN_SCRIPT = `
const fs = require('fs'), path = require('path'), cp = require('child_process');
const PIN = __PIN__;
const APP_DIR = __APPDIR__;
// Always-present framework packages PLUS every Node built-in (path, url, fs, os,
// http, ...). Without the built-ins a bare \`import 'path'\` was scanned as a
// missing npm package and \`npm install path\` was attempted and failed
// (preview_dep_scan_all_failed). node:-prefixed specs are already rejected by
// NAME_RE (the colon), so only the bare built-ins needed excluding here.
const BUILTIN = new Set(['next', 'react', 'react-dom', ...require('module').builtinModules]);
const NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\\/)?[a-z0-9][a-z0-9._-]*$/;
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', '.turbo', 'coverage', '.vercel']);
// A nested package.json is a SEPARATE npm workspace: node resolves its imports
// against ITS node_modules, not this one, so its files must not be scanned here.
// Without this, every full-stack mobile project scanned /app/server/src (the
// companion Fastify backend) against the Expo app's node_modules and reported
// fastify, @fastify/cors, drizzle-orm, @neondatabase/serverless, zod and
// drizzle-kit as "missing" — the backend template's entire dependency set.
// Generation 9dd12d42 then tried to install all six into the APP's delta prefix
// (resume_delta_install_failed → preview_dep_scan_via_delta ok:false). Had it
// SUCCEEDED it would have been worse: six backend packages spliced into the
// Expo app's symlink farm, a second copy of shared deps at a different realpath.
function isNestedWorkspace(p) {
  try { return fs.existsSync(path.join(p, 'package.json')); } catch (e) { return false; }
}
function walk(dir, acc) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!isNestedWorkspace(p)) walk(p, acc); }
    else if (/\\.(tsx?|jsx?|mjs|cjs)$/.test(e.name)) acc.push(p);
  }
  return acc;
}
// Walk the WHOLE app tree (skipping vendored/build dirs) so an undeclared bare
// import anywhere — src/store, src/hooks, lib/, etc. — is caught, not just the
// few hardcoded roots an app might not use.
const files = fs.existsSync(APP_DIR) ? walk(APP_DIR, []) : [];
const mods = new Set();
const re = /(?:from|require\\(|import\\()\\s*['"]([^'"]+)['"]/g;
for (const f of files) {
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  let m;
  while ((m = re.exec(s)) !== null) {
    const spec = m[1];
    if (!spec || spec[0] === '.' || spec[0] === '/' || spec.startsWith('@/')) continue;
    const pkg = spec[0] === '@' ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    // BUILTIN is the ONLY exclusion set — it already contains every Node built-in
    // (see above). A second set was referenced here but never declared, so this
    // line threw ReferenceError on the FIRST non-framework import of every app,
    // killing the scanner before SCAN_DONE and silently disabling this whole pass
    // (the caller parses for INSTALLED/INSTALL_FAILED; a crash produces neither).
    if (pkg && NAME_RE.test(pkg) && !BUILTIN.has(pkg)) mods.add(pkg);
  }
}
for (const pkg of mods) {
  if (fs.existsSync(path.join(APP_DIR, 'node_modules', pkg))) continue;
  const spec = PIN[pkg] ? pkg + '@' + PIN[pkg] : pkg;
  console.log('INSTALL_MISSING ' + spec);
  // Scan-only: the host installs these through the delta prefix instead, because
  // node_modules here is a symlink/farm over the read-only baked template.
  if (!__INSTALL__) continue;
  try { cp.execSync('npm install ' + spec, { cwd: APP_DIR, stdio: ['ignore', 'ignore', 'pipe'] }); console.log('INSTALLED ' + spec); }
  catch (e) {
    // Capture WHY npm failed (registry/network/EACCES) so a wholesale failure is
    // diagnosable instead of an opaque list. Collapse to one capped line; the
    // caller still parses the bare 'INSTALL_FAILED <spec>' prefix.
    const reason = String((e && e.stderr) || (e && e.message) || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
    console.log('INSTALL_FAILED ' + spec + (reason ? ' :: ' + reason : ''));
  }
}
console.log('SCAN_DONE');
`;

/**
 * Materialize DEP_SCAN_SCRIPT for one workspace.
 *
 * `install: true`  — the scanner npm-installs each gap itself, inside the app.
 *                    Only correct when node_modules is a REAL, writable tree.
 * `install: false` — report-only: the scanner prints `INSTALL_MISSING <spec>` and
 *                    stops there, so the host can install through the resume delta
 *                    prefix and re-splice the symlink farm. This is the mode used
 *                    whenever node_modules is a symlink/farm over the read-only
 *                    baked template, where an in-app `npm install` would reify
 *                    over the farm and re-download the whole tree.
 */
export function buildDepScanScript(args: { workDir: string; install: boolean }): string {
  return DEP_SCAN_SCRIPT.replace('__PIN__', JSON.stringify(PINNED_HEAL_DEP_VERSIONS))
    .replace('__APPDIR__', JSON.stringify(args.workDir))
    .replace('__INSTALL__', args.install ? 'true' : 'false');
}

/**
 * Specs the scanner reported as missing. Returns null when `SCAN_DONE` is absent
 * (a crashed / truncated scan) so a broken scan can never read as "nothing
 * missing" — that is exactly how the NODE_BUILTINS ReferenceError hid for so long.
 */
export function parseScannedMissingSpecs(raw: string): string[] | null {
  if (!raw.includes('SCAN_DONE')) return null;
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = /^INSTALL_MISSING\s+(\S+)$/.exec(line.trim());
    if (m && m[1] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

// In-container heal for the generated app's BROKEN module imports — the #1 cause
// of a dev-server 500 / blank preview. The LLM frequently emits `@/`-aliased
// imports that either (a) have the WRONG CASING — e.g. `@/components/ui/Button`
// when the real shadcn file is `button.tsx`, which resolves on a case-insensitive
// macOS box but 404s on the case-sensitive Linux container — or (b) point at a
// module it never generated (`@/lib/schemas`, `@/components/ui/Link`). Both make
// `next dev` throw "Module not found" and 500 every request. Runs after deps are
// installed and BEFORE the dev server boots: rewrites case-mismatched specifiers
// to the real file's casing (only a single unambiguous match, only for imports
// that don't already resolve), and stubs the truly-missing modules with a
// permissive placeholder so the app COMPILES and renders instead of crashing.
// Best-effort: only ever touches non-resolving imports + creates files at paths
// that don't exist, so a working app is left untouched. `@/` aliases `src/`.
export const IMPORT_HEAL_SCRIPT = `
const fs = require('fs'), path = require('path');
const APP_DIR = __APPDIR__;
const SRC = path.join(APP_DIR, 'src');
const SKIP = new Set(['node_modules','.next','.git','dist','build','.turbo','coverage','.vercel']);
const SRC_RE = /\\.(tsx?|jsx?|mjs|cjs)$/;
const EXTS = ['','.tsx','.ts','.jsx','.js','.mjs','.cjs','/index.tsx','/index.ts','/index.jsx','/index.js'];
function walk(dir, acc) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (SRC_RE.test(e.name)) acc.push(p);
  }
  return acc;
}
function resolvesAt(base) {
  for (const e of EXTS) { try { if (fs.statSync(base + e).isFile()) return true; } catch (x) {} }
  return false;
}
// Re-case a path under SRC segment-by-segment when each segment has a UNIQUE
// case-insensitive match; returns the corrected SRC-relative path (no extension).
function caseFix(sub) {
  const segs = sub.split('/').filter(Boolean);
  let cur = SRC;
  for (let i = 0; i < segs.length; i++) {
    const want = segs[i], last = i === segs.length - 1;
    let ents; try { ents = fs.readdirSync(cur); } catch (x) { return null; }
    if (ents.indexOf(want) !== -1) { cur = path.join(cur, want); continue; }
    const lw = want.toLowerCase();
    const matches = ents.filter(function (n) {
      if (n.toLowerCase() === lw) return true;
      if (last) return n.replace(SRC_RE, '').toLowerCase() === lw;
      return false;
    });
    if (matches.length !== 1) return null;
    cur = path.join(cur, matches[0]);
  }
  return path.relative(SRC, cur).split(path.sep).join('/').replace(SRC_RE, '');
}
const files = fs.existsSync(SRC) ? walk(SRC, []) : [];
const missing = new Map();
function recordMissing(spec, clause) {
  if (!missing.has(spec)) missing.set(spec, new Set());
  const set = missing.get(spec);
  const named = clause.match(/\\{([^}]*)\\}/);
  if (named) named[1].split(',').forEach(function (p) {
    const parts = p.trim().split(/\\s+as\\s+/);
    const nm = parts[parts.length - 1].trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(nm)) set.add(nm);
  });
  const def = clause.replace(/\\{[^}]*\\}/, '').replace(/\\*\\s+as\\s+[\\w$]+/, '').split(',')[0].trim();
  if (/^[A-Za-z_$][\\w$]*$/.test(def)) set.add('__default__');
}
const importRe = /import\\s+([^;]+?)\\s+from\\s*['"](@\\/[^'"]+)['"]/g;
const anyRe = /(from\\s*['"]|import\\(\\s*['"]|require\\(\\s*['"])(@\\/[^'"]+)(['"])/g;
let fixed = 0;
for (const f of files) {
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  let im;
  while ((im = importRe.exec(s)) !== null) {
    const clause = im[1], spec = im[2];
    if (resolvesAt(path.join(SRC, spec.slice(2)))) continue;
    if (caseFix(spec.slice(2))) continue;
    recordMissing(spec, clause);
    console.log('IMPORT_MISSING ' + spec);
  }
  let changed = false;
  s = s.replace(anyRe, function (m, pre, spec, post) {
    if (resolvesAt(path.join(SRC, spec.slice(2)))) return m;
    const c = caseFix(spec.slice(2));
    if (c && ('@/' + c) !== spec) { console.log('IMPORT_FIXED ' + spec + ' -> @/' + c); fixed++; changed = true; return pre + '@/' + c + post; }
    return m;
  });
  if (changed) { try { fs.writeFileSync(f, s); } catch (e) { console.log('IMPORT_FIX_WRITE_FAILED'); } }
}
let stubbed = 0;
for (const entry of missing) {
  const spec = entry[0], names = entry[1];
  const target = path.join(SRC, spec.slice(2));
  if (resolvesAt(target)) continue;
  let isComp = false; names.forEach(function (n) { if (/^[A-Z]/.test(n)) isComp = true; });
  const file = target + (isComp ? '.tsx' : '.ts');
  if (fs.existsSync(file)) continue;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) {}
  let body = '';
  body += '// Auto-generated stub for a missing import — prevents a hard preview crash.\\n';
  body += 'const __stub: any = new Proxy(function () { return null; }, { get: function () { return __stub; }, apply: function () { return null; } });\\n';
  names.forEach(function (n) { if (n !== '__default__') body += 'export const ' + n + ' = __stub;\\n'; });
  body += 'export default __stub;\\n';
  try { fs.writeFileSync(file, body); stubbed++; console.log('IMPORT_STUBBED ' + spec + ' -> ' + path.relative(APP_DIR, file)); } catch (e) { console.log('IMPORT_STUB_FAILED ' + spec); }
}
// PASS 2 — heal a MISSING NAMED EXPORT from a module that DOES resolve, e.g.
// import { SecondaryButton } from '@/components/ui/PrimaryButton' where that file
// exists but never exports SecondaryButton (PASS 1 skips it because the module
// resolves). That is TS2305 AND the #1 runtime crash ("Element type is invalid
// ... got undefined"). Re-export the name from wherever it IS defined in the
// project; if it is defined nowhere, add a no-op component stub so the app renders
// instead of crashing. Re-reads exports each run, so a second pass is a no-op.
function declaredExports(src) {
  const out = {}; let m;
  const r1 = /export\\s+(?:async\\s+)?(?:const|let|var|function|class)\\s+([A-Za-z_$][\\w$]*)/g;
  while ((m = r1.exec(src)) !== null) out[m[1]] = 1;
  const r2 = /export\\s*\\{([^}]*)\\}/g;
  while ((m = r2.exec(src)) !== null) m[1].split(',').forEach(function (p) {
    const a = p.trim().split(/\\s+as\\s+/); const nm = (a[a.length - 1] || '').trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(nm)) out[nm] = 1;
  });
  return out;
}
function resolveFile(spec) {
  const base = path.join(SRC, spec.slice(2));
  for (const e of EXTS) { try { if (fs.statSync(base + e).isFile()) return base + e; } catch (x) {} }
  return null;
}
const exCache = {};
function exportsCached(file) {
  if (exCache[file]) return exCache[file];
  let s = ''; try { s = fs.readFileSync(file, 'utf8'); } catch (e) {}
  return (exCache[file] = declaredExports(s));
}
const exIndex = {};
for (const f of files) {
  const ex = exportsCached(f);
  const rel = path.relative(SRC, f).split(path.sep).join('/').replace(SRC_RE, '');
  for (const n in ex) (exIndex[n] = exIndex[n] || []).push(rel);
}
const want = {};
const namedImp = /import\\s+(?:type\\s+)?\\{([^}]*)\\}\\s+from\\s*['"](@\\/[^'"]+)['"]/g;
for (const f of files) {
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  let m;
  while ((m = namedImp.exec(s)) !== null) {
    const tgt = resolveFile(m[2]); if (!tgt) continue;
    const tex = exportsCached(tgt);
    m[1].split(',').forEach(function (p) {
      const t = p.trim(); if (/^type\\s/.test(t)) return;
      const nm = (t.split(/\\s+as\\s+/)[0] || '').trim();
      if (!/^[A-Za-z_$][\\w$]*$/.test(nm) || tex[nm]) return;
      (want[tgt] = want[tgt] || {})[nm] = 1;
    });
  }
}
let exportFixed = 0;
for (const tgt in want) {
  let s; try { s = fs.readFileSync(tgt, 'utf8'); } catch (e) { continue; }
  const have = exportsCached(tgt);
  const tgtRel = path.relative(SRC, tgt).split(path.sep).join('/').replace(SRC_RE, '');
  let add = '';
  for (const nm in want[tgt]) {
    if (have[nm]) continue;
    const srcs = (exIndex[nm] || []).filter(function (r) { return r !== tgtRel; });
    if (srcs.length) {
      add += '\\nexport { ' + nm + ' } from ' + JSON.stringify('@/' + srcs[0]) + ';';
    } else {
      const declared = new RegExp('(?:const|let|var|function|class)\\\\s+' + nm + '\\\\b').test(s);
      add += declared ? ('\\nexport { ' + nm + ' };') : ('\\nexport const ' + nm + ': any = function () { return null; };');
    }
    have[nm] = 1; exportFixed++;
    console.log('IMPORT_EXPORT_HEALED ' + tgtRel + ' :: ' + nm);
  }
  if (add) { try { fs.writeFileSync(tgt, s + '\\n' + add + '\\n'); } catch (e) { console.log('IMPORT_EXPORT_WRITE_FAILED ' + tgtRel); } }
}
// PASS 3 — heal an UNDEFINED JSX COMPONENT: <Textarea .../> used in a file that
// never imports OR declares it. At runtime that is "ReferenceError: Textarea is
// not defined", which makes \`next dev\` render "something went wrong" — even
// though the component exists at @/components/ui/textarea. PASS 1/2 only touch
// EXISTING import statements, so a component used with NO import line slips
// through entirely. If the name IS exported somewhere in src (reuse exIndex from
// PASS 2), inject the missing import at the top of the file. We never stub here:
// a name absent from src is likely a 3rd-party/typo we must not silently mask.
function fileBindings(src) {
  const out = {}; let m;
  const impRe = /import\\s+([^;]+?)\\s+from\\s*['"][^'"]+['"]/g;
  while ((m = impRe.exec(src)) !== null) {
    const clause = m[1];
    const named = clause.match(/\\{([^}]*)\\}/);
    if (named) named[1].split(',').forEach(function (p) {
      const a = p.trim().split(/\\s+as\\s+/); const nm = (a[a.length - 1] || '').trim();
      if (/^[A-Za-z_$][\\w$]*$/.test(nm)) out[nm] = 1;
    });
    const rest = clause.replace(/\\{[^}]*\\}/, '');
    const ns = rest.match(/\\*\\s+as\\s+([A-Za-z_$][\\w$]*)/);
    if (ns) out[ns[1]] = 1;
    const def = rest.replace(/\\*\\s+as\\s+[\\w$]+/, '').split(',')[0].trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(def)) out[def] = 1;
  }
  const decl = /(?:const|let|var|function|class)\\s+([A-Za-z_$][\\w$]*)/g;
  while ((m = decl.exec(src)) !== null) out[m[1]] = 1;
  const des = /(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=/g;
  while ((m = des.exec(src)) !== null) m[1].split(',').forEach(function (p) {
    const a = p.trim().split(/[:\\s]/); const nm = (a[a.length - 1] || a[0] || '').trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(nm)) out[nm] = 1;
  });
  return out;
}
let compFixed = 0;
const jsxRe = /(?:^|[\\s(){}\\[\\],;=>&|?:])<([A-Z][A-Za-z0-9_$]*)/g;
for (const f of files) {
  if (!/\\.(tsx|jsx)$/.test(f)) continue;
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  const avail = fileBindings(s);
  const used = {}; let mm;
  while ((mm = jsxRe.exec(s)) !== null) used[mm[1]] = 1;
  const tgtRel = path.relative(SRC, f).split(path.sep).join('/').replace(SRC_RE, '');
  const adds = [];
  for (const nm in used) {
    if (avail[nm]) continue;
    const srcs = (exIndex[nm] || []).filter(function (r) { return r !== tgtRel; });
    if (!srcs.length) continue;
    srcs.sort(function (a, b) {
      const au = /components\\/ui\\//.test(a) ? 0 : 1, bu = /components\\/ui\\//.test(b) ? 0 : 1;
      return au - bu || a.length - b.length;
    });
    adds.push('import { ' + nm + " } from '@/" + srcs[0] + "';");
    avail[nm] = 1; compFixed++;
    console.log('IMPORT_COMPONENT_HEALED ' + tgtRel + ' :: ' + nm + ' -> @/' + srcs[0]);
  }
  if (adds.length) {
    const dir = s.match(/^\\s*['"]use (?:client|server)['"];?\\s*\\n/);
    const at = dir ? dir[0].length : 0;
    s = s.slice(0, at) + adds.join('\\n') + '\\n' + s.slice(at);
    try { fs.writeFileSync(f, s); } catch (e) { console.log('IMPORT_COMPONENT_WRITE_FAILED ' + tgtRel); }
  }
}
console.log('IMPORT_HEAL_DONE fixed=' + fixed + ' stubbed=' + stubbed + ' exportFixed=' + exportFixed + ' compFixed=' + compFixed);
`;

// In-container heal for the OTHER common dev-server 500: a Tailwind v4 globals.css
// (\`@import "tailwindcss"\`) that uses colour utilities like \`@apply border-border\`
// / \`bg-background\` but never registers those colours via an \`@theme\` block — so
// the utility is unknown and \`next dev\` 500s ("Cannot apply unknown utility class
// border-border"). The colours exist only as \`:root\` CSS vars. This injects an
// \`@theme inline { --color-<name>: var(--<name>); ... }\` block derived from those
// vars (inline → dark-mode \`.dark { --x }\` overrides still apply). Only touches v4
// files that have NO @theme yet, so a correctly-generated app is left untouched.
export const TAILWIND_HEAL_SCRIPT = `
const fs = require('fs'), path = require('path');
const APP_DIR = __APPDIR__;
const SRC = path.join(APP_DIR, 'src');
const SKIP = new Set(['node_modules','.next','.git','dist','build','.turbo','coverage','.vercel']);
function walk(dir, acc) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (/\\.css$/.test(e.name)) acc.push(p);
  }
  return acc;
}
const files = fs.existsSync(SRC) ? walk(SRC, []) : [];
let healed = 0;
for (const f of files) {
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  if (!/@import\\s+['"]tailwindcss['"]/.test(s)) continue;
  if (/@theme\\b/.test(s)) continue;
  const rootM = s.match(/:root\\s*\\{([^}]*)\\}/);
  if (!rootM) continue;
  const names = []; const seen = {};
  const declRe = /(--[A-Za-z0-9-]+)\\s*:/g; let m;
  while ((m = declRe.exec(rootM[1])) !== null) { if (!seen[m[1]]) { seen[m[1]] = 1; names.push(m[1]); } }
  if (!names.length) continue;
  // Map each :root var into the correct Tailwind v4 @theme namespace so the
  // utilities resolve: a var whose name starts with a theme namespace (font-,
  // radius-, shadow-, ...) passes through under that namespace (so @apply
  // font-display works), everything else is treated as a colour (--color-<name>,
  // so border-border / bg-background work).
  const NS = ['color','font','text','radius','shadow','spacing','leading','tracking','breakpoint','ease','animate','blur','aspect'];
  let theme = '@theme inline {\\n';
  for (const n of names) {
    const base = n.slice(2);
    const key = NS.indexOf(base.split('-')[0]) !== -1 ? '--' + base : '--color-' + base;
    theme += '  ' + key + ': var(' + n + ');\\n';
  }
  theme += '}\\n';
  const imp = s.match(/@import\\s+['"]tailwindcss['"][^;]*;/);
  if (imp) s = s.replace(imp[0], imp[0] + '\\n' + theme); else s = theme + s;
  try { fs.writeFileSync(f, s); healed++; console.log('TAILWIND_THEME_INJECTED ' + path.relative(APP_DIR, f) + ' vars=' + names.length); } catch (e) { console.log('TAILWIND_HEAL_WRITE_FAILED'); }
}
console.log('TAILWIND_HEAL_DONE healed=' + healed);
`;

// In-container heal for the mobile ENTRY ROUTE. A web->app conversion routinely
// leaves the Expo template's placeholder `app/index.tsx` ("Welcome to Astra"
// starter) in place while building the real home in `app/(tabs)/index.tsx`.
// Both resolve to "/" in expo-router and the top-level index SHADOWS the tab
// home, so the app opens on the starter splash instead of the real app. When a
// `(tabs)` group with its own index home exists, remove the shadowing starter so
// "/" resolves to the tab navigator's home. A genuine `<Redirect>` entry is left
// untouched. Idempotent: a no-op once the starter is gone (e.g. on resume).
export const MOBILE_ENTRY_HEAL_SCRIPT = `
const fs = require('fs');
const path = require('path');
const APP_DIR = __APPDIR__;
const appRoot = path.join(APP_DIR, 'app');
try {
  const hasTabsHome =
    fs.existsSync(path.join(appRoot, '(tabs)', 'index.tsx')) ||
    fs.existsSync(path.join(appRoot, '(tabs)', 'index.jsx'));
  if (hasTabsHome) {
    for (const name of ['index.tsx', 'index.jsx']) {
      const rootIndex = path.join(appRoot, name);
      if (fs.existsSync(rootIndex)) {
        const cur = fs.readFileSync(rootIndex, 'utf8');
        if (!/Redirect/.test(cur)) {
          fs.unlinkSync(rootIndex);
          console.log('MOBILE_ENTRY_HEALED removed app/' + name + ' (shadowed (tabs) home)');
        }
      }
    }
  }
} catch (e) { console.log('MOBILE_ENTRY_HEAL_ERROR ' + (e && e.message)); }
console.log('MOBILE_ENTRY_HEAL_DONE');
`;

// In-container heal that makes an Expo app's ENTRY MODULE live inside the project.
//
// THE BUG IT FIXES: the Expo templates declare `"main": "expo-router/entry"`, i.e.
// the entry module resolves through `node_modules` — which we SYMLINK to the baked
// read-only template (`/opt/resources/templates/<t>/node_modules`) so a resume
// doesn't have to reinstall 478 MB. Metro then computes the entry's path relative
// to the project root, and because the real file sits OUTSIDE /app it emits a
// bundle URL that escapes the root:
//   <script src="/../opt/resources/templates/mobile-expo/node_modules/expo-router/entry.bundle">
// The browser normalises `/../opt/...` to `/opt/...`, Metro tries to resolve that
// as a module under the project root (`/app/./opt/...`) and answers
//   404 {"type":"UnableToResolveError", ...}
// so NO JavaScript ever reaches the page. Expo server-renders the HTML, so the app
// still LOOKS correct — but React never hydrates, no event handler is ever
// attached, and every tap/click inside the preview does nothing (the reported
// "can't tick the todo checkbox"). It also means `GET / <500` cannot be used as
// proof that an Expo preview works.
//
// THE FIX (the pattern Expo documents for custom/monorepo entries): re-export the
// package entry from a project-local file and point `main` at that. `index.js` is
// inside the root, so Metro emits `/index.bundle` and serves it. Native (Expo Go /
// APK) reads the same `main`, so this is equally valid there — it is a redirection,
// not a web-only shim.
//
// Idempotent: a `main` that already resolves to a file inside the project is left
// alone, so re-running on resume/refine is a no-op. `main` is only rewritten when
// it is a bare PACKAGE specifier (the broken shape); a relative path is already
// project-local. The original specifier is what gets re-exported, so a non-router
// Expo app (`expo/AppEntry.js`) is redirected just as correctly as expo-router.
// Exported for the unit test, which runs this exact script against fixture
// workspaces (the decision table is the whole risk surface: a wrong "already
// local" verdict silently leaves the preview un-clickable).
export const EXPO_LOCAL_ENTRY_SCRIPT = `
const fs = require('fs');
const path = require('path');
const APP_DIR = __APPDIR__;
try {
  const pkgPath = path.join(APP_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
  if (!deps.expo) { console.log('EXPO_ENTRY_SKIP not-expo'); return; }
  const main = typeof pkg.main === 'string' ? pkg.main.trim() : '';
  // Already project-local (relative path, or a bare filename that exists here)?
  const isRelative = main.startsWith('./') || main.startsWith('../');
  const localCandidate = main && !isRelative && !main.includes('/')
    ? fs.existsSync(path.join(APP_DIR, main))
    : false;
  if (!main) { console.log('EXPO_ENTRY_SKIP no-main'); return; }
  if (isRelative || localCandidate) { console.log('EXPO_ENTRY_OK already-local main=' + main); return; }
  // main is a package specifier (e.g. expo-router/entry) → redirect through a
  // project-local file so Metro's entry path stays inside the project root.
  const entryName = 'index.js';
  const entryPath = path.join(APP_DIR, entryName);
  if (!fs.existsSync(entryPath)) {
    fs.writeFileSync(entryPath, "import '" + main + "';\\n");
  }
  pkg.main = entryName;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\\n');
  console.log('EXPO_ENTRY_HEALED main=' + main + ' -> ' + entryName);
} catch (e) { console.log('EXPO_ENTRY_HEAL_ERROR ' + (e && e.message)); }
`;
