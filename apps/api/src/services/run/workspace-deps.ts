// NODE_MODULES, AND THE FOUR WAYS A WORKSPACE ARRIVES WITHOUT ONE THAT WORKS.
//
// The baked template's `node_modules` is shared and READ-ONLY, and a workspace
// gets it as a symlink. That is what makes staging fast and it is also why every
// function here exists: the symlink has to be materialised before anything can
// write into it, a resume has to reconcile the delta between what the template
// has and what the app now declares, and an `npm install` that walks the 478 MB
// shared tree collects EPERM instead of installing anything.
//
// The heals are the other half: an import the model wrote that resolves to
// nothing, a Tailwind v4 theme block in a v3 project, an Expo entry point the
// package.json does not name. Each is idempotent, each is skipped on a resume
// that has already run it, and none of them invents a dependency — a missing
// package is installed at a PINNED version or reported, never guessed at
// `latest`, because `latest` is how a v5 zustand breaks a v4 store.

import { isBuiltin } from 'node:module';

import {
  EXPO_WEB_TRIO,
  buildDeltaInstallScript,
  buildDeltaListScript,
  buildMissingProbeScript,
  buildSymlinkFarmScript,
  collectDeclaredDeps,
  deltaInstallOk,
  farmOk,
  parseDeltaNewPackages,
  parseMissingNames,
  planResumeDeps,
} from '../sandbox/resume-deps.js';
import {
  EXPO_LOCAL_ENTRY_SCRIPT,
  IMPORT_HEAL_SCRIPT,
  MOBILE_ENTRY_HEAL_SCRIPT,
  TAILWIND_HEAL_SCRIPT,
  buildDepScanScript,
  parseScannedMissingSpecs,
} from '../sandbox/heal-scripts.js';
import { parseSupervisableLaunch } from '../sandbox/pipeline.service.js';
import type { DevServerStrategy } from '../sandbox/dev-server.strategy.js';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type WorkspaceDepsDeps = Pick<
  SandboxPipelineService,
  | 'config'
  | 'installResumeDeltaPackages'
  | 'log'
  | 'makeExec'
  | 'pickTemplateForWorkspace'
>;

/** 'zustand/middleware' -> 'zustand'; '@scope/pkg/sub' -> '@scope/pkg'; local -> null. */
export function basePackageName(spec: string): string | null {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) return null;
  const parts = spec.split('/');
  if (spec.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  return parts[0] ?? null;
}

