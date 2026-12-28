// agent/ — The in-container coding agent and the LLM gateways behind it: model selection, spend caps, the timeouts that bound a run, and generation-time feature gates.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const agentEnvSchema = {
  // LLM credentials forwarded INTO the generation container (IC-routing path).
  // The in-container agent reads these; OPENROUTER_API_KEY is reused
  // from the existing summary/classifier config below.
  ANTHROPIC_API_KEY: Type.String({ default: '' }),
  // STREAM-4: legacy Anton-proxy semantic stall watchdog. Anton's 15s SSE
  // heartbeat (`: keepalive`) keeps nginx/undici's idle timer from ever
  // firing on a stuck-but-noisy run, so nothing else bounds "no meaningful
  // progress". streamWithSummary resets this timer on every upstream SSE
  // frame EXCEPT the heartbeat comment; expiry aborts the upstream fetch and
  // the run is classified `timed_out` (not billed, status 'failed').
  GENERATION_STALL_TIMEOUT_MINUTES: Type.String({ default: '12' }),
  // ── Hosted admin panel for generated apps (P5 slice 1) ────────────────────
  // Default OFF. When 'false' the /projects/:id/admin/* routes are never
  // registered (404) and generation provisions no md_admin content schema, so a
  // flag-off deployment generates and behaves exactly as it did before.
  ADMIN_SCAFFOLD_ENABLED: Type.String({ default: 'false' }),
  // ── LLM ROUTE SWITCH — which gateway serves ALL chat-completions traffic ──
  //
  // 'true' ⇒ the opencode engine AND every host-side side call route through
  // DeepInfra's OpenAI-compatible endpoint with DEEPINFRA_API_KEY and DeepInfra's
  // own model ids. ANYTHING else — unset, '', 'false', 'TRUE', garbage — is
  // OpenRouter, byte-identically to how it shipped. The asymmetry is deliberate:
  // an unreadable value must never silently move real money to another provider.
  //
  // Exists because the OpenRouter balance ran out while the account still held
  // DeepInfra credit, and DeepInfra hosts the same three models. The OpenRouter
  // path is kept whole, not forked — it is the one we want back on a top-up.
  //
  // Video/image generation (fal.ai) is NOT covered by this switch.
  //
  // Mapping, base URLs and the boot-time validation live in
  // src/services/controller/llm-routing.ts. An enabled route with a model that
  // has no DeepInfra mapping is a BOOT FAILURE, not a 404 mid-generation.
  DEEPINFRA_ENABLED: Type.String({ default: 'false' }),
  // Key for the DeepInfra route. Also the exact env name `@ai-sdk/deepinfra`
  // reads inside the sandbox, so the container launcher forwards it verbatim.
  // Ignored entirely while DEEPINFRA_ENABLED is not 'true'.
  DEEPINFRA_API_KEY: Type.String({ default: '' }),
  // LLM gateway — used for post-generation LLM summaries AND pre-generation
  // classifier, and forwarded into generation containers for the in-container
  // IC/Anton/Dax engines.
  OPENROUTER_API_KEY: Type.String({ default: '' }),
  // Astra migration: OpenRouter is the sole provider (Astra_Plan §6). Overridden
  // at runtime when DEEPINFRA_ENABLED=true — see llm-routing.ts.
  OPENROUTER_BASE_URL: Type.String({ default: 'https://openrouter.ai/api/v1' }),
  OPENROUTER_MODEL: Type.String({ default: 'google/gemini-2.5-flash' }),
  // Cheap fast model used to classify prompt complexity before generation runs.
  OPENROUTER_CLASSIFIER_MODEL: Type.String({ default: 'google/gemini-2.5-flash' }),
  // Vision model for the image-to-app pre-pass: transcribes an attached design
  // image into a text UI spec for the (text-only) codegen model. Must be
  // multimodal (image input). gemini-2.5-flash is cheap + strong at UI transcription.
  OPENROUTER_VISION_MODEL: Type.String({ default: 'google/gemini-2.5-flash' }),
  // Astra clarifying questions: cheap, fast pre-build ambiguity gate + question
  // generation. Same fast-model family as the classifier/vision calls above —
  // this call must return well inside its own <=10s timeout (fail-open).
  OPENROUTER_QUESTIONS_MODEL: Type.String({ default: 'google/gemini-2.5-flash' }),
  // ── Astra (opencode harness) — the Controller drives `opencode serve`. ──
  // Codegen model (confirmed on OpenRouter in Phase 0). Fallback per D9 is
  // openrouter/anthropic/claude-sonnet-4 (one-line change).
  VESSEL_AGENT_MODEL: Type.String({ default: 'openrouter/deepseek/deepseek-v4-pro' }),
  VESSEL_AGENT_SMALL_MODEL: Type.String({ default: 'openrouter/deepseek/deepseek-v4-flash' }),
  // Model for the read-only `plan` agent (blank = leave opencode's default, i.e.
  // pure VESSEL_AGENT_MODEL). This defaults to the SAME model as the build on purpose.
  // The previous default (openrouter/anthropic/claude-sonnet-4) was a live
  // landmine: nothing in the pipeline routes to the plan agent today, but any
  // accidental plan invocation would have billed Sonnet-4 rates (~7x DeepSeek
  // input, ~17x output) against a spend cap tuned for DeepSeek — and it was
  // registered with DeepSeek's 131k context window, which is not Sonnet's, so
  // auto-compaction would have fired at the wrong boundary. Override per
  // environment if a genuinely stronger planner is ever wanted.
  VESSEL_AGENT_PLANNER_MODEL: Type.String({ default: 'openrouter/deepseek/deepseek-v4-pro' }),
  VESSEL_AGENT_OPENCODE_PORT: Type.String({ default: '8000' }),
  // Spend watchdog (Controller meters tokens itself — opencode has no cap).
  // Raised from the original 0.75: that cap was tight enough that it routinely
  // fired mid-build, killing a run before the clean-build-gate's verification
  // and repair turns (VESSEL_AGENT_CLEAN_BUILD_MAX_REPAIRS) got a chance to run — the
  // user was handed a truncated, unverified app instead of a finished one. 2.50
  // gives those loops real room without being an open-ended budget.
  VESSEL_AGENT_MAX_SPEND_USD: Type.String({ default: '2.50' }),
  // Fraction of VESSEL_AGENT_MAX_SPEND_USD at which the run should start winding down
  // gracefully (finish the current step, skip further exploration, favor
  // converging over adding scope) instead of running flat-out until the hard
  // cap kills it mid-turn. NOT implemented here — the spend watchdog lives in
  // src/services/controller/, owned by another agent. This only exposes the
  // knob (config.agent.spendWinddownRatio) for that watchdog to read. Validated
  // to (0, 1]; a value outside that range falls back to the 0.8 default rather
  // than producing a nonsensical wind-down point (<=0% or >100% of the cap).
  VESSEL_AGENT_SPEND_WINDDOWN_RATIO: Type.String({ default: '0.8' }),
  VESSEL_AGENT_NO_PROGRESS_TIMEOUT_MS: Type.String({ default: '180000' }),
  VESSEL_AGENT_MAX_WALLCLOCK_MS: Type.String({ default: '1800000' }),
  // Motion/3D gens only (composer style=animated|3d). The heavy web-experience
  // template's cold `next build` streams NO events, so a silent compile breaches
  // the standard no-progress budget and the pipeline SIGKILLs a healthy
  // container mid-gen. The spend cap above is deliberately NOT raised.
  VESSEL_AGENT_MOTION_NO_PROGRESS_TIMEOUT_MS: Type.String({ default: '420000' }),
  VESSEL_AGENT_MOTION_MAX_WALLCLOCK_MS: Type.String({ default: '2700000' }),
  // Ceiling on ONE opencode tool execution. A tool call in flight counts as
  // liveness (it emits one `running` event then nothing until it returns), so
  // the no-progress arm above is suppressed while one is running and THIS is the
  // budget that reaps a genuinely wedged tool. Orthogonal to the motion budgets.
  VESSEL_AGENT_TOOL_EXECUTION_TIMEOUT_MS: Type.String({ default: '900000' }),
  // How long a BUILDING turn may run without writing a single file. Every other
  // arm here measures activity, and web run-4 had 34 minutes and ~$0.90 of it —
  // tool calls flowing the whole time, chasing errors that were not there, with
  // the last file_write 37 minutes before the run went quiet. A reading loop and
  // a repair loop look identical by activity; what separates them is that a
  // repair eventually edits something. Applied ONLY to turns whose job is to
  // change files (build, repair) — a plan or audit turn writes nothing by
  // design. 0 disables the arm.
  VESSEL_AGENT_NO_WRITE_PROGRESS_TIMEOUT_MS: Type.String({ default: '600000' }),
  // How long a HEADLESS turn blocked on an unanswered opencode permission ask
  // may sit before the stall arm kills it. The host answers those asks in
  // milliseconds (controller/permission-responder.ts), so reaching this means
  // the reply never landed — a bug, caught fast. Deliberately far shorter than
  // the tool ceiling above: a blocked tool call is reported as `running` and
  // used to inherit that ceiling, which is how generation 70db5940 sat silent
  // for 12m06s with no breach at all. Clamped to
  // VESSEL_AGENT_NO_PROGRESS_TIMEOUT_MS.
  VESSEL_AGENT_PERMISSION_ASK_TIMEOUT_MS: Type.String({ default: '60000' }),
  // The same fuse for a turn whose asks reach a PERSON — an IDE thread turn,
  // where the ask goes out as a `permission_asked` frame and the answer comes
  // back on POST /runs/:id/permissions/:permissionId. Ten minutes, because the
  // number above is sized for "a reply never arrived" and this one is sized for
  // someone reading a diff, and three minutes loses that race routinely. NOT
  // clamped to the no-progress budget (see the clamp in spend-watchdog.ts) —
  // waiting is the feature here, not a stall. Still a fuse: a turn holds a
  // container, an open run row and a live agent session, so "the user closed
  // the laptop" has to end somewhere.
  VESSEL_AGENT_USER_PERMISSION_ASK_TIMEOUT_MS: Type.String({ default: '600000' }),
  // Blank = rules-only safety gate (no extra model spend); a slug adds a classifier.
  VESSEL_AGENT_SAFETY_CLASSIFIER_MODEL: Type.String({ default: '' }),
  VESSEL_AGENT_OPENCODE_DB: Type.String({ default: '/app/.astra-engine/astra.db' }),
  /**
   * Harness feature overrides, applied on top of the defaults the sealed config
   * carries (controller/opencode-config.ts DEFAULT_AGENT_FEATURES). A comma list
   * of dotted paths — `guard.verify=false,sse.replayEvents=500` — or a JSON
   * object. Reaches only containers created afterwards.
   */
  VESSEL_AGENT_FEATURES: Type.String({ default: '' }),
  // LLM GATEWAY — keeps the provider key out of workspace containers. A
  // container is given a token only it can use and calls the model through
  // `POST /internal/agent-llm/...` on this API, which holds the real key
  // (services/llm-gateway). Used only when VESSEL_AGENT_LLM_GATEWAY_URL is set;
  // 'false' here goes back to injecting the real key whatever the URL says, as
  // does a missing INTERNAL_SHARED_SECRET (nothing to mint from).
  VESSEL_AGENT_LLM_GATEWAY_ENABLED: Type.String({ default: 'true' }),
  // This API's origin as a SANDBOX reaches it (compose: http://api:3000) — not
  // the public URL: the gateway refuses anything that arrived through the edge.
  // NO DEFAULT, on purpose. Nothing can check from here that a sandbox reaches
  // the address, and when it does not (API run on the host; a firewall that
  // only lets sandboxes reach Squid) every model call fails to connect, which
  // the harness retries without limit: the turn spins instead of failing.
  // Blank = containers hold the real key, with the launcher's warning.
  VESSEL_AGENT_LLM_GATEWAY_URL: Type.String({ default: '' }),
  // CLEAN-BUILD GATE — host-side proof that the generated app compiles and
  // serves before the user is shown a preview. Set 'false' to fall back to the
  // model's own honour-system verification (the pre-gate behaviour).
  VESSEL_AGENT_CLEAN_BUILD_GATE: Type.String({ default: 'true' }),
  // How many repair turns a failing gate may drive. Each one is a real model
  // turn, so this is a spend decision: 2 clears the overwhelming majority of
  // generated-code defects, and a third rarely converges when the first two did
  // not. 0 disables repair while keeping the reporting.
  VESSEL_AGENT_CLEAN_BUILD_MAX_REPAIRS: Type.String({ default: '2' }),
  // Exa web-search API key. opencode's `websearch` tool
  // (Astra/packages/opencode/src/tool/websearch.ts, and the V2 core copy at
  // Astra/packages/core/src/tool/websearch.ts) is gated on EITHER this key
  // being set OR the active provider being opencode's own hosted provider
  // (`webSearchEnabled` in Astra/packages/opencode/src/tool/registry.ts:
  // `providerID === ProviderV2.ID.opencode || flags.exa || flags.parallel`).
  // VESSEL_AGENT_MODEL runs through OpenRouter/DeepSeek, not the opencode provider,
  // and nothing here has ever set an Exa/Parallel flag or key — so today the
  // tool is registered but effectively dead in every generation: no build has
  // ever been able to search the web for anything. Empty string (the default)
  // must mean "disabled", exactly like every other optional integration key in
  // this file — never a boot failure and never a crash inside opencode.
  EXA_API_KEY: Type.String({ default: '' }),
  // Pre-build domain research pass (src/services/generation/questions/domain-research.ts).
  // Default OFF — this ships as a flag-gated, NOT-YET-WIRED module (another
  // agent wires it into the pipeline); a flag-off deployment behaves exactly as
  // it did before the module existed. When wired and turned on, it runs ONE
  // extra cheap-model call ahead of a thin build to ground it in the real
  // domain (terminology, expected sections, proof points) before generation
  // starts — see domain-research.ts's module docblock for the full contract.
  VESSEL_AGENT_RESEARCH_ENABLED: Type.String({ default: 'false' }),
  // Same fast-model family as the other pre-build gates (OPENROUTER_QUESTIONS_MODEL,
  // the ambiguity gate, brief-expander) — this call must stay cheap and fail-open
  // well inside its own timeout, not reach for a slow/expensive model.
  VESSEL_AGENT_RESEARCH_MODEL: Type.String({ default: 'google/gemini-2.5-flash' }),
  // Run opencode's read-only `plan` agent BEFORE the build turn, in the same
  // session, so the builder executes a plan it already committed to instead of
  // deciding structure while it writes code. Costs one extra turn.
  //
  // The plan agent's model is VESSEL_AGENT_PLANNER_MODEL. Keep that in the DeepSeek
  // family: it is registered with DeepSeek's 131k context window, so a model
  // with a different window auto-compacts at the wrong boundary, and the spend
  // cap is tuned for DeepSeek rates. That mismatch was harmless while nothing
  // invoked the plan agent — it is not harmless now that this flag exists.
  VESSEL_AGENT_PLAN_PHASE_ENABLED: Type.String({ default: 'true' }),
  // Headless-render verification after a web build: load the real page in
  // Chromium, collect console errors, same-origin request failures, WebGL
  // health and per-canvas pixel variance, then repair what it finds.
  //
  // Default OFF until the image carrying Chromium has actually been built and
  // smoke-tested on a worker — the probe has never been executed against a real
  // container, so shipping it on by default would put an unproven step in front
  // of every generation.
  VESSEL_AGENT_VISUAL_VERIFY_ENABLED: Type.String({ default: 'false' }),
  // Repair rounds the visual gate may spend. Each is a full engine turn.
  VESSEL_AGENT_VISUAL_VERIFY_MAX_REPAIRS: Type.String({ default: '2' }),

  // Post-generation functionality audit. 'false' turns it off; anything else
  // leaves it on, which is the historical default from when it was read straight
  // off process.env in pipeline.service.ts.
  VESSEL_AGENT_FUNCTIONALITY_AUDIT: Type.String({ default: 'true' }),
  // How many times a truncated model turn may be continued before the run gives
  // up. Was read as process.env['VESSEL_AGENT_MAX_TRUNCATION_CONTINUATIONS'] ?? '2'.
  VESSEL_AGENT_MAX_TRUNCATION_CONTINUATIONS: Type.String({ default: '2' }),
  // Lifetime of an uploaded generation attachment before the janitor reclaims it.
  GENERATION_ATTACHMENT_TTL_HOURS: Type.String({ default: '24' }),
};
