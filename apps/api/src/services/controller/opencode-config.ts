// opencode-config.ts — the sealed opencode.jsonc content injected into the
// container as OPENCODE_CONFIG_CONTENT (Astra_Plan §5, landmines §10).
//
// Single source of truth (versioned TS) for the harness config. Closes the known
// leak paths:
//   • disabled_providers incl "opencode" → the Zen/console provider can't self-arm
//     with the literal "public" key and egress to console.opencode.ai.
//   • explicit model + small_model → an unavailable default can't silently fall back.
//   • permission ruleset → worktree /app write and bash, webfetch denied (the
//     container egress allowlist is the real wall), and everything else left at
//     opencode's own defaults so a human can answer it — see the block below.
//
// > [!important] AN `ask` IS NO LONGER A DEADLOCK, AND THAT IS RECENT.
// > Until T098 nothing on the host could answer one. opencode's `Permission.ask`
// > parks the tool call on a Deferred settled only by
// > `POST /permission/:id/reply`, so an unanswered ask was silence until
// > something killed the container — 12m06s and $0.65 of it in generation
// > 70db5940. This file's job was to make every reachable rule resolve to
// > something other than `ask`.
// >
// > TWO THINGS ANSWER ONE NOW, and which one depends on who is watching:
// >
// >   a THREAD TURN from the IDE surfaces the ask as a `permission_asked` frame
// >   and waits (up to VESSEL_AGENT_USER_PERMISSION_ASK_TIMEOUT_MS) for
// >   `POST /runs/:id/permissions/:permissionId`;
// >
// >   a HEADLESS run — the generation pipeline, anything flagged `headless` —
// >   is answered in milliseconds by `permission-responder.ts`, which allows
// >   `read` and `doom_loop` and rejects the rest.
// >
// > So the rules below no longer have to dodge `ask`; they only have to say the
// > things that are true about the SANDBOX. What is left of the reachable set,
// > from opencode's agent defaults merged with this config (user rules merge
// > LAST and win — `Permission.merge` is a flat concat and `evaluate` takes
// > `findLast`):
// >
// >   read `*.env` / `*.env.*`  → `ask`, opencode's default, restored by T098.
// >   external_directory        → `ask` outside the harness's own whitelist,
// >                               opencode's default, restored by T098.
// >   doom_loop                 → `ask` (3 identical consecutive tool calls,
// >                               session/processor.ts). Never given a policy
// >                               `deny` ON PURPOSE: its ask is raised from the
// >                               stream processor, OUTSIDE any tool error
// >                               boundary, so a deny would turn a recoverable
// >                               loop into a dead turn.
// >   plan_enter / plan_exit    → `deny` by default on the agent that can't use
// >                               them; `allow` on the one that can. Never asks.
// >   everything else           → `*: allow` from opencode's defaults.
// >
// > The catch-all in `evaluate` also defaults to `ask` when NO rule matches. That
// > is now a prompt rather than a hang, but only where somebody is watching — a
// > headless run still depends on the responder being the thing that cannot be
// > out-argued by a rule set nobody enumerated.
//   • per-model limit.context (SINGULAR — `limit`, not `limits`, or auto-compaction
//     silently never fires and context overflows with no log).
//
// The env-scrub (only the live gateway's API key reaches the container) +
// models-fetch off are set by the container launcher, not here.
//
// ROUTE-AWARE. With DEEPINFRA_ENABLED=true the provider block is DeepInfra
// instead of OpenRouter — different SDK package, base URL and model ids, and no
// OpenRouter provider-preference options. With the flag off this emits exactly
// what it always emitted. See `src/services/controller/llm-routing.ts`.

import { PRICING_PER_MILLION } from './model-pricing.js';
import { openrouterProviderPrefs } from './openrouter-provider-prefs.js';
import {
  DEEPINFRA_ENGINE_BASE_URL,
  DEEPINFRA_PROVIDER_ID,
  isDeepinfraRoute,
  routeEngineModelRef,
  stripGatewayPrefix,
} from './llm-routing.js';

