// Resume node_modules planning — the pure (no-I/O) half of the resume fast path.
//
// WHY THIS EXISTS. A resumed workspace has NO node_modules: the project volume
// deliberately excludes it (see volume.service dehydrateWorkspace), so every
// resume has to reconstruct the dependency tree before a dev server can boot.
// The cheap way is to point node_modules at the closest BAKED template's
// npm-installed tree (`/opt/resources/templates/<t>/node_modules`, read-only).
//
// That worked only when the app declared NOTHING the template lacks. The check
// was all-or-nothing: a SINGLE extra dependency (a generated app almost always
// adds one — the templates declare 15-28 deps) fell all the way back to
//   cp -a <478 MB>  →  npm install  →  chmod -R a+rX node_modules
// which is minutes of syscall-bound work, and on the VPS every one of those
// syscalls is paid through gVisor.
//
// The fix is a DELTA. Keep using the template's packages, and materialise only
// what's missing:
//   1. probe which declared deps don't resolve against the template  (1 exec)
//   2. npm install JUST those, at their DECLARED ranges, into a scratch
//      prefix (/tmp/astra-deps)                                      (1 exec)
//   3. list the scratch tree's top-level packages the template lacks (1 exec)
//   4. build a real node_modules whose entries are SYMLINKS — one `ln -s` call
//      per group, not per package — pointing at the template for everything it
//      provides and at the scratch tree for the delta                (1 exec)
//
// Step 4 is why this is safe for every framework: the result is an ordinary,
// single, complete node_modules directory (the layout pnpm has shipped for
// years), so Next/webpack and Metro resolve through it with no NODE_PATH
// tricks, and `node_modules/.bin/next` is on the usual path. Nothing writes
// into the read-only template.
//
// DEDUPE RULE: a delta package the template ALSO provides is dropped in favour
// of the template's copy. Two copies of react (one from each tree) resolve to
// different realpaths and break hooks at runtime — a guaranteed failure, versus
// the small risk of a version skew this rule accepts.
//
// Everything here is a pure string builder / parser so it can be unit-tested
// without Docker; pipeline.service.ts is the only I/O driver.

/** npm package name, optionally scoped. Anything else bails to the full path. */
const NPM_NAME_RE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/**
 * A dependency RANGE we are willing to hand to `npm install name@range`.
 * Semver ranges only — a `git:`/`file:`/`https:`/`npm:` alias spec is rejected
 * so the delta never resolves a dependency differently than the app declared.
 */
const SAFE_RANGE_RE = /^[\w.\-+~^*|<>= ]*$/;

/**
 * The three packages `expo start --web` needs. They are added out-of-band by
 * `expo install` (SDK-pinned), never declared in package.json — so the delta
 * must NOT guess a version for them. When one is missing we bail to the full
 * path, which runs the real `expo install`.
 */
export const EXPO_WEB_TRIO = ['react-native-web', 'react-dom', '@expo/metro-runtime'] as const;

/**
 * Scratch prefix for the delta install. Outside /app so it never reaches the
 * volume.
 *
 * T12-D: this used to be `/opt/vessel-agent-deps`. `/opt` is root-owned (created by
 * the base image, never chowned for astra — see sandbox-base/Dockerfile) and
 * the sandbox runs everything as uid 1100 `astra` with CapDrop:ALL, so
 * `mkdir -p /opt/vessel-agent-deps` failed EVERY time with `Permission denied`. Because
 * the mkdir is the first link in a `&&` chain (see buildDeltaInstallScript),
 * that failure took the whole install down with it — not just noise, the delta
 * fast path was 100% dead, silently forcing every resume with a missing
 * dependency onto the slow full path (cp -a the whole template + npm install)
 * that this optimization exists to avoid. `/tmp` is world-writable (mode 1777)
 * in the base image with no chown needed, so this is a pure host-side fix: no
 * sandbox-base rebuild or warm-pool recycle required, and — like the old
 * location — /tmp is per-container and not part of the dehydrated volume, so
 * the "never persisted, always rebuilt on resume" behaviour is unchanged.
 */
export const DELTA_PREFIX = '/tmp/astra-deps';
export const DELTA_NODE_MODULES = `${DELTA_PREFIX}/node_modules`;

export interface DeclaredDep {
  name: string;
  /** The declared range verbatim (`^3.23.8`); '' when it isn't delta-safe. */
  range: string;
}

export interface DeclaredDeps {
  deps: DeclaredDep[];
  isExpo: boolean;
  /** True when a declared spec is not a plain semver range (git/file/alias). */
  hasUnsafeRange: boolean;
}

