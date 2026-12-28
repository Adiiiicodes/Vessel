// PHASE 5 — BOOT: get a dev server up, and know whether it is actually serving.
//
// The longest phase and the one with the most ways to look fine while being
// broken, which is why almost every step here ends in a MEASUREMENT rather than
// an assumption.
//
// A dead dev server used to pass as a clean build. A `next dev` whose `.next`
// had been clobbered by a stray production build answers `GET /` with 200 for the
// rest of its life while every `/_next/static` chunk 404s — so "the port
// answers" was never evidence that the preview works. `/tmp` in the sandbox is
// `noexec`, npm's PATH fallback reaches the PARENT workspace's `.bin`, a
// node_modules symlink into a read-only template has to be materialised before
// anything can write to it, and an Expo app needs a local entry point that its
// own package.json may not name. Each of those is a step in here, and each one
// is here because a workspace that skipped it booted into something that looked
// like success.
//
// `resume` is a set of fast paths, not a different boot: it skips the work a
// generation already did on this exact, unchanged code — the node_modules
// materialise, the idempotent import and tailwind heals, the Neon push when the
// schema hash has not moved — which is what turns a four-to-five minute resume
// stall into a usable one.

import { buildMobilePreviewUrl, buildPreviewUrl } from '../../utils/preview-url.util.js';
import { MOBILE_DEV_SERVER_PORT } from '../sandbox/container-launcher.js';
import {
  appHealthPath,
  applyDevServerAllowedHosts,
  deriveFrameworkHint,
  pinDevServerToInternalPort,
  type DevServerStrategy,
  type FrameworkHint,
} from '../sandbox/dev-server.strategy.js';
import { PINNED_HEAL_DEP_VERSIONS } from '../sandbox/heal-pins.js';
import type { PreviewLane, SandboxPipelineService } from '../sandbox/pipeline.service.js';
import type { ContainerState } from '../sandbox/sandbox.types.js';
import { SEED_TIMEOUT_MS, seedAppOnce } from '../sandbox/schema-apply.js';
import { describeRecipe, detectStack } from '../sandbox/stack-detector.js';
import { WorkspaceNotBootableError } from '../sandbox/workspace-bootable.js';
import { DUAL_WEB_DIR } from './policy.js';

/**
 * What the boot phase reaches for on the pipeline, and nothing else.
 *
 * Long, and honestly so: this phase is where the workspace stops being
 * files and starts being a running program, and every one of these is a
 * step that has to happen in the container.
 */
export type BootDeps = Pick<
  SandboxPipelineService,
  | 'bootMobileBackendBestEffort'
  | 'config'
  | 'container'
  | 'detectWorkspaceUser'
  | 'ensureCompatibleDeps'
  | 'ensureExpoProjectLocalEntry'
  | 'healExpoEntryRoute'
  | 'healGeneratedImports'
  | 'healTailwindV4Theme'
  | 'inspectAppDir'
  | 'installResumeDeltaPackages'
  | 'isExpoApp'
  | 'launchSupervisedDevServer'
  | 'log'
  | 'makeExec'
  | 'materializeNodeModulesIfSymlinked'
  | 'probePreviewPortHealthy'
  | 'previewBudgets'
  | 'provisionAppDatabase'
  | 'reachableHost'
  | 'reconcileResumeNodeModules'
  | 'retargetStrategyCwd'
  | 'seedResumeNodeModulesFromTemplate'
  | 'timedStep'
  | 'waitForDevServerReady'
  | 'writeCompanionApiEnv'
>;

/**
 * npm install + start the generated app's dev server, then wait for it to
 * respond. Returns the preview URL, or null if no dev-server strategy matched.
 * Best-effort — callers wrap in try/catch.
 *
 * `workDir` is the app workspace to boot from: `/app` for a single-engine run,
 * `/app/website` for the web app of a dual web+mobile run. Defaults to `/app`.
 */
/**
 * The web lane's "kill whatever dev server is squatting the port" command.
 *
 * It used to end in a bare `pkill -9 node`. That was safe while the in-container
 * agent ran on Bun. The agent is now a NODE process (packages/astra,
 * `node /opt/vessel-agent/dist/main.js serve`) running as the same user, so the
 * blanket kill took the agent down with the dev server: on a first boot that
 * costs a restart, and on a forced restart after a turn it would kill the agent
 * mid-conversation. Node processes are still swept, one by one, and the one
 * whose command line is the harness is spared.
 */
export const AGENT_HARNESS_DIR = '/opt/vessel-agent/';
export const WEB_LANE_KILL_CMD =
  'pkill -9 -f next 2>/dev/null; pkill -9 -f vite 2>/dev/null; pkill -9 -f expo 2>/dev/null; ' +
  `for p in $(pgrep -x node 2>/dev/null); do ` +
  `tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q '${AGENT_HARNESS_DIR}' || kill -9 "$p" 2>/dev/null; ` +
  'done; true';