export interface AstraConfigInput {
  model: string;
  smallModel: string;
  /** Optional strong planner model (hybrid policy). Omit for pure-DeepSeek. */
  plannerModel?: string | undefined;
  /**
   * `<api>/internal/agent-llm` as reachable FROM the sandbox network. When set,
   * the provider's base URL is the host's LLM gateway instead of the provider,
   * and the env name below carries the container's gateway token rather than
   * the real key (services/llm-gateway). Omit for a direct call with a real key.
   */
  llmGatewayBase?: string | undefined;
}

/**
 * OpenRouter API base URL + SDK package. OPENCODE_CONFIG_CONTENT is parsed as a
 * V1 provider config (`ConfigProviderV1.Info`), where a provider's baseURL is the
 * plain-string `api` field and the SDK package is the separate `npm` field
 * (see v1/config/migrate.ts: `url = info.api ?? options.url`,
 * `api: info.npm ? { package: info.npm, url } : …`). We disable the models.dev
 * fetch (OPENCODE_DISABLE_MODELS_FETCH) for sealing, so the catalog never learns
 * OpenRouter's baseURL and it resolves to undefined → the SDK builds
 * "undefined/chat/completions" and every generation dies with a URL parse error.
 * Pinning `api` + `npm` here restores it fully offline. The apiKey is NOT set
 * here — the OpenRouter SDK reads it from the injected OPENROUTER_API_KEY env, so
 * the secret never enters the config string.
 */
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
// The harness (packages/astra) ships three provider packages and OpenRouter's own is
// not one of them. OpenRouter speaks the OpenAI chat-completions wire format, so it
// is driven through the generic package; `options.provider` (upstream pinning) is
// forwarded into the request body unchanged. DeepInfra is the same story.
const OPENROUTER_SDK_PACKAGE = '@ai-sdk/openai-compatible';
const OPENAI_COMPATIBLE_SDK_PACKAGE = '@ai-sdk/openai-compatible';

/**
 * Harness features on by default (packages/astra/src/phase2/features.ts — every one
 * is OFF in the harness itself). This is the set the earlier pipeline ran in production,
 * minus the flags that need its host pipeline, plus `guard.verify`: a thread turn has no
 * host-side gate behind it, so the agent checks its own work (typecheck, then
 * build:verify, when the workspace declares them) before it is allowed to stop.
 *
 * Override per deployment with VESSEL_AGENT_FEATURES, which the launcher passes to
 * the container as ASTRA_FEATURES; the harness applies it on top of this block.
 */
export const DEFAULT_AGENT_FEATURES = {
  cacheStable: { freezeSystem: true, freezeTools: true, freezeDate: true, persistReminders: true },
  compaction: { fork: true },
  guard: { stuck: true, verify: true },
  invalid: { echoCapChars: 800 },
  sse: { replayEvents: 20000 },
  dispose: { scoped: true },
  tools: { multiOp: true },
  telemetry: { enabled: true },
} as const;

/**
 * Always-on UI/UX design skill. opencode resolves `instructions` file paths and
 * injects their CONTENTS into EVERY session's system prompt (session/instruction.ts),
 * so this universal design skill (baked into the image at build time) steers the
 * visual bar of every generation — web (Tailwind/shadcn) and mobile (React Native)
 * alike — without depending on the model choosing to open the file. Read-only
 * `/opt/resources/*` is already permitted by the ruleset below.
 */
const UI_UX_SKILL_PATH = '/opt/resources/skills/ui-ux-design/SKILL.md';

/**
 * On-demand skill library root. opencode's skill discovery (skill/index.ts) only
 * scans `~/.claude`/`~/.agents`, the config dirs, and `cfg.skills.paths` — it has
 * NO default that reaches /opt/resources, so without this entry every skill baked
 * into the image except the force-injected one above is invisible to the model
 * (it can neither list nor load them; this was live for months). Declaring the
 * root here makes discovery scan `**\/SKILL.md` beneath it, list each skill's
 * frontmatter name+description in the system prompt's <available_skills> block,
 * and serve the full content through the `skill` tool on demand — which is the
 * whole point of shipping skills in the image.
 */
const SKILLS_ROOT = '/opt/resources/skills';

/**
 * DeepSeek V4 context window (tokens). Drives auto-compaction reserve. Exported
 * because it is also the denominator for "does this session have headroom for
 * another turn?" decisions on the host side (see sandbox/audit-session.ts) — one
 * source of truth for the window the container is configured with.
 */