/**
 * Read `dependencies` + `devDependencies` off a raw package.json. Returns null
 * when the JSON is unparseable or a dependency name is outside the npm charset
 * — both mean "don't reason about this workspace", so the caller takes the
 * proven full-install path.
 */
export function collectDeclaredDeps(pkgRaw: string): DeclaredDeps | null {
  let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(pkgRaw) as typeof pkg;
  } catch {
    return null;
  }
  const merged = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const deps: DeclaredDep[] = [];
  let hasUnsafeRange = false;
  for (const [name, rawRange] of Object.entries(merged)) {
    if (!NPM_NAME_RE.test(name)) return null;
    const range = typeof rawRange === 'string' ? rawRange.trim() : '';
    if (!SAFE_RANGE_RE.test(range)) {
      hasUnsafeRange = true;
      deps.push({ name, range: '' });
      continue;
    }
    deps.push({ name, range });
  }
  const isExpo = Object.prototype.hasOwnProperty.call(merged, 'expo');
  return { deps, isExpo, hasUnsafeRange };
}

/**
 * ONE shell probe that reports which of `names` fails to resolve under
 * `<workDir>/node_modules`. `[` is a shell builtin, so this is a single exec
 * regardless of how many names are checked (~25 docker execs is itself a
 * measurable slice of a gVisor resume).
 *
 * The trailing sentinel proves the loop ran: a truncated/errored exec must read
 * as "unknown", not as "nothing missing".
 */
export function buildMissingProbeScript(workDir: string, names: string[]): string {
  const list = names.map((n) => `'${n}'`).join(' ');
  return (
    `cd ${workDir} 2>/dev/null || { echo PROBE_NO_WORKDIR; exit 0; }; ` +
    `for n in ${list}; do [ -e "node_modules/$n" ] || echo "MISSING:$n"; done; ` +
    `echo PROBE_DONE`
  );
}

/**
 * Parse the probe output. Returns null when the sentinel is absent (the exec
 * failed / was truncated) so the caller can't mistake it for "all present".
 * Only names we asked about are honoured.
 */
