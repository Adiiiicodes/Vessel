// platform-artifacts.ts — the files the PLATFORM writes into a workspace, which
// must never appear in a delivered change-set.
//
// ── THE DEFECT ────────────────────────────────────────────────────────────────
// The import run that produced branch
// `microdolphin/mobile-app-movie-details-project-282f8990-2` delivered 46 files,
// of which TEN were ours, not the user's:
//
//   mobile-app/.vessel/questions.json   mobile-app/.vessel-template
//   mobile-app/.vessel-motion           mobile-app/.dev-server.cmd
//   mobile-app/.dev-server.sup.lock/pid  mobile-app/.npmrc
//   mobile-app/AGENTS.md
//   frontend/.dev-server.cmd           frontend/.dev-server.sup.lock/pid
//   frontend/vite.config.microdolphin-allowed-hosts.mjs
//
// The last three are the worst of them: they were written into the user's OWN
// pre-existing `frontend/` directory when we booted their dev server for the
// preview, so the PR proposed adding platform bookkeeping to a tree we were only
// supposed to read.
//
// ── WHY THE EXISTING GUARDS MISSED ────────────────────────────────────────────
// Three lists already name most of these, and none of them was in this path:
//
//   • `files.service.ts` FIND_EXCLUSIONS — the code-tab tree only.
//   • `container.service.ts`'s export-zip `--exclude` args — ROOT-ANCHORED.
//     `--exclude "AGENTS.md"` matches `AGENTS.md` and NOT `mobile-app/AGENTS.md`,
//     so every one of these survives the zip in a dual (`/app/website` +
//     `/app/mobile-app`) layout.
//   • `workspace-layout.ts` EXTRA_ROOT_PRUNE — directories only, and it is a
//     `find -type f` that deliberately reports every dotfile it walks past.
//
// So delivery is the right place for the policy, and it is stated ONCE, here,
// for both delivery paths (`collectChangeSet` for import/extend, and
// `buildConvertFileMap` for convert).
//
// ── THE RULE ──────────────────────────────────────────────────────────────────
// Depth-agnostic, because a dual run's paths are `mobile-app/…` and a partial
// run's are bare. Every entry names a file THE PIPELINE PROVISIONS, verified
// against the code that writes it. Nothing here is inferred from "looks
// internal": a generated app's real files — `babel.config.js`, `metro.config.js`,
// `index.js`, `app.json`, `tsconfig.json`, `package.json`, `package-lock.json`,
// `.gitignore`, `.env.example` — are the user's deliverable and are NOT listed.

/** One exclusion, with the code that creates the file it drops. */
export interface PlatformArtifactRule {
    /** Stable id — what the drop is logged as, and what a test asserts on. */
    readonly id: string;
    /** Matches a delivery path (repo-relative, `/`-separated, any depth). */
    readonly pattern: RegExp;
}

/**
 * THE exclusion list. One entry per artifact, each carrying why it exists and
 * who writes it. Ordered by the subsystem that provisions it.
 *
 * > [!important] Adding a rule here silently removes a file from every future
 * > delivery. Only add a path the platform itself writes, and cite the writer.
 */