export const MODEL_CONTEXT_TOKENS = 131_072;
const DEEPSEEK_CONTEXT = MODEL_CONTEXT_TOKENS;

/**
 * Per-response output cap (tokens). The harness config schema
 * (`ConfigV2.Model.Limit`) is validated at server boot and REJECTS a `limit`
 * that carries `context` without `output` ("Missing key" → ConfigInvalidError →
 * /config 400 → the warm-pool health gate never goes green). 8192 is the safe
 * floor every target model (DeepSeek V4, Sonnet-4 via OpenRouter) accepts.
 *
 * > [!warning] This used to end "the harness streams file writes across tool
 * > calls so this per-turn cap is ample". That is FALSE, and it cost two
 * > generations before anyone read it sceptically. A tool call is ATOMIC — its
 * > arguments are one JSON blob inside one response — so nothing streams a
 * > `write`/`edit` across calls, and a file larger than the remaining budget
 * > simply cannot be emitted. The response is cut off mid-JSON, opencode records
 * > the call as `input: {}` / `Tool execution aborted`, and the turn ends 200 and
 * > idle. `app/page.tsx` in the web-experience template is 22 KB, so it was the
 * > one file in a fresh build guaranteed to overrun.
 *
 * WHY THE NUMBER STAYS ANYWAY. Raising it is an optimisation, not the fix, and
 * it is the one change here that can take the whole fleet down: a `limit.output`
 * some target model rejects is a boot-time ConfigInvalidError, which fails
 * /config, which means warm containers never report healthy. Proving a higher
 * value safe needs the value validated against every model in `MODEL_PRICING` on
 * a live harness — not a guess from the host side.
 *
 * What removes the defect regardless of this number is the continuation loop in
 * `session.ts`: a turn cut off here is told to carry on, bounded, and the work
 * lands across two responses instead of being lost in one. That converts a
 * silent truncation into at worst a slower turn, and — if it still cannot
 * finish — into a `truncated` finding the repair loop acts on. Raise this later
 * to save the extra round trip; do NOT raise it expecting the bug to go away,
 * because a big enough file overruns any finite cap.
 */
const MODEL_MAX_OUTPUT = 8_192;

/**
 * OpenRouter prices in USD per 1,000,000 tokens, keyed by model slug (provider
 * segment stripped). The harness computes its own reported spend from these
 * (`tokens.<kind> × cost.<kind> / 1_000_000`), so WITHOUT them every cost_update
 * reports $0 and the spend-watchdog is blind.
 */
// DERIVED, not hand-copied. "Kept in sync with spend-watchdog.ts RATES" is what
// this used to claim, and it was not: on 2026-08-03 this table priced
// deepseek-v4-flash output at $0.40/1M, the watchdog priced it at $0.196/1M, and
// OpenRouter charged $0.28/1M. Both copies were wrong in different directions,
// and there was no way to notice. See `model-pricing.ts`.
const MODEL_PRICING = PRICING_PER_MILLION;