export function parseMissingNames(raw: string, asked: string[]): string[] | null {
  if (!/(^|\n|\r)PROBE_DONE\s*$/.test(raw.trimEnd()) && !raw.includes('PROBE_DONE')) return null;
  if (raw.includes('PROBE_NO_WORKDIR')) return null;
  const askedSet = new Set(asked);
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = /^MISSING:(.+)$/.exec(line.trim());
    if (m && m[1] && askedSet.has(m[1]) && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

export type ResumeDepsMode =
  | { mode: 'symlink' }                                 // template alone is enough
  | { mode: 'delta'; specs: string[]; missing: string[] } // template + a small install
  | { mode: 'full'; reason: string };                   // proven slow path

/**
 * Decide how to reconstruct node_modules from what the probe found.
 *
 * `full` is chosen whenever we cannot be *sure* a delta reproduces what the app
 * declared: an unparseable package.json, a non-semver spec, a missing Expo web
 * package (only `expo install` knows the SDK-correct version), or a delta so
 * large that the template clearly doesn't match the app anyway.
 */
export function planResumeDeps(
  declared: DeclaredDeps | null,
  missing: string[] | null,
  opts: { maxDelta?: number } = {},
): ResumeDepsMode {
  const maxDelta = opts.maxDelta ?? 40;
  if (!declared) return { mode: 'full', reason: 'package_json_unreadable' };
  if (missing === null) return { mode: 'full', reason: 'probe_failed' };
  if (missing.length === 0) return { mode: 'symlink' };
  if (declared.hasUnsafeRange) {
    const unsafeMissing = missing.some(
      (n) => declared.deps.find((d) => d.name === n)?.range === '',
    );
    if (unsafeMissing) return { mode: 'full', reason: 'non_semver_range' };
  }
  if (missing.some((n) => (EXPO_WEB_TRIO as readonly string[]).includes(n))) {
    return { mode: 'full', reason: 'expo_web_dep_missing' };
  }
  if (missing.length > maxDelta) {
    return { mode: 'full', reason: `delta_too_large_${missing.length}` };
  }
  const specs: string[] = [];
  for (const name of missing) {
    const dep = declared.deps.find((d) => d.name === name);
    // An undeclared name can only come from the caller's own heal list; install
    // it bare (npm resolves latest) — that is what the old heal path did too.
    specs.push(dep && dep.range ? `${name}@${dep.range}` : name);
  }
  return { mode: 'delta', specs, missing };
}

/**
 * Install the delta into its own prefix. Deliberately NOT run inside /app: the
 * app's node_modules is (still) the read-only template symlink at this point,
 * and an `npm install` there would clobber it with a partial real directory —
 * the exact failure mode that made the old fast path fragile.
 *
 * `--prefer-offline` uses the image's npm cache when it can; the log tail +
 * explicit `__EXIT=` marker mirror provisionAppDatabase so a VPS run can see
 * what npm actually said (an egress-allowlist miss shows up as a retry storm
 * here, not as a silent stall).
 */
export function buildDeltaInstallScript(specs: string[]): string {
  const args = specs.map((s) => `'${s}'`).join(' ');
  return (
    `mkdir -p ${DELTA_PREFIX} && cd ${DELTA_PREFIX} && ` +
    `{ [ -f package.json ] || printf '%s\\n' '{"name":"astra-resume-delta","private":true}' > package.json; } && ` +
    `npm install --prefer-offline --no-audit --no-fund --loglevel=error ${args} ` +
    `> /tmp/astra-delta-install.log 2>&1; ` +
    `echo "__EXIT=$?"; tail -12 /tmp/astra-delta-install.log 2>/dev/null || true`
  );
}

/** True when the delta install reported success. */
export function deltaInstallOk(raw: string): boolean {
  return /__EXIT=0(\s|$)/m.test(raw);
}

/**
 * List the delta tree's top-level packages that the template does NOT already
 * provide (the dedupe rule). Scoped packages are reported per-package
 * (`@scope/name`) so the farm can splice a single package into an existing
 * scope. One exec; `$T` is the template tree resolved through the current
 * node_modules symlink.
 */
export function buildDeltaListScript(workDir: string): string {
  return (
    `T="$(readlink -f ${workDir}/node_modules 2>/dev/null)"; ` +
    `[ -n "$T" ] || { echo LIST_NO_TEMPLATE; exit 0; }; ` +
    `cd ${DELTA_NODE_MODULES} 2>/dev/null || { echo LIST_NO_DELTA; exit 0; }; ` +
    `for e in *; do ` +
    `[ -e "$e" ] || continue; ` +
    `case "$e" in ` +
    `@*) for p in "$e"/*; do [ -e "$p" ] || continue; [ -e "$T/$p" ] || echo "NEW:$p"; done;; ` +
    `.*) continue;; ` +
    `*) [ -e "$T/$e" ] || echo "NEW:$e";; ` +
    `esac; done; ` +
    `echo LIST_DONE`
  );
}

/** Parse buildDeltaListScript output; null when the sentinel is missing. */
export function parseDeltaNewPackages(raw: string): string[] | null {
  if (!raw.includes('LIST_DONE')) return null;
  if (raw.includes('LIST_NO_TEMPLATE') || raw.includes('LIST_NO_DELTA')) return null;
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = /^NEW:(.+)$/.exec(line.trim());
    if (!m || !m[1]) continue;
    const name = m[1];
    if (!NPM_NAME_RE.test(name)) continue; // never interpolate an odd name into the farm
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * Build the farm: replace `<workDir>/node_modules` (the read-only template
 * symlink) with a REAL directory holding
 *   • a SYMLINK per template package, and
 *   • a COPY per delta package.
 *
 * Why symlinks for the template: `cp -a` of the whole template is ~478 MB of
 * overlayfs writes (minutes under gVisor) and forces a follow-up `chmod -R` over
 * ~150k files. Linking is ~6 processes total, because each `ln -s` takes MANY
 * targets at once (`ln -s <dir>/* <destdir>/`) rather than one fork per package.
 *
 * Why COPIES for the delta, even though a symlink would be cheaper: Metro
 * (Expo web) only serves files under a watched root. Empirically it follows the
 * per-package links into the template happily — that tree is one of its roots —
 * but a delta symlinked out to DELTA_PREFIX is a SECOND external root it
 * never watches, and every import of a delta package dies with "could not be
 * found within the project". Copying the delta keeps those files inside the
 * project, so Metro and webpack both resolve them with no config. The delta is
 * a handful of packages, so this is seconds — the cost being avoided is the
 * template copy, not this one.
 *
 * Ordering notes:
 *   • `.bin` must be a REAL directory: the template's shims and the delta's
 *     shims both have to appear in it, and it is what `npm run dev` resolves
 *     `next`/`vite`/`expo` through. Delta shims are copied with `cp -a` so their
 *     RELATIVE link text (`../pkg/cli.js`) resolves inside the farm.
 *   • A scope directory (`@babel`) is linked wholesale, which is fine until a
 *     delta package needs to live in that same scope — then the scope is
 *     re-created as a real directory holding both sides.
 *   • The swap is last (`mv`), so an aborted run leaves the working template
 *     symlink untouched rather than a half-built tree.
 */
export function buildSymlinkFarmScript(args: {
  workDir: string;
  /** Delta packages to splice in (`name` or `@scope/name`), already deduped. */
  deltaPackages: string[];
}): string {
  const { workDir, deltaPackages } = args;
  const scopes = [...new Set(deltaPackages.filter((p) => p.startsWith('@')).map((p) => p.split('/')[0]))];
  const pkgList = deltaPackages.map((p) => `'${p}'`).join(' ');
  const scopeList = scopes.map((s) => `'${s}'`).join(' ');

  // `splice` adds the delta into an EXISTING node_modules directory; both shapes
  // below share it. `hasbins` is the swap/accept gate.
  //
  // The two shapes matter: node_modules is the template SYMLINK on a fresh
  // resume, but a REAL directory once a farm has already been built — which is
  // exactly what the readiness heal hits when it adds a late-discovered package.
  // Dereferencing node_modules in that state resolves to node_modules ITSELF, so
  // a single code path would link every entry to itself and destroy the tree.
  return [
    `cd ${workDir} || { echo FARM_NO_WORKDIR; exit 0; }`,
    `D=${DELTA_NODE_MODULES}`,
    `[ -d "$D" ] || { echo FARM_NO_DELTA; exit 0; }`,
    `hasbins() { [ -e "$1/.bin/next" ] || [ -e "$1/.bin/expo" ] || [ -e "$1/.bin/vite" ] || ` +
      `[ -d "$1/next" ] || [ -d "$1/expo" ]; }`,
    `splice() { N="$1"; ` +
      // A scope linked wholesale from the template can't take a new sibling —
      // re-create it as a real directory holding links to the template's members.
      (scopes.length
        ? `for s in ${scopeList}; do ` +
          `if [ -L "$N/$s" ]; then TS="$(readlink -f "$N/$s" 2>/dev/null)"; rm -f "$N/$s"; mkdir -p "$N/$s"; ` +
          `[ -n "$TS" ] && ln -s "$TS"/* "$N/$s/" 2>/dev/null || true; fi; ` +
          `mkdir -p "$N/$s"; done; `
        : '') +
      // COPY (not link) — see the Metro note above. `cp -a` keeps modes so a
      // package shipping its own binary stays executable.
      `for p in ${pkgList}; do rm -rf "$N/$p"; cp -a "$D/$p" "$N/$p" 2>/dev/null || true; done; ` +
      // Delta shims last so a delta-provided binary wins over a stale template
      // one. Copied, so their relative link text resolves inside this tree.
      `mkdir -p "$N/.bin"; cp -a "$D"/.bin/. "$N/.bin/" 2>/dev/null || true; }`,
    `if [ -L node_modules ]; then ` +
      `T="$(readlink -f node_modules 2>/dev/null)"; ` +
      `[ -n "$T" ] && [ -d "$T" ] || { echo FARM_NO_TEMPLATE; exit 0; }; ` +
      `rm -rf node_modules.farm; mkdir -p node_modules.farm; ` +
      // One process for every non-dot top-level entry the template provides.
      `ln -s "$T"/* node_modules.farm/ 2>/dev/null || true; ` +
      // .bin is merged, so it must be real rather than a link to the template's.
      `mkdir -p node_modules.farm/.bin; ln -s "$T"/.bin/* node_modules.farm/.bin/ 2>/dev/null || true; ` +
      `splice node_modules.farm; ` +
      // Swap last: an aborted run leaves the working template symlink untouched.
      `if hasbins node_modules.farm; then rm -f node_modules; mv node_modules.farm node_modules && echo FARM_OK; ` +
      `else rm -rf node_modules.farm; echo FARM_NO_BINS; fi; ` +
      `elif [ -d node_modules ]; then ` +
      // Already a real tree (a previous farm, or a materialized install): splice
      // in place, since there is no template symlink left to rebuild from.
      `splice node_modules; ` +
      `if hasbins node_modules; then echo FARM_OK; else echo FARM_NO_BINS; fi; ` +
      `else echo FARM_NO_TEMPLATE; fi`,
  ].join('; ');
}

/** True when the farm was built AND swapped in. */
export function farmOk(raw: string): boolean {
  return /FARM_OK(\s|$)/m.test(raw);
}