export const PLATFORM_ARTIFACT_RULES: readonly PlatformArtifactRule[] = [
    // ── Staged-template markers (pipeline.service.ts `stageStarterTemplate`) ──
    {
        // `mobile-expo:v1` — which template dir was copied in. Read back by the
        // page-wiring gate; meaningless in the user's repo. Ships as part of the
        // template SOURCE (`sandbox-base/resources/templates/*/.vessel-template`).
        id: 'vessel-template-marker',
        pattern: /(^|\/)\.vessel-template$/,
    },
    {
        // The motion level (`standard|animated|3d`) written beside the code so it
        // survives into refine/resume turns. Platform state, not app config.
        id: 'vessel-motion-marker',
        pattern: /(^|\/)\.vessel-motion$/,
    },
    {
        // The restructure's original-path → container-path mapping. Delivery
        // itself READS this to rebuild the user's paths — shipping it would hand
        // the user our bookkeeping. (Also covered at the repo root by
        // change-set.ts's EXCLUDE_EXACT; this makes it depth-agnostic.)
        id: 'vessel-layout-marker',
        pattern: /(^|\/)\.vessel-layout\.json$/,
    },
    // ── Platform ↔ model IPC directory ───────────────────────────────────────
    {
        // `.vessel/questions.json` (mid-build-questions.ts MID_BUILD_QUESTIONS_FILE)
        // and `.vessel/brief.md` (pipeline.service.ts writeInterpretedBrief). The
        // channel the model uses to talk to the platform mid-run.
        id: 'vessel-ipc-dir',
        pattern: /(^|\/)\.vessel\//,
    },
    // ── Dev-server supervisor (pipeline.service.ts launchSupervisedDevServer + ─
    //    sandbox-base/dev-server.sh) ──────────────────────────────────────────
    {
        // `.dev-server.cmd` (the base64-decoded launch command), and
        // `.dev-server.sup.lock/` + its `pid` (the supervisor's atomic
        // single-instance lock DIRECTORY — hence the trailing-slash arm, which is
        // how `.dev-server.sup.lock/pid` reached the PR). `.dev-server.log` too.
        //
        // These are LIVE while the preview serves, which is also why they cannot
        // simply be deleted from the workspace before delivery: the supervisor
        // holding the lock is still running.
        id: 'dev-server-supervisor',
        pattern: /(^|\/)\.dev-server\./,
    },
    {
        // The dev server's own stdout/stderr log, same subsystem.
        id: 'dev-server-log',
        pattern: /(^|\/)\.dev\.log$/,
    },
    {
        // dev-server.strategy.ts ALLOWED_HOSTS_CONFIG_FILE — a Vite config wrapper
        // we write into the user's tree and pass as `--config` so the dev server
        // accepts the proxied preview hostname. Purely a preview concern; it also
        // `import`s the user's real config, so it is broken outside our sandbox.
        id: 'vite-allowed-hosts-shim',
        pattern: /(^|\/)vite\.config\.microdolphin-allowed-hosts\.mjs$/,
    },
    // ── Harness steering ─────────────────────────────────────────────────────
    {
        // The opencode harness's steering prompt, shipped inside every template
        // (`sandbox-base/resources/templates/*/AGENTS.md`, `server/AGENTS.md`).
        // It documents OUR build contract and would override an agent-instruction
        // file the user may already keep at that path.
        //
        // Excluded at any depth, including a MODIFICATION of one the user already
        // had: dropping an edit to an agent-steering file costs nothing, whereas
        // shipping ours costs them their own conventions. It is never DELETED —
        // see the deletions note in change-set.ts.
        id: 'agents-md',
        pattern: /(^|\/)AGENTS\.md$/,
    },
    {
        // `sandbox-base/resources/templates/mobile-expo/.npmrc` — `legacy-peer-deps=true`,
        // added so the Docker template BAKE could resolve Expo SDK 54 (React 19)
        // against RN packages still declaring React 18 peers. It is a property of
        // our image build, not of the app: the delivered `package-lock.json` already
        // pins the exact resolved tree, so `npm ci` reproduces it without this file.
        id: 'template-npmrc',
        pattern: /(^|\/)\.npmrc$/,
    },
    // ── Engine / capture scratch ─────────────────────────────────────────────
    {
        // The previous (opencode) harness's session DB — the whole conversation,
        // including prompts. Still on disk in workspaces staged before the
        // 2026-12-28 harness swap; the current store is `.astra-engine`.
        id: 'opencode-session',
        pattern: /(^|\/)\.opencode\//,
    },
    {
        // The current harness's session store, logs and undo snapshots
        // (packages/astra; `.astra` is its per-project scratch). Same content as
        // the rule above — the conversation, prompts included — under the names
        // it has had since the swap. Without this rule a change-set would
        // deliver the user's chat history into their repository.
        id: 'astra-engine-store',
        pattern: /(^|\/)\.astra(-engine)?\//,
    },
    {
        // The dehydrate scratch copy taken on the way to the project volume.
        id: 'dehydrate-scratch',
        pattern: /(^|\/)__astra_dehydrate_snap__\//,
    },
    {
        // Staged Figma design context and the `/import` source capture. Internal
        // inputs to a run, never a user artifact.
        id: 'staged-design-context',
        pattern: /(^|\/)\.(figma|source)\//,
    },
    {
        // Metro's transform cache (pipeline.service.ts points Metro's TMPDIR here).
        // Already pruned by workspace-layout.ts EXTRA_ROOT_PRUNE; kept as a
        // belt-and-braces guard because 27 of its opaque blobs once tripped the
        // pre-push secret scan and blocked a delivery outright.
        id: 'metro-cache',
        pattern: /(^|\/)\.metro-cache\//,
    },
    {
        // TypeScript's incremental build cache — regenerable, machine-specific.
        id: 'ts-buildinfo',
        pattern: /(^|\/)tsconfig\.tsbuildinfo$/,
    },
];

/**
 * Is this delivery path a platform artifact rather than the user's code?
 *
 * Deterministic and content-free: a path decides it, so the same change-set
 * always produces the same delivery.
 */
export function isPlatformArtifact(path: string): boolean {
    return PLATFORM_ARTIFACT_RULES.some((r) => r.pattern.test(path));
}

/** Which rule dropped a path — for the `delivery_excluded_platform_files` log. */
export function platformArtifactRuleFor(path: string): string | null {
    return PLATFORM_ARTIFACT_RULES.find((r) => r.pattern.test(path))?.id ?? null;
}

/** How many dropped paths a single log line names before it summarises. */
export const MAX_LOGGED_EXCLUSIONS = 50;

/**
 * Partition delivery paths into what ships and what we dropped.
 *
 * Returned rather than logged here so both call sites log with their own
 * request-scoped logger, under the one event name
 * (`delivery_excluded_platform_files`) — silent filtering reads to the user as
 * missing files, so a drop is ALWAYS reported.
 */
export function partitionPlatformArtifacts(paths: Iterable<string>): {
    kept: string[];
    dropped: string[];
    /** `rule id → count`, so a spike in one rule is visible without reading paths. */
    droppedByRule: Record<string, number>;
} {
    const kept: string[] = [];
    const dropped: string[] = [];
    const droppedByRule: Record<string, number> = {};
    for (const p of paths) {
        const rule = platformArtifactRuleFor(p);
        if (rule === null) {
            kept.push(p);
            continue;
        }
        dropped.push(p);
        droppedByRule[rule] = (droppedByRule[rule] ?? 0) + 1;
    }
    return { kept, dropped, droppedByRule };
}