/**
 * OpenRouter PROVIDER ROUTING (provider preferences). Without this, OpenRouter is
 * free to serve `deepseek/deepseek-v4-pro` from whichever upstream it likes, and
 * those upstreams differ in price AND in whether they honour prompt caching. Our
 * spend number is computed from a LOCAL price table (MODEL_PRICING / the
 * spend-watchdog RATES), so an upstream swap is completely invisible to us and
 * shows up only as a credit-balance delta that the meter can't explain. Pinning
 * the routing is what makes the local price table a true statement.
 *
 * HOW IT REACHES THE WIRE. A V1 config model's `options` record is lowered by
 * ConfigProviderOptionsV1 (`@openrouter/ai-sdk-provider` → the openaiCompatible
 * lowerer, which clones the record verbatim) into the model's request body, and
 * ProviderTransform then hands it to the SDK as `providerOptions.openrouter.*`.
 * The OpenRouter SDK serialises those keys into the chat-completions body, so
 * `provider: {...}` lands exactly where OpenRouter's provider-preferences API
 * expects it. Keys stay snake_case on purpose — only TOP-LEVEL option keys are
 * camelised on the way through, nested values are passed as written.
 *
 * `order` prefers the model's FIRST-PARTY upstream (the vendor segment of the
 * slug: `deepseek/deepseek-v4-pro` → `deepseek`). That is both the endpoint whose
 * published prices the local table mirrors and the one that implements the
 * vendor's own prompt caching — third-party re-hosts frequently do neither.
 *
 * THE VENDOR PIN NEVER MATCHED (measured 2026-08-03, production key).
 *
 * `order:["deepseek"]` has been a no-op since the day it was written. This
 * account has the DeepSeek first-party provider on its ACCOUNT-LEVEL ignored
 * list, and an account exclusion cannot be overridden by a per-request
 * preference — with `allow_fallbacks:false` OpenRouter answers 404 "No endpoints
 * found", which is exactly what a probe returned. With `allow_fallbacks:true`
 * (what shipped) the filtered entry is SILENTLY DROPPED and the request is
 * routed to whatever is left. Live probes landed on Novita at $1.168/M prompt —
 * 2.7× DeepSeek's $0.435/M and 27× worse on cache reads ($0.0986/M vs
 * $0.003625/M) — and one $2.02 generation reconciles almost exactly against
 * GMICloud's full rate. The damage compounds: hopping upstreams also keeps every
 * provider's prefix cache cold, so a workload that is ~92% cache reads pays the
 * full input rate on all of it.
 *
 * THE FIX: `order:["deepseek","streamlake"], allow_fallbacks:false` for
 * DeepSeek models. `order` is tried in sequence and `allow_fallbacks:false` only
 * forbids going BEYOND the list, so this self-heals: StreamLake serves today
 * ($0.4728/M prompt, $0.0394/M cache read, 95.5% uptime — a verified probe cost
 * $0.0000099 against Novita's $0.0000245 on the identical call), and the moment
 * the first-party provider is un-ignored in the dashboard, DeepSeek takes the
 * traffic back automatically with no code change. StreamLake is also the only
 * listed endpoint for v4-flash, where first-party does not appear at all;
 * keeping "deepseek" first there is harmless.
 *
 * UPDATE 2026-12-31: neither host lists v4-pro any more, so v4-pro has its own
 * order (SiliconFlow, then DeepInfra fp8) in DEEPSEEK_MODEL_PROVIDER_ORDER.
 *
 * > [!warning] Accepted trade-off. `allow_fallbacks:false` means that if BOTH
 * > DeepSeek (account-blocked today) and StreamLake are down, these calls FAIL
 * > rather than silently landing on an 8-27× more expensive host. That is the
 * > deliberate choice (user directive 2026-08-03: minimise OpenRouter spend) —
 * > a hard, visible failure is cheaper than an invisible bill, and the local
 * > price table is only a true statement while the routing is actually pinned.
 * > Effective availability is 95.5% now and 99.9% once first-party is unblocked.
 *
 * Non-DeepSeek models (e.g. the Claude planner) keep the generic vendor-segment
 * pin with fallbacks ON — nothing has been measured for them, and inventing
 * secondary pins for providers we have not priced would repeat this bug.
 *
 * The function itself lives in `openrouter-provider-prefs.ts` because the
 * host-side side-call client needs the identical routing.
 */

/**
 * Strip the leading gateway segment (`openrouter/` or `deepinfra/`) from an
 * opencode model ref, leaving the key the provider's `models` record is under.
 */
function modelKey(ref: string): string {
  return stripGatewayPrefix(ref);
}

/**
 * The read-only agent a thread's question turn runs as (`thread-policy.ts`).
 *
 * WHY NOT `plan`, which is what question turns ran as until now. `plan` is
 * read-only by its NATIVE rules, and the harness assembles an agent's rules as
 * `defaults ++ native ++ top-level config permission ++ config agent permission`
 * (packages/astra/src/agents/table.ts), last match wins. The top-level
 * `edit: 'allow'` below therefore lands AFTER plan's `edit: deny` and beats it:
 * a "read-only" question turn could edit, and always could run bash. Only the
 * per-agent block merges after the top-level one, so that is where a rule has
 * to be for the sealed config's own `allow` not to undo it.
 */
export const ANSWER_AGENT = 'answer';