/** Extract sanitised npm package names from a bundler "module not found" page. */
export function extractMissingModules(deps: WorkspaceDepsDeps, body: string): string[] {
  const out = new Set<string>();
  const add = (raw: string | undefined): void => {
    if (!raw) return;
    const pkg = basePackageName(raw);
    // Strict npm package-name allowlist — never pass arbitrary source-derived
    // text into a shell `npm install`. Node built-ins (path, url, ...) are
    // auto-polyfilled by the bundler and must never be npm-installed.
    if (pkg && !isBuiltin(pkg) && /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(pkg)) out.add(pkg);
  };
  // webpack / Next.js phrasing.
  const re = /(?:Can't resolve|Cannot find module|Module not found:[^'"]*?)['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) add(m[1]);
  // Metro / Expo phrasing: `Unable to resolve module zustand from …` (the
  // specifier is often unquoted), or quoted variants.
  const metro = /Unable to resolve module\s+['"]?([@\w./-]+)['"]?/g;
  while ((m = metro.exec(body)) !== null) add(m[1]);
  return [...out];
}

/**
 * Pick the baked template whose stack best matches the app's package.json, so a
 * resume seeds the node_modules that needs the smallest delta install. Any
 * Next.js template already carries next+react+the common UI deps, so a
 * mismatch among the web templates still saves almost the whole install.
 *
 * The motion/3D (`web-experience`) check sits right after the Expo one: those
 * deps (three / @react-three/fiber / gsap / motion / framer-motion) exist in NO
 * other template, so a workspace that DECLARES them would otherwise be seeded a
 * node_modules missing its heaviest packages. Only a declared motion dep hits
 * this branch, so a plain DB app still lands on web-crud-db.
 */
export function pickTemplateForWorkspace(deps: WorkspaceDepsDeps, pkgRaw: string): string {
  try {
    const pkg = JSON.parse(pkgRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    if (deps['expo']) return 'mobile-expo';
    if (
      deps['three'] ||
      deps['@react-three/fiber'] ||
      deps['gsap'] ||
      deps['motion'] ||
      deps['framer-motion']
    ) {
      return 'web-experience';
    }
    if (deps['recharts']) return 'web-dashboard';
    if (deps['drizzle-orm'] || deps['@neondatabase/serverless'] || deps['pg'] || deps['postgres']) {
      return 'web-crud-db';
    }
    return 'web-blank';
  } catch {
    return 'web-blank';
  }
}

/**
 * If `workDir/node_modules` is a symlink (the baked-template seed points it at
 * the read-only /opt/templates/<id>/node_modules), replace it with a hardlink
 * copy so a subsequent `npm install` adds to a real, complete directory instead
 * of clobbering the symlink and losing every baked package. Hardlinks are
 * instant and share storage (same filesystem), so this keeps the template-first
 * speed win. Best-effort: any failure leaves the symlink as-is.
 */
/**
 * When `workDir/node_modules` is ABSENT (a resumed workspace — node_modules is
 * excluded from the project volume), symlink it to the closest baked template's
 * node_modules (`/opt/resources/templates/<name>/node_modules`, npm-installed at
 * image-build time). Mirrors what `stageStarterTemplate` does at generation but
 * which the resume path never runs — so the install in bootPreviewBestEffort
 * becomes a fast DELTA reconcile (materializeNodeModulesIfSymlinked then copies
 * the symlink to a real, writable dir) instead of a multi-minute full install.
 * Best-effort: any failure leaves node_modules absent and the full-install
 * fallback runs exactly as before.
 */
export async function seedResumeNodeModulesFromTemplate(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  workDir: string,
): Promise<void> {
  try {
    // Only when node_modules is genuinely missing. Present (a generation run,
    // or a symlink already seeded upstream) → nothing to do. `-e` also catches
    // an existing (possibly broken) symlink so we never clobber one.
    const present =
      (await exec(`test -e ${workDir}/node_modules && echo y || echo n`)).trim() === 'y';
    if (present) return;
    const pkgRaw = await exec(`cat ${workDir}/package.json 2>/dev/null || echo '{}'`);
    const template = deps.pickTemplateForWorkspace(pkgRaw);
    const src = `/opt/resources/templates/${template}/node_modules`;
    const out = (
      await exec(
        `if [ -d "${src}" ]; then ln -sfn "${src}" "${workDir}/node_modules" && echo LINKED; else echo NO_TEMPLATE; fi`,
      )
    ).trim();
    deps.log.info(
      { workDir, template, out: out.slice(-40) },
      'resume_node_modules_seeded_from_template',
    );
  } catch (err) {
    deps.log.warn({ err, workDir }, 'resume_node_modules_seed_failed');
  }
}

/**
 * Install `specs` into the resume delta prefix and re-splice the symlink farm so
 * `<workDir>/node_modules` exposes template + delta as one tree. Used both by the
 * resume reconcile and by the readiness heal (an undeclared bare import), because
 * both must add packages WITHOUT writing through the read-only template symlink.
 *
 * Returns false on any failure — the caller falls back to the path that predates
 * this (materialize + install), so a delta that can't be built never leaves the
 * workspace un-bootable.
 */
export async function installResumeDeltaPackages(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  workDir: string,
  specs: string[],
): Promise<boolean> {
  if (specs.length === 0) return false;
  const installOut = await exec(buildDeltaInstallScript(specs));
  if (!deltaInstallOk(installOut)) {
    deps.log.warn({ projectId, specs, tail: installOut.slice(-800) }, 'resume_delta_install_failed');
    return false;
  }
  const newPkgs = parseDeltaNewPackages(await exec(buildDeltaListScript(workDir)));
  if (!newPkgs || newPkgs.length === 0) {
    deps.log.warn({ projectId, specs }, 'resume_delta_list_empty');
    return false;
  }
  const farmOut = await exec(buildSymlinkFarmScript({ workDir, deltaPackages: newPkgs }));
  if (!farmOk(farmOut)) {
    deps.log.warn(
      { projectId, packages: newPkgs.length, out: farmOut.slice(-400) },
      'resume_delta_farm_failed',
    );
    return false;
  }
  deps.log.info({ projectId, packages: newPkgs.length }, 'resume_delta_farm_ok');
  return true;
}

/**
 * node_modules reconcile against the baked template. Returns true when the
 * workspace's dependency tree is ready to boot a dev server WITHOUT the
 * expensive path (the ~478 MB `cp -a` materialize + blanket `npm install` +
 * recursive `chmod -R`).
 *
 * Named for resume because that is where it started, but it now runs on the
 * GENERATION preview boot too: `stageStarterTemplate` leaves node_modules as the
 * same read-only template symlink the resume seed creates, so the same probe →
 * delta → farm sequence applies and a generation no longer pays the full copy
 * (33 s standard / 85 s on the 3D template) just to reach a dev server.
 *
 * Two ways that can be true:
 *   • `symlink` — every declared dependency already resolves against the baked
 *     template the seed symlinked in, so there is nothing to do at all.
 *   • `delta`   — a few declared packages are missing, so install JUST those (at
 *     their DECLARED ranges, into their own prefix) and splice them into a
 *     symlink farm over the template. The result is an ordinary complete
 *     node_modules, so Next/webpack and Metro resolve normally.
 *
 * Returns false — the caller then takes the proven full path — for anything we
 * cannot reproduce faithfully: an unreadable package.json, a non-semver spec, a
 * missing SDK-pinned Expo web package, a delta big enough to mean the template
 * simply doesn't match this app, or any step of the delta failing. Generation
 * saves every healed dep into package.json, so on resume the declared set is the
 * authoritative "what this app needs" list.
 *
 * See resume-deps.ts for the (unit-tested) script builders and the dedupe rule.
 */
export async function reconcileResumeNodeModules(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  workDir: string,
): Promise<boolean> {
  try {
    const pkgRaw = await exec(`cat ${workDir}/package.json 2>/dev/null || echo '{}'`);
    const declared = collectDeclaredDeps(pkgRaw);
    const names = declared ? declared.deps.map((d) => d.name) : [];
    // `expo start --web` needs these three; `expo install` adds them out-of-band
    // so they may not appear in package.json — probe them explicitly for a mobile
    // app (a miss forces the full path, which runs the real `expo install`).
    if (declared?.isExpo) {
      for (const n of EXPO_WEB_TRIO) if (!names.includes(n)) names.push(n);
    }
    const missing = names.length
      ? parseMissingNames(await exec(buildMissingProbeScript(workDir, names)), names)
      : null;
    const plan = planResumeDeps(declared, missing);

    if (plan.mode === 'symlink') {
      deps.log.info({ projectId }, 'resume_node_modules_symlink_fast_path');
      return true;
    }
    if (plan.mode === 'full') {
      deps.log.info(
        { projectId, reason: plan.reason, missing: missing?.slice(0, 20) },
        'resume_node_modules_full_path',
      );
      return false;
    }
    deps.log.info(
      { projectId, missing: plan.missing, specs: plan.specs },
      'resume_node_modules_delta_start',
    );
    const ok = await deps.installResumeDeltaPackages(exec, projectId, workDir, plan.specs);
    if (ok) deps.log.info({ projectId, count: plan.specs.length }, 'resume_node_modules_delta_fast_path');
    return ok;
  } catch (err) {
    deps.log.warn({ err, projectId, workDir }, 'resume_node_modules_reconcile_failed');
    return false;
  }
}

export async function materializeNodeModulesIfSymlinked(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  workDir: string,
): Promise<void> {
  try {
    // Real recursive copy (cp -a), NOT a hardlink (cp -al): the baked
    // node_modules lives in a read-only LOWER overlay layer and /app is the
    // upper layer, so overlayfs rejects cross-layer hardlinks even though both
    // report the same st_dev. Copy into a temp dir, verify it actually has the
    // `next`/`react` packages, THEN swap — so a partial copy never replaces a
    // working symlink with a broken real dir. node_modules is excluded from the
    // dehydrate (volume.service), so the copy never bloats the project volume.
    const out = (
      await exec(
        `cd ${workDir} && if [ -L node_modules ]; then ` +
          `T="$(readlink -f node_modules)"; ` +
          `if [ -d "$T" ]; then ` +
          `rm -rf .node_modules.real 2>/dev/null; cp -a "$T" .node_modules.real 2>/dev/null; ` +
          `if [ -d .node_modules.real/next ] || [ -e .node_modules.real/.bin/next ]; then ` +
          `rm -f node_modules && mv .node_modules.real node_modules && echo MATERIALIZED; ` +
          `else rm -rf .node_modules.real 2>/dev/null; echo MATERIALIZE_FAILED; fi; ` +
          `else echo MATERIALIZE_NO_TARGET; fi; ` +
          `else echo NOT_SYMLINK; fi`,
      )
    ).trim();
    if (out.endsWith('MATERIALIZED')) {
      deps.log.info({ workDir }, 'preview_node_modules_materialized');
    } else if (out.endsWith('MATERIALIZE_FAILED') || out.endsWith('MATERIALIZE_NO_TARGET')) {
      deps.log.warn({ workDir, out }, 'preview_node_modules_materialize_failed');
    }
  } catch (err) {
    deps.log.warn({ err, workDir }, 'preview_node_modules_materialize_error');
  }
}

/**
 * Install every bare npm import the generated app uses that is missing from
 * node_modules — pinning known breaking-major packages
 * (PINNED_HEAL_DEP_VERSIONS) to a compatible version. Runs DEP_SCAN_SCRIPT
 * inside the container (base64-piped, so no shell-escaping of the import
 * regex). Best-effort: a failure is logged and the readiness wait (with its
 * own heal) still runs.
 *
 * `templateBacked` routes the INSTALL, not the scan. When node_modules is a
 * symlink/farm over the read-only baked template, the scanner only reports the
 * gaps and they are installed into the resume delta prefix and spliced into the
 * farm — an in-app `npm install` there would reify the farm's per-package
 * symlinks into registry downloads of the entire tree.
 */
export async function ensureCompatibleDeps(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  containerId: string,
  workDir = '/app',
  templateBacked = false,
): Promise<void> {
  const script = buildDepScanScript({ workDir, install: !templateBacked });
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  try {
    const out = await exec(
      `echo ${b64} | base64 -d > /tmp/md-dep-scan.cjs && cd ${workDir} && node /tmp/md-dep-scan.cjs 2>&1 | tail -40; rm -f /tmp/md-dep-scan.cjs`,
    );
    if (templateBacked) {
      const specs = parseScannedMissingSpecs(out);
      if (specs === null) {
        deps.log.warn({ projectId, containerId, tail: out.slice(-400) }, 'preview_dep_scan_incomplete');
        return;
      }
      if (specs.length === 0) return;
      const ok = await deps.installResumeDeltaPackages(exec, projectId, workDir, specs);
      deps.log.info({ projectId, containerId, specs, ok }, 'preview_dep_scan_via_delta');
      return;
    }
    const grab = (re: RegExp): string[] => (out.match(re) || []).map((s) => s.split(' ')[1] ?? '');
    const installed = grab(/INSTALLED \S+/g);
    const failed = grab(/INSTALL_FAILED \S+/g);
    if (installed.length || failed.length) {
      deps.log.info(
        { projectId, containerId, installed, failed },
        'preview_dep_scan_installed_missing',
      );
    }
    // Wholesale failure (everything failed, nothing installed) is a SYSTEMIC
    // cause — no registry/network reachable, or no write perms as the sandbox
    // uid — not a per-package problem. Surface the npm reason we now capture
    // plus the failed count so it's actionable instead of an opaque list of 18.
    if (failed.length > 0 && installed.length === 0) {
      const sampleReason =
        (out.match(/INSTALL_FAILED \S+ :: (.+)/) || [])[1] || 'no npm error captured';
      deps.log.warn(
        { projectId, containerId, failedCount: failed.length, sampleReason },
        'preview_dep_scan_all_failed',
      );
    }
  } catch (err) {
    deps.log.warn({ err, projectId, containerId }, 'preview_dep_scan_failed');
  }
}

/**
 * Heal the generated app's broken `@/` imports (wrong casing / missing module)
 * before the dev server boots — see IMPORT_HEAL_SCRIPT. Best-effort: never
 * throws, never touches an import that already resolves.
 */
export async function healGeneratedImports(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  containerId: string,
  workDir = '/app',
): Promise<void> {
  const script = IMPORT_HEAL_SCRIPT.replace('__APPDIR__', JSON.stringify(workDir));
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  try {
    const out = await exec(
      `echo ${b64} | base64 -d > /tmp/md-import-heal.cjs && cd ${workDir} && node /tmp/md-import-heal.cjs 2>&1 | tail -120; rm -f /tmp/md-import-heal.cjs`,
    );
    const count = (re: RegExp): number => (out.match(re) || []).length;
    const fixed = count(/IMPORT_FIXED /g);
    const stubbed = count(/IMPORT_STUBBED /g);
    const missing = count(/IMPORT_MISSING /g);
    const exportHealed = count(/IMPORT_EXPORT_HEALED /g);
    // PASS 3 — components used in JSX but never imported (the ReferenceError
    // that renders "something went wrong"); an import was injected from src.
    const compHealed = count(/IMPORT_COMPONENT_HEALED /g);
    if (fixed || stubbed || missing || exportHealed || compHealed) {
      deps.log.info(
        { projectId, containerId, fixed, stubbed, missing, exportHealed, compHealed },
        'preview_import_heal',
      );
    }
  } catch (err) {
    deps.log.warn({ err, projectId, containerId }, 'preview_import_heal_failed');
  }
}

/**
 * Heal a Tailwind v4 globals.css that @apply-s colour utilities without an
 * @theme block — see TAILWIND_HEAL_SCRIPT. Best-effort; only touches v4 files
 * missing @theme, so a correctly-generated app is untouched.
 */
export async function healTailwindV4Theme(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  containerId: string,
  workDir = '/app',
): Promise<void> {
  const script = TAILWIND_HEAL_SCRIPT.replace('__APPDIR__', JSON.stringify(workDir));
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  try {
    const out = await exec(
      `echo ${b64} | base64 -d > /tmp/md-tw-heal.cjs && cd ${workDir} && node /tmp/md-tw-heal.cjs 2>&1 | tail -20; rm -f /tmp/md-tw-heal.cjs`,
    );
    const injected = (out.match(/TAILWIND_THEME_INJECTED /g) || []).length;
    if (injected) {
      deps.log.info({ projectId, containerId, injected }, 'preview_tailwind_heal');
    }
  } catch (err) {
    deps.log.warn({ err, projectId, containerId }, 'preview_tailwind_heal_failed');
  }
}

/**
 * Heal the mobile ENTRY ROUTE — remove a leftover Expo-template `app/index.tsx`
 * starter that shadows the real `app/(tabs)/index.tsx` home (see
 * MOBILE_ENTRY_HEAL_SCRIPT). Best-effort; only deletes a non-Redirect index
 * when a `(tabs)` home exists, so a correctly-built app is untouched.
 */
export async function healExpoEntryRoute(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  containerId: string,
  workDir = '/app',
): Promise<void> {
  const script = MOBILE_ENTRY_HEAL_SCRIPT.replace('__APPDIR__', JSON.stringify(workDir));
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  try {
    const out = await exec(
      `echo ${b64} | base64 -d > /tmp/md-entry-heal.cjs && cd ${workDir} && node /tmp/md-entry-heal.cjs 2>&1 | tail -10; rm -f /tmp/md-entry-heal.cjs`,
    );
    if (/MOBILE_ENTRY_HEALED /.test(out)) {
      deps.log.info({ projectId, containerId }, 'preview_mobile_entry_heal');
    }
  } catch (err) {
    deps.log.warn({ err, projectId, containerId }, 'preview_mobile_entry_heal_failed');
  }
}

/**
 * Make an Expo app's entry module resolve INSIDE the project root, so Metro's
 * bundle URL doesn't escape it and 404 (see EXPO_LOCAL_ENTRY_SCRIPT for the full
 * mechanism). Without this the preview renders — Expo server-renders the HTML —
 * but its JS bundle 404s, so React never hydrates and NOTHING in the app can be
 * clicked.
 *
 * Returns true when it changed the workspace, so the caller can drop Metro's
 * `.expo` cache: the cache holds the resolved entry from the previous boot, and
 * serving that would re-emit the escaping URL we just fixed.
 *
 * Idempotent + best-effort: a `main` that is already project-local is left alone,
 * and any failure leaves the app exactly as it was (the preview is then no worse
 * than before this heal existed).
 */
export async function ensureExpoProjectLocalEntry(
  deps: WorkspaceDepsDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  containerId: string,
  workDir = '/app',
): Promise<boolean> {
  const script = EXPO_LOCAL_ENTRY_SCRIPT.replace('__APPDIR__', JSON.stringify(workDir));
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  try {
    const out = await exec(
      `echo ${b64} | base64 -d > /tmp/md-expo-entry.cjs && cd ${workDir} && ` +
        `node /tmp/md-expo-entry.cjs 2>&1 | tail -6; rm -f /tmp/md-expo-entry.cjs`,
    );
    if (/EXPO_ENTRY_HEALED /.test(out)) {
      deps.log.info({ projectId, containerId, workDir, out: out.trim().slice(-120) }, 'preview_expo_local_entry_healed');
      return true;
    }
    if (/EXPO_ENTRY_HEAL_ERROR/.test(out)) {
      deps.log.warn({ projectId, containerId, out: out.trim().slice(-200) }, 'preview_expo_local_entry_error');
    }
    return false;
  } catch (err) {
    deps.log.warn({ err, projectId, containerId }, 'preview_expo_local_entry_failed');
    return false;
  }
}

/** True when the workspace is an Expo (React Native) project — package.json lists `expo`. */
export async function isExpoApp(
  exec: (cmd: string) => Promise<string>,
  workDir = '/app',
): Promise<boolean> {
  try {
    const out = await exec(`cat ${workDir}/package.json 2>/dev/null || true`);
    const pkg = JSON.parse(out) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean(pkg.dependencies?.expo || pkg.devDependencies?.expo);
  } catch {
    return false;
  }
}

/**
 * Re-point a dev-server strategy from the default `/app` workspace to `workDir`
 * (e.g. `/app/website` for the web app of a dual web+mobile run). chooseDevServer
 * / commandFromTechStack hardcode `/app` in both `cwd` and the shell command
 * (`/app/frontend`, `/app/.dev.log`, …); this rewrites those literal `/app`
 * references so the same strategy boots from the named subfolder. A no-op when
 * workDir is `/app`.
 */
export function retargetStrategyCwd(strategy: DevServerStrategy, workDir: string): DevServerStrategy {
  if (workDir === '/app' || !strategy.command) return strategy;
  return {
    ...strategy,
    cwd: strategy.cwd === '/app' ? workDir : strategy.cwd.replace(/^\/app(\/|$)/, `${workDir}$1`),
    command: strategy.command.replace(/\/app(?=\/|\s|$)/g, workDir),
  };
}

/**
 * Launch the dev server under the in-container supervisor (dev-server.sh)
 * baked into the sandbox image, so a crashed dev server restarts itself with
 * no docker-exec from the host (TASK 1.2). The raw command is written to a
 * file and the supervisor reads it from there — keeping 'npm run dev' out of
 * the supervisor's argv so the missing-dep heal's `pkill -f 'npm run dev'`
 * hits only the real server, never the supervisor.
 *
 * Falls back to the legacy fire-and-forget launch when the image predates the
 * supervisor or the command can't be parsed, so an un-rebuilt warm image still
 * serves a preview. Returns whether supervision is active (the heal path must
 * NOT re-exec under supervision — the supervisor handles the restart).
 */
export async function launchSupervisedDevServer(
  exec: (cmd: string) => Promise<string>,
  strategy: DevServerStrategy,
): Promise<{ supervised: boolean }> {
  const parsed = parseSupervisableLaunch(strategy.command);
  const hasSupervisor =
    !!parsed &&
    (await exec('test -x /usr/local/bin/dev-server.sh && echo yes || echo no')).trim().endsWith('yes');
  if (!parsed || !hasSupervisor) {
    await exec(`cd ${strategy.cwd} && ${strategy.command}`);
    return { supervised: false };
  }
  const cmdFile = `${strategy.cwd}/.dev-server.cmd`;
  const b64 = Buffer.from(parsed.inner, 'utf8').toString('base64');
  await exec(`printf %s '${b64}' | base64 -d > ${cmdFile}`);
  await exec(
    `cd ${strategy.cwd} && nohup sh /usr/local/bin/dev-server.sh ` +
      `${strategy.cwd} ${parsed.logFile} ${cmdFile} > /dev/null 2>&1 &`,
  );
  return { supervised: true };
}

/**
 * Last few dev-server log lines, for a `failed` readiness payload.
 *
 * One-shot and best-effort — deliberately NOT `tailDevLogs`, which is a
 * streaming generator built for the live log route. Here the process has
 * already given up waiting; all that is wanted is the tail that explains why,
 * and an empty string is an acceptable answer.
 */
export async function readDevLogTail(deps: WorkspaceDepsDeps, containerId: string, lines = 5): Promise<string> {
  const paths = ['/app/.dev.log', '/app/website/.dev.log'];
  try {
    const out = await deps.makeExec(containerId)(
      paths.map((p) => `[ -f ${p} ] && tail -n ${lines} ${p}`).join('; ') + '; true',
    );
    return out.trim().slice(-2000);
  } catch {
    return '';
  }
}