export async function bootPreviewBestEffort(
  deps: BootDeps,
  containerId: string,
  previewPort: number,
  projectId: string,
  workDir = '/app',
  // RESUME fast paths. When true (only the hydrateAndBootPreview resume caller
  // passes it), the boot skips work that generation already did on this exact,
  // unchanged code — node_modules materialize/chmod (run off the read-only
  // template symlink), the idempotent import/tailwind heals, and the Neon schema
  // push when the schema hash is unchanged — cutting the 4-5 min resume stall.
  resume = false,
  // Host-published backend port (container :5000). Present for ANY run that may
  // carry a companion backend (<workDir>/server) — a greenfield full-stack mobile
  // app, or a partial/extend run for either backend pairing: when that folder
  // exists we provision its DB, write the app's API base URL, and boot it on :5000.
  backendPort?: number,
  // D6: promote that backend to the longer-lived tier (partial/extend runs only).
  liveBackendTier = false,
  // Which preview LANE this boot owns. Everything else about the boot — deps,
  // heals, supervisor, readiness — is identical; the lane only decides which
  // container port the dev server binds, which ContainerState fields the live
  // registration writes, and which public host the returned URL points at.
  //   'web'    — container :3000 → `port` / `previewUrl` → `<projectId>` host.
  //   'mobile' — container :3001 → `mobilePort` / `mobilePreviewUrl`
  //              → `mobile-<projectId>` host. DUAL web+mobile projects only.
  lane: PreviewLane = 'web',
  /**
   * Bypass the double-start guard below and relaunch even though the port is
   * answering.
   *
   * The guard exists to stop us restarting a HEALTHY server. Its test is
   * `GET / < 500`, which is exactly what a LIVE-BUT-STALE server returns: a
   * refinement changed `next.config.mjs` or a dependency, Next read that file
   * once at startup and will never read it again, and the process keeps
   * cheerfully serving the old behaviour. Without this flag the one caller
   * that has positive evidence a restart is required — the changed-path
   * classifier in `dev-server-restart.ts` — is silently turned into a no-op
   * by a guard designed for the opposite situation.
   */
  forceRestart = false,
  /**
   * Fires once, right after `provisionAppDatabase` resolves, with whatever it
   * decided about THIS boot's database — additive and purely observational
   * (never gates anything in this function). Added (night3/admin-db-precedence,
   * 2026-08-05) so `finalizeGeneration`'s web-lane boot can carry the outcome
   * out to `runGenerationInWarmContainer`'s return value and, from there, to
   * the route's post-generation summary — which otherwise has no way to know
   * whether an admin-panel build actually got a real database. Every other
   * caller of this function simply never passes it.
   */
  onDbProvisionOutcome?: (outcome: {
    /** `null` = not known, because a concurrent worker held the provisioning lock. */
    dbProvisioned: boolean | null;
    seedPending: boolean;
  }) => void,
  /**
   * Whether to BLOCK until the dev server actually answers, or return as soon
   * as it has been launched.
   *
   * True everywhere except a wake. A generation must not report a finished
   * preview over a server that is still compiling — the user is watching that
   * build happen, and the URL is the result.
   *
   * A WAKE is the opposite case, and ADR-0003 has the measurement: the whole
   * platform side of a resume is 931 ms, and `devserver_ready` is 94 s of a
   * 96.7 s wake. Blocking on it means "your workspace is awake" takes a minute
   * and a half to say. The proxy already serves a self-refreshing interstitial
   * for an unreachable upstream and kicks a heal, which is exactly the state a
   * just-launched dev server is in — so the wake returns in about a second and
   * the interstitial covers the compile.
   */
  awaitDevServer = true,
): Promise<string | null> {
  const internalPort = lane === 'mobile' ? MOBILE_DEV_SERVER_PORT : 3000;
  // Build the lane's public URL from its own host + host-published port.
  const laneUrl = (port: number): string =>
    (lane === 'mobile' ? buildMobilePreviewUrl : buildPreviewUrl)(projectId, port, {
      hostSuffix: deps.config.preview.hostSuffix,
      publicScheme: deps.config.preview.publicScheme,
      previewBaseUrl: deps.config.docker.previewBaseUrl,
      previewHost: deps.config.docker.previewHost,
    });
  // THE ADDRESS THE PROXY DIALS.
  //
  // When nothing has registered an explicit preview target, the proxy
  // SYNTHESIZES one from this ContainerState — and the host it dials is
  // `containerIp`, defaulting to `127.0.0.1` when the field is absent
  // (preview-proxy.server.ts). Inside the API container 127.0.0.1:3000 is the
  // API ITSELF, so an absent field does not fail loudly: the proxy dials
  // core-services, core-services has no `GET /`, and the user is shown
  // `{"message":"Route GET:/ not found"}` over a dev server that was healthy
  // the whole time.
  //
  // `provisionDevWorkspace` has always written this field — T046 added it
  // there and its own log entry says "the one thing it does that generation
  // does not" — so the dev route's previews worked and NO generation's ever
  // did. Every ContainerState write in this function goes through `laneState`,
  // so resolving the host once here and merging it in fixes all three: the
  // skip-reboot fast path, the launch-and-return wake, and the ready-blocking
  // generation path.
  //
  // Resolved per boot rather than stored anywhere longer-lived, because a
  // container's bridge IP is only true while that container is up — the same
  // reason the proxy's own comment says the synthesized target must always
  // describe the container that exists right now.
  const containerIp = await deps.reachableHost(containerId);
  // The lane's slice of ContainerState. Written through setState, which MERGES —
  // so registering the mobile lane never clobbers the web lane's `port`, and the
  // proxy can resolve both hosts for the same project at the same time.
  const laneState = (port: number): Partial<ContainerState> => ({
    containerIp,
    ...(lane === 'mobile'
      ? { mobilePort: port, mobilePreviewUrl: laneUrl(port), mobileLane: 'ready' }
      : { port }),
  });
  // P2 — DOUBLE-START GUARD. The engine boots its own dev server on the preview
  // port during codegen self-verify, and the P1 probe may already have
  // published it. If that server is ALREADY serving (<500), the whole kill +
  // reinstall + heal + relaunch + 180s readiness cycle below would needlessly
  // restart a healthy server (the user-observed "dev server started again") —
  // and if GET / already answers <500 then the exact failures those heals
  // target aren't present. So just (re)confirm the registration and return.
  // Best-effort: any probe error falls through to the normal full boot. (On
  // RESUME nothing is listening yet, so the probe fails fast and the full boot
  // runs as before.)
  if (!forceRestart && (await deps.probePreviewPortHealthy(containerIp, previewPort))) {
    // A DB-backed app must NOT take this fast skip-reboot path on first boot:
    // the server answering may be the engine's own codegen self-verify dev
    // server, which booted WITHOUT DATABASE_URL (a scrubbed platform secret)
    // and BEFORE the schema was pushed to the Neon branch — so GET / is <500
    // yet every DB route 500s. Fall through to provision the branch (+ write
    // .env.local) and reboot cleanly so the server that ends up serving has the
    // DSN and the tables exist. Static apps keep the cheap skip-reboot path.
    // A web DB app keeps its schema at (lib|src)/db/schema.ts; a full-stack
    // MOBILE app keeps the companion backend's schema at server/src/db/schema.ts.
    // Detect ANY so a mobile+backend app (and a web-db app whose schema lives at
    // lib/db/) also falls through to the full boot — otherwise a healthy Expo app
    // (its own dev server already answering) skips bootMobileBackendBestEffort
    // entirely: no EXPO_PUBLIC_API_URL, no DB push, no backend on :5000, so every
    // data screen 500s ("backend will be up when the project is there").
    //
    // An EXPO app must not take it either, for a sharper reason: `GET / <500` is
    // NOT evidence that an Expo web preview works. Expo server-renders the HTML,
    // so the page answers 200 even when its JS bundle 404s — which is exactly what
    // happens while `main` still points at `expo-router/entry` inside the
    // symlinked template (see ensureExpoProjectLocalEntry). The app then LOOKS
    // rendered but no JavaScript ever runs, so nothing in it can be clicked. Fall
    // through to the full boot so the entry heal runs and Metro restarts on it.
    const probe = await deps.makeExec(containerId)(
      `if grep -qs pgTable ${workDir}/lib/db/schema.ts ${workDir}/src/db/schema.ts ${workDir}/server/src/db/schema.ts; ` +
        `then echo DB; fi; ` +
        `if grep -qs '"expo"' ${workDir}/package.json; then echo EXPO; fi; echo PROBE_OK`,
    );
    const isDbApp = probe.includes('DB');
    const isExpo = probe.includes('EXPO');
    if (!isDbApp && !isExpo) {
      deps.log.info(
        { projectId, containerId, previewPort, workDir, lane },
        'preview_already_healthy_skip_reboot',
      );
      try {
        await deps.container.setState(projectId, {
          status: 'running',
          containerId,
          ...laneState(previewPort),
        });
      } catch (err) {
        deps.log.warn({ err, projectId, containerId, previewPort, lane }, 'preview_port_register_failed');
      }
      return laneUrl(previewPort);
    }
    deps.log.info(
      { projectId, containerId, previewPort, workDir, isDbApp, isExpo, lane },
      'preview_db_app_full_boot_despite_healthy',
    );
  }
  // Run every preview-boot exec as the workspace owner — anton for an Anton
  // (web) run, dax for a Dax (Expo/mobile) run — NOT root. The container drops
  // CAP_KILL, so a root exec can neither signal the engine's leftover dev
  // server nor `npm install` into the engine-owned /app. See makeExec.
  const user = await deps.detectWorkspaceUser(containerId);
  const exec = deps.makeExec(containerId, user);
  // RESUME/REFINE PARITY: re-own the workspace to the dev-server user BEFORE any
  // materialize / npm install / boot. On RESUME the volume is restored into /app
  // by a ROOT helper container (volume.service.hydrateWorkspace), so /app — and
  // any node_modules rebuilt under a root-owned tree — can land root-owned. The
  // dev server then runs as `user` (anton/dax) and cannot even TRAVERSE into a
  // root-owned node_modules to exec its binary → `sh: 1: next: Permission denied`
  // (EACCES). The exec-bit chmod further down fixes FILE modes but not the
  // directory OWNERSHIP/traversal, which is the actual gap a resumed preview hits
  // while generation (engine already owns /app) does not. chown's default (-P)
  // does NOT follow the baked-template node_modules symlink, so the read-only
  // /opt/templates tree is never touched.
  //
  // This chown was a NO-OP until T042 (CapDrop:ALL meant uid 0 could not
  // chown, and `2>/dev/null || true` swallowed the EPERM). The sandbox now
  // holds CAP_CHOWN, so it works — but it should find nothing to do, because
  // /app has a single owner and the agent creates its files as that user. Keep
  // it as a cheap safety net for anything a template copy leaves root-owned;
  // do NOT let it become the thing that establishes ownership. If a permission
  // bug in here tempts you toward a broader root chown, the bug is upstream:
  // something is running as the wrong user.
  const rootExec = deps.makeExec(containerId);
  await rootExec(`chown -R ${user}:${user} ${workDir} 2>/dev/null || true`);
  // RESUME FAST PATH: seed node_modules from the closest baked template when
  // it's ABSENT — a resumed /app has none (node_modules is excluded from the
  // project volume). stageStarterTemplate does this symlink at GENERATION but
  // the resume path never runs it, so a resumed preview otherwise falls through
  // to a FULL `npm install` (the multi-minute cost the user sees as "preview
  // takes 4-5 min"). Symlinking to the matching template's baked node_modules
  // turns the install below into a fast DELTA reconcile (materialize copies the
  // symlink to a real dir first). Best-effort — a miss just leaves the
  // full-install path intact.
  await deps.seedResumeNodeModulesFromTemplate(exec, workDir);
  // TEMPLATE-BACKED FAST PATH (both generation AND resume). `node_modules` is a
  // symlink to the read-only baked template — put there by stageStarterTemplate
  // at generation, or by the seed above on resume. When every declared
  // dependency already resolves against it, the dev server (next/vite/expo
  // write only into /app: .next / .expo) needs no writable node_modules at all,
  // so skip the materialize, the blanket reconcile install, and the recursive
  // chmod and run straight off the symlink. When a few packages ARE missing they
  // are installed into their own prefix and spliced into a per-package symlink
  // farm over the template (resume-deps.ts + reconcileResumeNodeModules) — an
  // ordinary complete node_modules that Next/webpack and Metro resolve with no
  // config.
  //
  // This used to be gated on `resume`, which meant EVERY generation paid
  // materializeNodeModulesIfSymlinked's `cp -a` of the whole baked tree —
  // measured at 33 s on a standard template and 85 s on the 3D one, all of it
  // gVisor-taxed syscalls, before the preview could even start compiling. The
  // reconcile makes that copy the exception rather than the rule; the copy is
  // still the fallback for anything we cannot reproduce faithfully (unparseable
  // package.json, non-semver spec, SDK-pinned Expo web dep, absurd delta).
  const depsReady = await deps.timedStep(projectId, 'deps_reconcile', resume, () =>
    deps.reconcileResumeNodeModules(exec, projectId, workDir),
  );
  // Materialize a symlinked node_modules BEFORE any npm install. The seeded
  // template symlinks /app/node_modules → the read-only baked
  // /opt/templates/<id>/node_modules. A targeted `npm install` (ensureCompatible-
  // Deps / the blanket reconcile) can't write through the symlink to the
  // read-only target, so npm CLOBBERS the symlink with a partial real dir —
  // losing next/react/all baked packages, so the dev server can't start
  // (`next: Permission denied`/not found → preview_boot_failed). Replacing the
  // symlink with a real copy first gives npm a real, complete node_modules to
  // add to. No-op when it isn't a symlink.
  //
  // WHY THIS IS STILL `cp -a` AND NOT A SYMLINK FARM. This branch is reached
  // only when the reconcile above DECLINED, i.e. precisely the case where a real
  // blanket `npm install` has to run next. npm's reify replaces a top-level
  // package that is a symlink with a registry install (a link and a registry
  // node never compare equal in arborist's tree diff), so an install over a farm
  // re-downloads the entire tree in a sandbox whose egress is allowlisted — the
  // failure mode this repo already documents for the heal path further down. The
  // farm is the right answer whenever no npm install follows, which is what the
  // reconcile now delivers for the overwhelming majority of runs.
  if (!depsReady) {
    await deps.materializeNodeModulesIfSymlinked(exec, workDir);
  }
  // Template-first: skip the blanket reconcile install when the workspace was
  // seeded from the baked catalog template (node_modules already present from
  // the image layer). The targeted missing-import install below still fetches
  // any genuinely-absent package, so a rare new dep is covered without paying
  // the full install. The marker is web-only, so mobile-lane runs are
  // unaffected.
  //
  // CRITICAL: this must NOT fire when node_modules is actually MISSING. On
  // RESUME the workspace is rehydrated from the project volume, which EXCLUDES
  // node_modules (dehydrateWorkspace in volume.service), yet the root
  // `.anton-template` marker DOES survive into the volume. Trusting the marker
  // alone then skips the only step that rebuilds node_modules, leaving /app
  // with no node_modules at all → the dev-server binary (`next`/`vite`/...) is
  // unresolvable → `sh: next: Permission denied` (EACCES) and the preview
  // never boots. So honour the marker only when the dev-server bins are
  // genuinely present; otherwise fall through to the install, which recreates
  // node_modules (with executable shims) — and the chmod below re-arms them.
  if (!depsReady) {
    const nodeModulesReady =
      (
        await exec(
          `test -d ${workDir}/node_modules/.bin && ls -1 ${workDir}/node_modules/.bin 2>/dev/null | head -1 | grep -q . && echo y || echo n`,
        )
      ).trim() === 'y';
    const templateFirst =
      nodeModulesReady &&
      (await exec(`test -f ${workDir}/.anton-template && echo y || echo n`)).trim() === 'y';
    if (templateFirst) {
      deps.log.info({ projectId }, 'preview_template_first_skip_install');
    } else {
      deps.log.info({ projectId, nodeModulesReady }, 'preview_install_deps');
      await exec(`cd ${workDir} && npm install --prefer-offline 2>&1 | tail -10`);
    }
  }

  // Restore exec bits on the dev-server binaries BEFORE we try to spawn one.
  // A node_modules tree that was hydrated/copied through a path that dropped
  // mode bits leaves node_modules/.bin/next non-executable, so `npm run dev`
  // dies instantly with `sh: 1: next: Permission denied` (EACCES) and the
  // preview boot then times out.
  //
  // Run this AS THE WORKSPACE USER, not root. It used to use `rootExec` on the
  // reasoning that "a root exec can always set the bits". That is false in this
  // container, so the block was a guaranteed no-op — it never restored a single
  // mode bit, and its `2>/dev/null` hid that completely. Three separate reasons,
  // any one of which is sufficient:
  //
  //   1. `chmod` requires you to OWN the file or hold CAP_FOWNER. The sandbox
  //      runs CapDrop:ALL (container-launcher.ts / container.service.ts), so uid
  //      0 here has no CAP_FOWNER and cannot chmod an astra-owned tree.
  //   2. When node_modules is still the astra-owned SYMLINK into the baked
  //      template, /app is mode 1777 (sticky, world-writable) and
  //      fs.protected_symlinks refuses to let root follow a symlink it does not
  //      own in a directory it does not own — the same EACCES documented in
  //      clean-build-gate-exec-identity.test.ts.
  //   3. Root holds no CAP_DAC_OVERRIDE either, so it cannot brute-force past
  //      either of the above.
  //
  // The workspace user has none of these problems, because it OWNS the tree:
  // everything that can produce node_modules on this path runs as that user —
  // materializeNodeModulesIfSymlinked's `cp -a` (a non-root copy takes the
  // copier's ownership) and the `npm install` above, both through `exec`. The
  // original premise, that a resumed node_modules "can land root-owned" from the
  // root hydrate helper, cannot happen: node_modules is EXCLUDED from the
  // project volume (dehydrateWorkspace), so hydrate never creates one.
  //
  // Not deleted, even though `cp -a` preserves modes and npm sets its own: this
  // is the backstop for a tree that came through some path that dropped the bits,
  // and as the owner it is now a cheap, idempotent operation that actually works.
  //
  // `find -L` FOLLOWS the .bin symlinks to their real targets (a plain
  // `chmod node_modules/.bin/*` misses anything the glob doesn't match), and
  // `chmod -R a+rX` grants traversal (x on dirs) + read to every user so the
  // runner can descend, with capital X adding x only to dirs and
  // already-executable files rather than to data files.
  //
  // GUARDED ON `! -L`: materialize runs under this same `!depsReady` branch and
  // normally leaves a real directory, but if it declined or failed, node_modules
  // is still the symlink into the SHARED READ-ONLY baked template. As the owner
  // of that link the workspace user CAN now follow it — so without this guard
  // the recursive chmod would walk a 478 MB tree it must not modify, burning
  // gVisor-taxed syscalls to collect EPERM on every file.
  if (!depsReady) {
    await exec(
      `cd ${workDir} 2>/dev/null && ` +
        // Both chmods inside the `if` — a `;` between them would leave the
        // recursive one running unguarded, which is the expensive half.
        `if [ ! -L node_modules ]; then ` +
        `find -L node_modules/.bin -type f -exec chmod +x {} + 2>/dev/null; ` +
        `chmod -R a+rX node_modules 2>/dev/null; ` +
        `fi; true`,
    );
  }

  // Kill any dev server the engine left running — Anton/Dax boot one during
  // codegen to self-verify, and a leftover would squat the preview port so
  // core-services' own server can't bind and we'd poll a stale, broken build.
  // The node sweep (run as the engine user) covers next/vite AND expo/metro, and
  // spares the agent harness — see WEB_LANE_KILL_CMD.
  //
  // MOBILE LANE: this blanket kill is FATAL here. The dual mobile boot runs
  // AFTER the website's dev server is already live on :3000, and `pkill -9 node`
  // would take it straight back down — trading one working preview for another
  // instead of ending up with two. Narrow it to this lane's own leftovers,
  // matched by the port that appears verbatim in the Expo argv
  // (`expo start --web --port 3001`) and in the supervisor's workDir argument.
  // Nothing else in the container matches either pattern.
  //
  // TERM BEFORE KILL on the supervisor. `pkill -9` on dev-server.sh cannot be
  // trapped, so its cleanup never runs and the dev server it was supervising
  // is ORPHANED — still holding the port, owned by nobody, which is what the
  // next launch then EADDRINUSE-loops against. SIGTERM lets the supervisor
  // take its child down with it and drop its lock; the -9 a second later is
  // the backstop for a supervisor that ignored it. Killing the supervisor
  // FIRST also closes the window where it notices its child died and helpfully
  // restarts it after we just killed it.
  await exec(
    lane === 'mobile'
      ? `pkill -TERM -f 'dev-server.sh ${workDir} ' 2>/dev/null; sleep 1; ` +
          `pkill -9 -f 'dev-server.sh ${workDir} ' 2>/dev/null; ` +
          `pkill -9 -f 'expo start --web --port ${internalPort}' 2>/dev/null; true`
      : WEB_LANE_KILL_CMD,
  );
  // Deterministically install every bare import the app actually uses but that
  // isn't in node_modules (e.g. a frontend run that imports `zustand` but never
  // lists it in package.json), pinning known breaking-major packages to a
  // compatible version. This fixes the dependency BEFORE the dev server starts,
  // so it boots clean; the readiness-wait heal below stays as a backstop.
  //
  // GENERATION always runs this — undeclared bare imports are a generated-code
  // problem, and it is the only pass that catches them before first compile.
  // RESUME on the fast path skips it: that code already booted once, so there is
  // nothing new to discover and the scan would be pure cost.
  //
  // `viaDelta` is the routing switch. When the tree is template-backed (the
  // reconcile succeeded), node_modules is a symlink/farm over the READ-ONLY
  // template and an `npm install` inside /app would reify over it — so the scan
  // only REPORTS what is missing and the install goes through the delta prefix +
  // farm re-splice instead. When the tree is a real materialized copy the
  // in-container install is used exactly as before.
  if (!depsReady || !resume) {
    await deps.ensureCompatibleDeps(exec, projectId, containerId, workDir, depsReady);
  }
  // Push the generated Drizzle schema to the app's own Neon branch and write
  // the branch DSN into .env.local BEFORE the dev server starts, so DB tables
  // exist and `next dev` connects to the app's own database. Without this the
  // branch is an empty copy of its parent and every DB route 500s with
  // `relation "<table>" does not exist`. No-op for a static (no-schema) app;
  // best-effort (see provisionAppDatabase). Runs as the workspace user so
  // .env.local lands owned by the dev-server user.
  //
  // SERIALIZED PER PROJECT. Two boots of the same project can overlap in the
  // PM2 cluster (a resume landing on one worker while a generation's finalize
  // boots on another), and they would both be rewriting the same `.env.local`
  // and pushing the same schema. The advisory lock makes the loser a clean
  // no-op — but it reports `dbProvisioned: null`, NOT false: "another worker is
  // provisioning this right now" is not evidence that provisioning failed, and
  // the post-generation summary reads this field.
  const dbProvision = await deps.timedStep(
    projectId,
    'provision_app_db',
    resume,
    async () => {
      const outcome = await deps.container.withProjectLock('app-db-provision', projectId, () =>
        deps.provisionAppDatabase(exec, projectId, workDir, resume),
      );
      if (outcome.ran) return outcome.value;
      deps.log.warn({ projectId, workDir }, 'db_provision_skipped_lock_contended');
      return {
        seedPending: false,
        dbProvisioned: null as boolean | null,
        envInjected: null as boolean | null,
      };
    },
    // The step is a FAILURE when the DSN did not reach the app's environment,
    // however well the Neon side went. `null` (nothing to write, or a resume
    // that proved it was already there) is not a failure.
    (r) => r.envInjected !== false,
  );
  onDbProvisionOutcome?.(dbProvision);
  // Companion API backend (<workDir>/server): provision its DB, write the app's
  // API base URL, and boot it on :5000. Platform-AGNOSTIC — it lives here rather
  // than inside the Expo branch below because a pairing-A extend run stages the
  // same `server/` workspace into a WEB repo, and the function already self-gates
  // on `test -f <workDir>/server/package.json`, so a project without one is a
  // no-op. Runs BEFORE the dev server launches: Expo inlines EXPO_PUBLIC_* and
  // Next.js inlines NEXT_PUBLIC_* at bundle time, so the URL must exist first.
  // Best-effort — a backend failure must not stop the app preview.
  //
  // MOBILE LANE EXCEPTION: a container has exactly ONE :5000, and the web lane of
  // the same dual project already ran this for /app/website. Running it again for
  // /app/mobile-app would `pkill` the website's backend and take the port — so the
  // dual mobile app deliberately does NOT get its own companion backend here. That
  // matches today's behaviour (dual mobile had no preview at all), and the app
  // still reaches the project's ONE backend through the shared `api-<id>` lane.
  if (lane !== 'mobile') {
    await deps.bootMobileBackendBestEffort(
      exec,
      containerId,
      projectId,
      workDir,
      backendPort,
      resume,
      liveBackendTier,
    );
  } else {
    // …but it STILL NEEDS THE URL. Skipping the boot skipped step 1 with it, so
    // the dual mobile app was bundled with no EXPO_PUBLIC_API_URL at all: every
    // `apiFetch` in it resolved against nothing while the shared backend sat
    // healthy on its own lane. Metro inlines EXPO_PUBLIC_* at bundle time, so
    // this must land before the dev server starts — same ordering constraint,
    // just without the pkill/relaunch that the exception exists to avoid.
    // Self-gating on the WEB lane's `server/`: no shared backend, no URL.
    await deps.writeCompanionApiEnv(exec, projectId, workDir, backendPort, DUAL_WEB_DIR);
  }
  // Heal broken @/ imports (wrong casing / missing modules) BEFORE boot — the
  // #1 cause of a dev-server 500 / blank preview on the case-sensitive Linux
  // container (the generator's imports compile on case-insensitive macOS).
  // On resume the code was already healed at generation time, so these idempotent
  // passes are pure no-op cost — skip them.
  if (!resume) {
    await deps.healGeneratedImports(exec, projectId, containerId, workDir);
    // Heal a Tailwind v4 globals.css that @apply-s colour utilities (border-border,
    // bg-background, ...) without an @theme block — the other common preview 500.
    await deps.healTailwindV4Theme(exec, projectId, containerId, workDir);
  }

  // An Expo (React Native) app has no `dev` script — chooseDevServer would
  // pick `npm start` (= `expo start`, which binds Metro on 8081 with NO
  // browsable page on 3000). Serve the web build on :3000 via `expo start
  // --web` instead. The web deps (react-dom, react-native-web,
  // @expo/metro-runtime) ship in the Expo scaffold. CI=1 → non-interactive.
  let strategy: DevServerStrategy;
  let framework: FrameworkHint = 'react';
  // Hoisted out of the `if` so the readiness budget below can be chosen per
  // lane: Metro's cold-bundle distribution is nothing like Next/Vite's.
  const isExpo = await deps.isExpoApp(exec, workDir);
  if (isExpo) {
    // (The companion backend was already booted above — it is not Expo-specific.)
    // Resume only: drop any stale `.expo` restored from the volume. Historically
    // the dehydrate zip excluded `.next` but NOT `.expo`, so a mobile project's
    // Metro cache + `packager-info.json` (which pins the PREVIOUS container's
    // dev-server host/port) rode the volume across a stop→resume. `expo start
    // --web` then read that stale state in the fresh container and served a
    // blank bundle. Nuke it so Metro rebuilds clean; the dehydrate now also
    // excludes `.expo`, so new volumes never carry it. Cheap (Metro rebuilds).
    // Point `main` at a project-local entry file BEFORE Metro starts. The
    // templates ship `"main": "expo-router/entry"`, which resolves through the
    // node_modules symlink into the baked template — OUTSIDE the project root — so
    // Metro emits a bundle URL that escapes the root and 404s. The page still
    // server-renders, so the app looks fine while no JS ever runs and nothing can
    // be clicked. Runs on BOTH generation and resume: the broken `main` is baked
    // into the template, so it is present on first boot and persists in the volume.
    const entryHealed = await deps.ensureExpoProjectLocalEntry(exec, projectId, containerId, workDir);
    if (resume || entryHealed) {
      // Resume: drop any stale `.expo` restored from the volume. Historically the
      // dehydrate zip excluded `.next` but NOT `.expo`, so a mobile project's Metro
      // cache + `packager-info.json` (which pins the PREVIOUS container's
      // dev-server host/port) rode the volume across a stop→resume. `expo start
      // --web` then read that stale state in the fresh container and served a blank
      // bundle. Nuke it so Metro rebuilds clean; the dehydrate now also excludes
      // `.expo`, so new volumes never carry it. Cheap (Metro rebuilds).
      //
      // entryHealed: the cache also holds the entry resolved on the PREVIOUS boot,
      // which is the escaping path we just fixed — serving it would re-emit the
      // 404ing bundle URL, so the heal only takes effect once the cache is dropped.
      await exec(`rm -rf ${workDir}/.expo`).catch(() => undefined);
    }
    if (!resume) {
      // Ensure "/" opens the tab navigator, not a leftover starter index that
      // shadows the real `app/(tabs)/index.tsx` home.
      await deps.healExpoEntryRoute(exec, projectId, containerId, workDir);
    }
    // EXPO_OFFLINE=1 is REQUIRED here. On every `expo start`, the Expo CLI
    // fetches its native-module version map from api.expo.dev to run a
    // dependency-version doctor check (validateDependenciesVersionsAsync →
    // getNativeModuleVersionsAsync → fetch). The sandbox's Squid egress
    // allowlist blocks that host, so the fetch throws `TypeError: fetch failed`
    // and `expo start` exits rc=1 in a crash-restart loop — nothing ever binds
    // :3000 and the preview proxy 503s forever (ECONNREFUSED). Offline mode
    // makes the CLI use the version data bundled in the installed `expo`
    // package instead of the network, so the doctor check no longer needs
    // api.expo.dev. Metro bundles from local node_modules (no network), so the
    // web preview serves fully offline. CI=1 keeps it non-interactive.
    //
    // Ensure the web deps too (react-native-web + react-dom +
    // @expo/metro-runtime) — `expo start --web` needs them and a native-first
    // generated app can omit them. In offline mode `expo install` resolves the
    // SDK-compatible versions from bundled data, then installs from the npm
    // registry (which IS allowed). Best-effort: a no-op when already present.
    // On the resume fast path the deps reconcile already verified the web-preview
    // trio resolves (a missing one forces the full path precisely because only
    // `expo install` knows the SDK-correct version), so skip this install — it
    // would clobber the read-only template symlink.
    if (!depsReady) {
      deps.log.info({ projectId, containerId, workDir }, 'preview_expo_web_ensure_deps');
      await exec(
        `cd ${workDir} && CI=1 EXPO_NO_TELEMETRY=1 EXPO_OFFLINE=1 npx expo install react-native-web react-dom @expo/metro-runtime 2>&1 | tail -8`,
      ).catch((err: unknown) => {
        deps.log.warn({ err, projectId, containerId }, 'preview_expo_web_ensure_deps_failed');
        return '';
      });
    }
    // FIX-1b — redirect Metro's transform cache OFF the container's ephemeral
    // /tmp and INTO the project tree. Metro's default `FileStore` roots at
    // `os.tmpdir()/metro-cache` (the mobile-expo template's metro.config.js
    // never overrides `cacheStores`), and Node's `os.tmpdir()` resolves
    // `TMPDIR` when set — so pointing it at `<workDir>/.metro-cache` makes
    // Metro cache THERE instead, with no metro.config.js / new dependency
    // required. `<workDir>/.metro-cache` is what volume.service.ts's
    // buildMetroCachePreserveScript now persists across dehydrate/hydrate
    // (capped, mirroring `.next/cache` — see FIX-R), so a resumed container
    // gets a WARM Metro cache instead of re-transforming every module from
    // scratch on every resume. `mkdir -p` first: TMPDIR must exist for
    // downstream writers, and re-running it on a supervised restart is a
    // no-op. Scoped to this one `env`-prefixed launch — never exported to the
    // rest of the container's execs.
    strategy = {
      command:
        `mkdir -p ${workDir}/.metro-cache && ` +
        `CI=1 EXPO_NO_TELEMETRY=1 EXPO_OFFLINE=1 TMPDIR=${workDir}/.metro-cache ` +
        `nohup npx expo start --web --port ${internalPort} > ${workDir}/.expo-web.log 2>&1 &`,
      cwd: workDir,
      expectedPort: internalPort,
      label: 'npm-dev',
    };
    // Expo web build (react-native-web) has no Next/Vite health path — the
    // GET / gate is authoritative.
    framework = 'react';
    deps.log.info({ projectId, containerId, user, workDir, lane, internalPort }, 'preview_expo_web');
  } else if (lane === 'mobile') {
    // The mobile lane exists to run a SECOND server beside the website's, and the
    // only strategy that can be retargeted off :3000 is the Expo one above. Every
    // other strategy chooseDevServer picks hard-binds :3000, so booting it here
    // would fight the website for the port and take BOTH previews down. A
    // /app/mobile-app that isn't an Expo app is a broken dual layout — skip the
    // lane, leave the web preview alone, and let the caller log the miss.
    deps.log.warn({ projectId, containerId, workDir }, 'preview_mobile_lane_not_expo_skipped');
    return null;
  } else {
    const appInspect = await deps.inspectAppDir(exec, workDir);
    // pinDevServerToInternalPort BEFORE retargeting the cwd: chooseDevServer emits
    // a bare `npm run dev` that merely ASSUMES the app binds :3000 — true for our
    // own Next templates, false for a user's imported Vite/CRA app, whose server
    // then listens on 5173 / on localhost only and is unreachable through the
    // host:previewPort → container:3000 publish. See the RC-A note on
    // pinDevServerToInternalPort.
    // ONE DETECTOR for the boot path and for the gates (T101). `detectStack`
    // produces its `devServer` by calling `chooseDevServer` itself, so this is
    // the same command for every workspace that booted before it existed —
    // including the fall-through to the inert `none` strategy for a workspace
    // nothing matches, which still throws WorkspaceNotBootableError below.
    // What it adds is a NAME for what this workspace is, in the same log line
    // as the strategy: `preview_no_strategy` used to say only that nothing
    // matched, which is the least useful moment to have no idea what you are
    // looking at.
    const detected = detectStack(appInspect);
    deps.log.info(
      {
        projectId,
        containerId,
        workDir,
        lane,
        stack: detected.stack,
        why: detected.reason,
        recipe: describeRecipe(detected.verification),
      },
      'stack_detected',
    );
    strategy = deps.retargetStrategyCwd(
      pinDevServerToInternalPort(detected.devServer, appInspect.packageJson),
      workDir,
    );
    framework = deriveFrameworkHint(strategy.label, appInspect.packageJson);
    // T12-B: an imported Vite app's own config can't know the proxied preview
    // hostname, so Vite's Host-header allowlist (>=5.4.12/6.0.9) blocks every
    // proxied request with its "Blocked request" page even though RC-A above
    // got the server listening on the right port. Patch the launch to accept
    // it — see applyDevServerAllowedHosts for the mechanism and why it's safe
    // for CRA / Next / static-html / no-vite repos too.
    const hostsPatch = applyDevServerAllowedHosts(strategy, appInspect.packageJson, appInspect.files, workDir);
    if (hostsPatch.configFile) {
      const { path, contents } = hostsPatch.configFile;
      const write =
        `cat > '${path.replace(/'/g, "'\\''")}' <<'__MD_VITE_ALLOWED_HOSTS_EOF__'\n` +
        `${contents}\n__MD_VITE_ALLOWED_HOSTS_EOF__\n`;
      try {
        await exec(write);
        // Only switch to the --config-pointing command once the file it points
        // at actually landed — launching with a dangling --config would fail
        // Vite outright, which is worse than leaving the host block in place.
        strategy = hostsPatch.strategy;
      } catch (err) {
        deps.log.warn({ err, projectId, containerId, workDir, path }, 'preview_vite_allowed_hosts_write_failed');
      }
    } else {
      strategy = hostsPatch.strategy;
    }
  }
  if (!strategy.command || strategy.label === 'none') {
    deps.log.warn({ projectId, containerId, workDir, lane }, 'preview_no_strategy');
    // A workspace with no bootable root is TERMINAL on both paths — nothing about
    // retrying or waiting changes it — and the swallowed `null` is exactly what
    // left the client refreshing "Starting your preview…" forever. Throw the
    // tagged signal for GENERATION too, not only resume: every generation caller
    // already wraps this in a try/catch, so a typed throw carries strictly more
    // information than a silent `null` (which is indistinguishable from "this
    // lane simply has no preview") and lets finalizeGeneration make the project
    // row terminal.
    throw new WorkspaceNotBootableError(projectId, workDir);
  }
  if (strategy.label === 'static-html') {
    const probe = (await exec('command -v python3 || echo missing')).trim();
    if (probe.endsWith('missing') || !probe) return null;
  }
  // Launch under the in-container supervisor (restart-on-crash) when the image
  // ships it; otherwise fall back to the legacy fire-and-forget launch so an
  // un-rebuilt warm image still previews.
  const launch = await deps.launchSupervisedDevServer(exec, strategy);

  // Readiness wait WITH undeclared-dependency self-heal. AI codegen sometimes
  // imports a package it forgot to add to package.json (e.g. a frontend run
  // that imports `zustand` but never lists it — common when the agent exhausts
  // its budget before reconciling). `next dev` then boots fine but 500s every
  // request with "Module not found: Can't resolve 'X'". Whenever a 5xx names
  // such modules, `npm install` them and restart the dev server so the bundler
  // re-resolves, then keep polling; a healthy (<500) response wins. This MUST
  // span the WHOLE readiness window rather than run as a pre-step: on a cold,
  // heavy container the dev server can take well over a minute (npm install +
  // first compile) to first-respond with the error, so a short pre-poll misses
  // it. Package names are sanitised to a strict npm-name allowlist before they
  // reach the shell.
  const canHeal = strategy.label !== 'static-html';
  const readyOpts: {
    maxWaitMs: number;
    checkProcess: () => Promise<string>;
    healMissing?: (modules: string[]) => Promise<void>;
    healthPath?: string | null;
    progressProbe?: () => Promise<string>;
  } = {
    // FIX-A1 — the Expo lane gets its own (much larger) budget. See the
    // deps.previewBudgets.expoReadyMs note: Metro cold-bundles through a symlinked
    // node_modules that sits outside its watched root, so 180s cut a WORKING
    // app off at 37.3% bundled in production run 2d464e3b.
    maxWaitMs: isExpo ? deps.previewBudgets.expoReadyMs : deps.previewBudgets.devServerReadyMs,
    checkProcess: async () =>
      exec(
        "ps aux | grep -E '[n]ode|vite|next dev|npm run dev|expo|metro|python3 -m http.server' | head -20 || true",
      ),
    // FIX-A2 — the bundler's own log is the progress signal. Metro writes its
    // "Web Bundling … NN%" line into `.expo-web.log`; every other strategy
    // writes to `.dev.log`. A tail that keeps changing means the lane is slow,
    // not dead, and earns a bounded grace extension instead of a terminal throw.
    progressProbe: async () =>
      exec(
        `tail -c 600 ${workDir}/${isExpo ? '.expo-web.log' : '.dev.log'} 2>/dev/null || true`,
      ),
    // Framework-aware second gate (TASK 1.2): for Next/Vite, GET / <500 alone
    // can pass on a still-compiling shell — also require the framework health
    // path before declaring the preview ready.
    //
    // On RESUME the code is known-good (it already served at generation time), so
    // drop the strict second gate and publish the preview the instant GET / answers
    // <500 — the proxy tolerates a brief compiling-state 503 and the user sees the
    // preview far sooner instead of waiting out the full first compile.
    healthPath: resume ? null : appHealthPath(framework),
  };
  if (canHeal) {
    readyOpts.healMissing = async (mods: string[]) => {
      // Install each missing package at its pinned-compatible version when
      // we know one (e.g. zustand@4.5.5), else `latest`. A bare install of
      // `latest` can pull a new major that breaks the generated API.
      const specs = mods.map((m) =>
        PINNED_HEAL_DEP_VERSIONS[m] ? `${m}@${PINNED_HEAL_DEP_VERSIONS[m]}` : m,
      );
      deps.log.warn({ projectId, containerId, missing: mods, specs }, 'preview_healing_missing_modules');
      // On the template-backed fast path node_modules is a symlink farm over the
      // READ-ONLY baked template, so an `npm install` here would reify over it —
      // npm replaces what it can't write through with a partial real directory,
      // losing next/react and killing the very dev server we are healing. Route
      // the heal through the delta prefix + re-splice the farm instead. Falls
      // through to the plain install only when the farm isn't in play (the full
      // materialized path). This now covers generation as well as resume.
      if (depsReady && (await deps.installResumeDeltaPackages(exec, projectId, workDir, specs))) {
        deps.log.info({ projectId, specs }, 'preview_heal_via_resume_delta');
      } else {
        await exec(`cd ${strategy.cwd} && npm install ${specs.join(' ')} 2>&1 | tail -5`);
      }
      // Restart ONLY this lane's dev server. The unqualified `pkill -f expo`
      // here used to be harmless because a container ran exactly one dev
      // server; in a DUAL project it would reach across and kill the OTHER
      // lane's Expo/Metro while healing the website. Both patterns below are
      // port-qualified or dir-qualified, so each lane only signals its own.
      await exec(
        lane === 'mobile'
          ? `pkill -f 'expo start --web --port ${internalPort}' 2>/dev/null; true`
          : "pkill -f 'next dev' 2>/dev/null; pkill -f 'next-server' 2>/dev/null; " +
              "pkill -f 'npm run dev' 2>/dev/null; pkill -f vite 2>/dev/null; " +
              "pkill -f 'expo start --web --port 3000' 2>/dev/null; true",
      );
      await new Promise((r) => setTimeout(r, 2000));
      // Under supervision the pkill above already triggers an automatic restart
      // (the supervisor re-reads the cmd file and relaunches), so a manual
      // re-exec would spawn a duplicate that races to bind :3000. Only re-launch
      // ourselves on the legacy fire-and-forget path.
      if (!launch.supervised) {
        await exec(`cd ${strategy.cwd} && ${strategy.command}`);
      }
    };
  }
  const devServerHost = await deps.reachableHost(containerId);
  const waitReady = (): Promise<unknown> =>
    deps.timedStep(projectId, 'devserver_ready', resume, () =>
      deps.waitForDevServerReady(devServerHost, previewPort, readyOpts),
    );

  /**
   * Everything that can only happen once the dev server actually answers.
   * Extracted so the wake path can run it LATER, in the background, rather
   * than not at all.
   */
  const afterReady = async (): Promise<void> => {
    // AUTO-SEED (FIX-G part c). A verified-empty database and a verified-applied
    // schema look identical from the outside: the generated loaders all
    // `catch { return [] }`, so an app whose tables exist but hold no rows renders
    // as a polished, completely empty product. The scaffold documents an
    // `app/seed/route.ts` convention (see the web-crud-db AGENTS.md) whose whole
    // job is to insert the app's initial dataset idempotently; hit it exactly ONCE,
    // here, because it can only run through the app's OWN data layer — which needs
    // the dev server up and is the only thing wired to reach Neon over the 443
    // proxy shim. Gated on a verified schema apply and a once-only marker in the
    // project volume, and best-effort: an unseeded app is far better than a
    // preview that fails to boot.
    if (dbProvision.seedPending) {
      await deps.timedStep(projectId, 'app_seed', resume, () =>
        seedAppOnce(
          { projectId, workDir, host: devServerHost, previewPort },
          {
            exec,
            fetchSeed: async (url) => {
              const res = await fetch(url, { signal: AbortSignal.timeout(SEED_TIMEOUT_MS) });
              return { status: res.status, body: await res.text().catch(() => '') };
            },
            log: deps.log,
          },
        ),
      ).catch((err: unknown) => deps.log.warn({ err, projectId }, 'app_seed_step_failed'));
    }
    // Register the live preview port in the Redis ContainerState the instant the
    // dev server is confirmed healthy — INDEPENDENT of whether the terminal
    // pipeline status (finalizeGeneration) ever runs. The preview proxy gates the
    // web lane on (status==='running' && port); the warm-gen path otherwise never
    // wrote `port`, so a reaped/aborted-but-serving preview 503'd 'not_registered'
    // even though Postgres + the dev server were both correct. Best-effort: a
    // Redis hiccup must not fail an otherwise-healthy preview.
    try {
      await deps.container.setState(projectId, {
        status: 'running',
        containerId,
        ...laneState(previewPort),
      });
    } catch (err) {
      deps.log.warn({ err, projectId, containerId, previewPort, lane }, 'preview_port_register_failed');
    }
  };

  if (!awaitDevServer) {
    // LAUNCH-AND-RETURN (the wake path). Register the port NOW: the proxy needs
    // a target before it can serve anything, the interstitial included. Without
    // this the lane answers 503 `not_registered`, which reads as broken rather
    // than busy.
    try {
      await deps.container.setState(projectId, {
        status: 'running',
        containerId,
        ...laneState(previewPort),
      });
    } catch (err) {
      deps.log.warn({ err, projectId, containerId, previewPort, lane }, 'preview_port_register_failed');
    }
    // Watched but not waited on: the readiness timing still reaches the log, and
    // the seed still runs once the server is genuinely up.
    void waitReady()
      .then(afterReady)
      .catch((err: unknown) =>
        deps.log.warn({ err, projectId, previewPort, lane }, 'devserver_never_became_ready_after_wake'),
      );
    return laneUrl(previewPort);
  }

  await waitReady();
  await afterReady();
  return laneUrl(previewPort);
}