/**
 * What {@link ANSWER_AGENT} may not do. Prompt text is not a safety boundary,
 * so every tool that can change the workspace is denied by rule — and a tool
 * whose last matching rule is a blanket deny is not even shown to the model.
 *
 *   edit      — write, edit, patch and the multi-file tools all ask as `edit`.
 *   bash      — ALL of it. A pattern list of "safe" commands is one `>` or one
 *               `node -e` away from a write; read, grep, glob and list are
 *               their own tools and stay allowed.
 *   task      — a subagent runs under ITS OWN agent rules (`general` can edit,
 *               `explore` has bash), so leaving this open hands back everything
 *               the two lines above took away.
 *   webfetch  — as everywhere; the egress wall is the real boundary.
 *   question / plan_enter — a question turn answers, it does not interview the
 *               user or switch itself into a mode that can build.
 */
export const ANSWER_AGENT_PERMISSION = {
  edit: 'deny',
  bash: 'deny',
  task: 'deny',
  webfetch: 'deny',
  question: 'deny',
  plan_enter: 'deny',
} as const;

/**
 * Which model ref an opencode agent runs — the ONE statement of that rule.
 *
 * `buildOpencodeConfig` writes it into the harness config, and `session.ts` reads
 * it back to label and price the turn's ledger rows. Those were two independent
 * copies of the same mapping, which is a shape that drifts silently: the config
 * decides what actually runs and the ledger decides what we believe ran, so when
 * they disagree the money is wrong and nothing says so. Sharing the function is
 * what keeps `agent.<name>.model` and `llm_call_events.model` the same claim.
 *
 * Undefined agent ⇒ opencode's default, `build`.
 */
export function modelForAgent(
  agent: string | undefined,
  refs: { model: string; plannerModel?: string | undefined },
): string {
  // `answer` reads and reasons like `plan` does, and runs the same model.
  if ((agent === 'plan' || agent === ANSWER_AGENT) && refs.plannerModel) return refs.plannerModel;
  return refs.model;
}

/**
 * Build the sealed opencode config object. Exported for tests.
 *
 * TWO SHAPES, ONE FUNCTION. With `DEEPINFRA_ENABLED=true` the provider block
 * becomes DeepInfra — its SDK package, its base URL, its model ids — and the
 * OpenRouter provider-preference `options` are DROPPED, because
 * `provider: {order, allow_fallbacks}` is an OpenRouter gateway concept with no
 * meaning at a first-party host. Sending it anyway would be an unknown field in
 * every request body for no benefit, and it would read to the next person as
 * though upstream pinning were still doing something.
 *
 * With the flag off, every byte of this config is what shipped.
 */
export function buildOpencodeConfig(
  input: AstraConfigInput,
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const deepinfra = isDeepinfraRoute(env);
  const providerId = deepinfra ? DEEPINFRA_PROVIDER_ID : 'openrouter';
  // Through the gateway the SDK still appends `/chat/completions`; the gateway
  // re-roots that onto the same pinned provider URL (llm-gateway.routes.ts).
  const baseUrl = input.llmGatewayBase
    ? `${input.llmGatewayBase}/${providerId}`
    : deepinfra
      ? DEEPINFRA_ENGINE_BASE_URL
      : OPENROUTER_BASE_URL;
  const sdkPackage = deepinfra ? OPENAI_COMPATIBLE_SDK_PACKAGE : OPENROUTER_SDK_PACKAGE;
  // The harness reads a provider's key from the env names listed here; it has no
  // built-in table of them (opencode did).
  const keyEnv = deepinfra ? 'DEEPINFRA_API_KEY' : 'OPENROUTER_API_KEY';

  // Route the three refs ONCE, here, so `model`, `small_model`, `agent.*.model`
  // and the `models` record can never disagree about what is running. Throws on
  // an unmapped model — server.ts validates the same set at boot so this is
  // unreachable in a correctly-gated process.
  const model = routeEngineModelRef(input.model, env);
  const smallModel = routeEngineModelRef(input.smallModel, env);
  const plannerModel = input.plannerModel
    ? routeEngineModelRef(input.plannerModel, env)
    : undefined;

  const models: Record<string, unknown> = {};
  // Register every model we may route to (codegen + small + optional planner) with
  // its context limit so auto-compaction fires.
  const refs = [model, smallModel, ...(plannerModel ? [plannerModel] : [])];
  for (const ref of refs) {
    const key = modelKey(ref);
    // `limit.context` is SINGULAR by design — see file header. `output` is
    // REQUIRED alongside it or the config schema rejects the whole payload.
    // `cost` (USD per 1M tokens) lets the harness report real spend, not $0.
    // Priced by the ROUTED ref, so a DeepInfra run reports DeepInfra rates.
    const pricing = MODEL_PRICING[key];
    models[key] = {
      limit: { context: DEEPSEEK_CONTEXT, output: MODEL_MAX_OUTPUT },
      ...(pricing
        ? { cost: { input: pricing.input, output: pricing.output, cache_read: pricing.cache_read } }
        : {}),
      // Pin which OpenRouter upstream serves this model — see the note above.
      // OpenRouter path only: see this function's docblock.
      ...(deepinfra ? {} : { options: { provider: openrouterProviderPrefs(key) } }),
    };
  }
  // Hybrid model policy (user choice): a strong PLANNER (Claude Sonnet via OpenRouter)
  // for the read-only `plan` agent; DeepSeek V4 Pro for the default `build` codegen.
  // Cheap + high ceiling. Omit the planner → pure-DeepSeek.
  //
  // BOTH agents are pinned EXPLICITLY, and `build` is pinned even when there is no
  // planner. Only `plan` used to be named; `build` inherited the top-level
  // `model`. Inheritance is not observable from the outside, and on 2026-08-03
  // generation feb1c2c2 ran its ENTIRE build turn — agent `build`, per the
  // session DB — on `anthropic/claude-sonnet-4`, the PLANNER model, because the
  // build turn continues the plan turn's session and the session carried the
  // model with it. The ledger recorded every one of those calls as DeepSeek and
  // the spend cap metered them at DeepSeek rates, so a $1.04 run was checked
  // against a $0.75 budget and passed.
  //
  // Naming both is what makes the two settings independent: a mistake in
  // VESSEL_AGENT_PLANNER_MODEL can no longer decide what the build agent runs, and vice
  // versa. `agent` is now always present — an empty object was only ever omitted
  // to keep the config minimal, and there is nothing to omit once `build` is in
  // it.
  const agent: Record<string, unknown> = {
    build: { model },
    ...(plannerModel ? { plan: { model: plannerModel } } : {}),
    // `mode: 'primary'` + `hidden` are load-bearing: a config agent the harness
    // has never heard of defaults to `mode: 'all'`, which lists it in the task
    // tool's description as a subagent the build agent may spawn. The model is
    // pinned for the same reason `build`'s is — see above — and through
    // `modelForAgent`, so the ledger prices the turn as what ran.
    [ANSWER_AGENT]: {
      model: modelForAgent(ANSWER_AGENT, { model, plannerModel }),
      mode: 'primary',
      hidden: true,
      permission: ANSWER_AGENT_PERMISSION,
    },
  };
  return {
    $schema: 'https://opencode.ai/config.json',
    model,
    small_model: smallModel,
    agent,
    autoupdate: false,
    // Always load the universal UI/UX design skill into every session's system
    // prompt so every generated app clears the same visual bar (see the path const).
    instructions: [UI_UX_SKILL_PATH],
    // Make the baked-in skill library discoverable (see SKILLS_ROOT — without
    // this, only the injected skill above ever reaches the model). `urls` stays
    // absent: remote skill fetch is both unwanted and blocked by the egress wall.
    skills: { paths: [SKILLS_ROOT] },
    // Seal the provider catalog: ONLY the live gateway may arm. The other one is
    // disabled by name in both directions, so a stale credential in the container
    // env can never quietly become the route.
    disabled_providers: [
      'opencode',
      'anthropic',
      'openai',
      'google',
      'azure',
      'bedrock',
      'vertex',
      ...(deepinfra ? ['openrouter'] : [DEEPINFRA_PROVIDER_ID]),
    ],
    provider: {
      [providerId]: {
        // V1 provider config: `api` = baseURL string, `npm` = SDK package. Together
        // they supply what the catalog would otherwise pull from models.dev (kept
        // sealed off).
        //
        // The apiKey is NOT set here — each SDK reads it from its own env var
        // (OPENROUTER_API_KEY / DEEPINFRA_API_KEY), injected by the container
        // launcher, so the secret never enters this config string.
        //
        // > [!warning] The DeepInfra base URL ENDS IN `/openai`. The generic
        // > `@ai-sdk/openai-compatible` package calls `${api}/chat/completions`
        // > and adds nothing; the `/openai` that `@ai-sdk/deepinfra` appended
        // > left with that package. See llm-routing.ts.
        npm: sdkPackage,
        api: baseUrl,
        env: [keyEnv],
        models,
      },
    },
    // ── THE PERMISSION RULESET ────────────────────────────────────────────
    //
    // T098 REMOVED TWO RULES FROM THIS BLOCK, and the removal is the point of
    // the task rather than a tidy-up. Both existed for one reason: nobody could
    // answer an ask, so any rule that resolved to `ask` was a deadlock. That is
    // no longer true — a thread turn driven from the IDE surfaces the ask as a
    // `permission_asked` frame and takes the answer on
    // `POST /runs/:id/permissions/:permissionId` — and a rule written to dodge
    // a deadlock is a rule that decides on the user's behalf once there is a
    // user.
    //
    // GONE #1: `read: { '*.env': 'allow', '*.env.*': 'allow' }`.
    // opencode's own default (agent/agent.ts `defaults`) mirrors GitHub's
    // Node.gitignore and asks before reading any dotenv file:
    //     read "*" → allow · "*.env" → ask · "*.env.*" → ask · "*.env.example" → allow
    // We overrode it because generation 70db5940 (2026-08-03) asked to read
    // `app/.env.local` in the `drizzle-neon` skill, was never answered, emitted
    // NOTHING for 12m06s, and ended only when its container was destroyed —
    // $0.65 spent, no app. The override was correct for a headless run and it
    // is the wrong default for an IDE: a user watching an agent open the file
    // that holds their database URL should be the one who says yes.
    //
    // The deadlock has not come back, because it was never the RULE that fixed
    // it — the net under the rule did. `permission-responder.ts` still answers
    // `read` with `once` in `auto` mode, so every headless run behaves exactly
    // as it did, and every IDE turn asks. The rule and the responder used to say
    // the same thing twice; now the responder is the only one saying it, in the
    // one place that knows whether anyone is listening.
    //
    // GONE #2: `external_directory: { '*': 'deny', '/opt/resources/*': 'allow' }`.
    // opencode's default here is `ask`, NOT deny, plus an allow-list of its own
    // (the truncation dir, its tmp dir, and every configured skill and reference
    // directory — see `skills.paths` above). Our `deny` was therefore MORE
    // restrictive than stock in a way that was never intended: it silently
    // turned off the harness's own whitelist and made a legitimate skill read
    // an error. Going back to the default restores that whitelist and routes
    // everything else to a human — and in `auto` mode the responder rejects it,
    // which is the same refusal the `deny` produced, arriving as a tool error
    // the model can adapt to rather than as a rule it cannot see.
    //
    // WHAT STAYED, AND WHY EACH IS ABOUT THE SANDBOX RATHER THAN ABOUT TASTE:
    //
    //   `edit: 'allow'` / `bash: 'allow'` — the agent's whole job in this
    //   product is to edit /app and run commands in it, inside a container the
    //   platform built for exactly that and throws away afterwards. Sending
    //   those to a human means a permission dialog per edit, which is not
    //   human-in-the-loop, it is a broken product. The sandbox IS the boundary
    //   for these two: bash cannot leave the container, and `edit` outside the
    //   worktree hits `external_directory` above, which now asks.
    //
    //   `webfetch: 'deny'` — the only rule here that is genuinely a security
    //   boundary and NOT a stand-in for a missing human. The container's egress
    //   allowlist is the real wall; this makes the tool refuse in the model's
    //   own vocabulary instead of hanging on a connection that will never open.
    //   A user cannot usefully consent to it either, because approving it does
    //   not make the network reachable.
    permission: {
      edit: 'allow',
      bash: 'allow',
      webfetch: 'deny',
    },
    compaction: {
      auto: true,
    },
    experimental: { astra: DEFAULT_AGENT_FEATURES },
  };
}

/** Serialize the sealed config for OPENCODE_CONFIG_CONTENT injection. */
export function buildOpencodeConfigContent(
  input: AstraConfigInput,
  env: Record<string, string | undefined> = process.env,
): string {
  return JSON.stringify(buildOpencodeConfig(input, env));
}
