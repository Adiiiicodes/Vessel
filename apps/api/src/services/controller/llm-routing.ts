// llm-routing.ts — WHICH LLM GATEWAY IS LIVE, and what a model is called there.
//
// ─── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// The OpenRouter credit balance ran out. The account has DeepInfra credit, and
// DeepInfra hosts the same three models we use behind an OpenAI-compatible
// endpoint. So the product needs to be able to route ALL LLM traffic through
// DeepInfra without deleting, forking, or degrading the OpenRouter path — which
// is still the one we want back the moment OpenRouter is topped up.
//
// `DEEPINFRA_ENABLED=true` flips the route. Anything else — unset, empty,
// 'false', 'TRUE ', garbage — is OpenRouter, exactly as it shipped. That
// asymmetry is deliberate: an unreadable value must never silently move real
// money to a different provider.
//
// > [!important] Video/image generation (fal.ai) is NOT affected. This toggle
// > covers chat-completions traffic only: the opencode engine inside the
// > sandbox, and the host-side side calls (questions gate, brief expander,
// > domain research, vision pre-pass, classifier, summariser, titles).
//
// ─── WHY THE MAPPING IS A TABLE AND NOT A STRING TRANSFORM ───────────────────
//
// DeepInfra's ids are neither a prefix swap nor a case fold of OpenRouter's:
//
//     openrouter/deepseek/deepseek-v4-pro  →  deepinfra/deepseek-ai/DeepSeek-V4-Pro
//                ^^^^^^^^ ^^^^^^^^^^^^^^^            ^^^^^^^^^^^ ^^^^^^^^^^^^^^^
//                vendor differs            AND       the model id is CamelCase
//
// while `google/gemini-2.5-flash` happens to be byte-identical on both. A
// transform that got either of those wrong would not fail at boot; it would fail
// as a 404 on the first real generation, after the container is warm and the
// user is watching. So the mapping is an explicit table, an unmapped slug is a
// BOOT error (see `validateLlmRouting`), and both directions are tested.
//
// ─── ONE BASE URL, AND IT ENDS IN `/openai` ──────────────────────────────────
//
// There used to be two, and the difference was the single easiest thing to get
// wrong here:
//
//   * host-side side calls append `/chat/completions` themselves, so they need
//     `https://api.deepinfra.com/v1/openai`.
//   * the in-container engine USED to go through `@ai-sdk/deepinfra`, whose
//     `createDeepInfra` builds every request URL as `${baseURL}/openai${path}`,
//     so its pinned base was `https://api.deepinfra.com/v1` — the suffix would
//     have doubled.
//
// The harness swap (packages/astra) ended that. It has no `@ai-sdk/deepinfra`;
// DeepInfra is declared through `@ai-sdk/openai-compatible`, which calls
// `${baseURL}/chat/completions` and appends NOTHING else. Left at `/v1`, every
// engine turn on the DeepInfra route went to `/v1/chat/completions`, off the
// OpenAI-compatible surface — and so did the LLM gateway, which re-roots
// `/chat/completions` onto this same constant. Both consumers now append the
// same path, so both need the same root.

/** The gateway all chat-completions traffic goes through. */
export type LlmRoute = 'openrouter' | 'deepinfra';

/** Env flag. ONLY the exact string 'true' enables DeepInfra — see the header. */
export const DEEPINFRA_ENABLED_ENV = 'DEEPINFRA_ENABLED';
/** Env var holding the DeepInfra key. Also the name `@ai-sdk/deepinfra` reads. */
export const DEEPINFRA_API_KEY_ENV = 'DEEPINFRA_API_KEY';

/**
 * Base URL for HOST-SIDE side calls — the caller appends `/chat/completions`.
 * Verified live: this is the OpenAI-compatible surface (chat completions +
 * /models).
 */
export const DEEPINFRA_SIDE_CALL_BASE_URL = 'https://api.deepinfra.com/v1/openai';

/**
 * Base URL pinned into the sealed agent config and forwarded to by the LLM
 * gateway. The SAME root as the side calls, `/openai` included: the harness
 * drives DeepInfra through `@ai-sdk/openai-compatible`, which appends only
 * `/chat/completions`. See the header — without the suffix every engine turn
 * on this route misses DeepInfra's OpenAI-compatible surface.
 */
export const DEEPINFRA_ENGINE_BASE_URL = DEEPINFRA_SIDE_CALL_BASE_URL;

/**
 * SDK package the PREVIOUS (opencode) harness loaded for this provider. The
 * current harness (packages/astra/src/llm/providers.ts) builds a provider for
 * three packages only — openai-compatible, anthropic, openai — and throws
 * "Unsupported provider package" for anything else, so opencode-config.ts no
 * longer puts this in the sealed config: DeepInfra is declared through
 * `@ai-sdk/openai-compatible`. Kept because llm-routing.test.ts pins it.
 */
export const DEEPINFRA_SDK_PACKAGE = '@ai-sdk/deepinfra';

/** opencode provider id (the first segment of a routed model ref). */
export const DEEPINFRA_PROVIDER_ID = 'deepinfra';

/**
 * Value written to `llm_call_events.provider_name` for a DeepInfra side call.
 *
 * DeepInfra's response carries no `provider` field — that is an OpenRouter
 * gateway concept, and DeepInfra IS the upstream. Recording the constant is
 * therefore a true statement, and it is what makes "which provider did this
 * generation actually run on" answerable from the ledger alone.
 */
export const DEEPINFRA_PROVIDER_NAME = 'DeepInfra';

/** opencode provider prefixes this module knows how to strip and re-apply. */
const ENGINE_PREFIXES = ['openrouter/', `${DEEPINFRA_PROVIDER_ID}/`] as const;

/**
 * OpenRouter slug (vendor/model, no gateway prefix) → DeepInfra model id.
 *
 * Every id on the right was confirmed present on DeepInfra's `/models` listing
 * before this table was written. Adding a model means probing it first: an
 * invented id is a 404 at generation time, and this table is the only thing
 * standing between a config typo and that outcome.
 */
const TO_DEEPINFRA: Readonly<Record<string, string>> = {
  'deepseek/deepseek-v4-pro': 'deepseek-ai/DeepSeek-V4-Pro',
  'deepseek/deepseek-v4-flash': 'deepseek-ai/DeepSeek-V4-Flash',
  // Identical slug on both gateways, and vision-capable on DeepInfra — so the
  // image-to-app pre-pass keeps working on this route. Listed EXPLICITLY rather
  // than falling through as an identity default: a silent identity default is
  // how an unhosted model reaches the wire and 404s.
  'google/gemini-2.5-flash': 'google/gemini-2.5-flash',
};

/** DeepInfra model id → OpenRouter slug. Derived, so the two cannot drift. */
const FROM_DEEPINFRA: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(TO_DEEPINFRA).map(([slug, id]) => [id, slug]),
);

/** Thrown for a model this route cannot serve. Loud on purpose. */
export class LlmRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmRoutingError';
  }
}

type EnvLike = Record<string, string | undefined>;

/**
 * The live route.
 *
 * Read from `process.env` on every call rather than memoised at module load:
 * the boot sequence loads `.env.<mode>` files INTO process.env (see
 * config/load-env.ts) after some modules have already been evaluated, and a
 * cached-at-import route would be read before that file was applied — the exact
 * class of bug load-env.ts exists to end.
 */
export function llmRoute(env: EnvLike = process.env): LlmRoute {
  return env[DEEPINFRA_ENABLED_ENV] === 'true' ? 'deepinfra' : 'openrouter';
}

/** True when DeepInfra is the live route. */
export function isDeepinfraRoute(env: EnvLike = process.env): boolean {
  return llmRoute(env) === 'deepinfra';
}

/** The DeepInfra API key, or '' when unset. */
export function deepinfraApiKey(env: EnvLike = process.env): string {
  return env[DEEPINFRA_API_KEY_ENV] ?? '';
}

/** Strip a leading `openrouter/` or `deepinfra/` gateway segment, if present. */
export function stripGatewayPrefix(ref: string): string {
  for (const prefix of ENGINE_PREFIXES) {
    if (ref.startsWith(prefix)) return ref.slice(prefix.length);
  }
  return ref;
}

/** The gateway segment of a model ref, or null when it carries none. */
export function gatewayPrefixOf(ref: string): string | null {
  for (const prefix of ENGINE_PREFIXES) {
    if (ref.startsWith(prefix)) return prefix.slice(0, -1);
  }
  return null;
}

/**
 * DeepInfra's id for a model, or undefined when DeepInfra does not host it.
 *
 * Accepts every form the config can carry: a bare slug
 * (`deepseek/deepseek-v4-pro`), an opencode ref
 * (`openrouter/deepseek/deepseek-v4-pro` — what VESSEL_AGENT_MODEL holds), and an
 * ALREADY-mapped id (`deepseek-ai/DeepSeek-V4-Pro`, with or without the
 * `deepinfra/` prefix) so the mapping is idempotent and a partially-migrated
 * env cannot double-map itself into a 404.
 */
export function deepinfraModelId(ref: string): string | undefined {
  const bare = stripGatewayPrefix(ref);
  if (FROM_DEEPINFRA[bare]) return bare;
  return TO_DEEPINFRA[bare];
}

/** The OpenRouter slug for a model ref, in whichever form it arrives. */
export function openrouterModelSlug(ref: string): string | undefined {
  const bare = stripGatewayPrefix(ref);
  if (TO_DEEPINFRA[bare]) return bare;
  return FROM_DEEPINFRA[bare];
}

/**
 * Route an ENGINE model ref (`<gateway>/<vendor>/<model>` — the shape VESSEL_AGENT_MODEL,
 * VESSEL_AGENT_SMALL_MODEL and VESSEL_AGENT_PLANNER_MODEL carry).
 *
 * OpenRouter route ⇒ returned UNCHANGED, byte for byte. That is the property the
 * whole toggle rests on and it is asserted in the tests.
 *
 * DeepInfra route ⇒ `deepinfra/<deepinfra-model-id>`, or throws. It throws
 * rather than falling back because a fallback here is a silent 404 mid-generation;
 * `validateLlmRouting` turns the same condition into a boot failure, so in
 * practice this throw is unreachable in a correctly-gated process.
 */
export function routeEngineModelRef(ref: string, env: EnvLike = process.env): string {
  if (!isDeepinfraRoute(env)) return ref;
  const id = deepinfraModelId(ref);
  if (!id) {
    throw new LlmRoutingError(
      `DEEPINFRA_ENABLED=true but model "${ref}" has no DeepInfra mapping. ` +
        `Known: ${Object.keys(TO_DEEPINFRA).join(', ')}. ` +
        `Add it to TO_DEEPINFRA in llm-routing.ts (after confirming DeepInfra hosts it) or change the env var.`,
    );
  }
  return `${DEEPINFRA_PROVIDER_ID}/${id}`;
}

/**
 * Route a SIDE-CALL model (`<vendor>/<model>` — the shape OPENROUTER_MODEL,
 * OPENROUTER_CLASSIFIER_MODEL, OPENROUTER_VISION_MODEL, OPENROUTER_QUESTIONS_MODEL
 * and VESSEL_AGENT_RESEARCH_MODEL carry). No gateway prefix on either side: this string
 * goes straight into the request body's `model` field.
 */
export function routeSideCallModel(model: string, env: EnvLike = process.env): string {
  if (!isDeepinfraRoute(env)) return model;
  const id = deepinfraModelId(model);
  if (!id) {
    throw new LlmRoutingError(
      `DEEPINFRA_ENABLED=true but model "${model}" has no DeepInfra mapping. ` +
        `Known: ${Object.keys(TO_DEEPINFRA).join(', ')}.`,
    );
  }
  return id;
}

/** Every model ref a boot check has to be able to route. */
export interface RoutableModels {
  /** name → configured value. Empty values are skipped (an unset optional model). */
  [envVarName: string]: string;
}

export interface LlmRoutingSummary {
  route: LlmRoute;
  /** Chat-completions base URL the HOST side calls will use. */
  sideCallBaseUrl: string;
  /** Base URL pinned into the sealed opencode config. */
  engineBaseUrl: string;
  /** Configured env var → the model id that will actually reach the wire. */
  models: Record<string, string>;
  /** True when the route's API key is present. */
  apiKeyPresent: boolean;
}

/**
 * Resolve every configured model against the live route, or THROW listing all
 * the ones that cannot be routed.
 *
 * Called once at boot (server.ts) so a bad `DEEPINFRA_ENABLED=true` +
 * unmapped-model combination is a refusal to start, not a 404 that surfaces on
 * the first paying generation twenty minutes later. Reports EVERY offender in
 * one message — fixing these one boot-crash at a time is a waste of a deploy.
 */
export function validateLlmRouting(
  models: RoutableModels,
  env: EnvLike = process.env,
): LlmRoutingSummary {
  const route = llmRoute(env);
  const resolved: Record<string, string> = {};
  const unmapped: string[] = [];

  for (const [name, value] of Object.entries(models)) {
    if (!value) continue;
    if (route === 'openrouter') {
      resolved[name] = value;
      continue;
    }
    const id = deepinfraModelId(value);
    if (id) resolved[name] = id;
    else unmapped.push(`${name}=${value}`);
  }

  if (unmapped.length > 0) {
    throw new LlmRoutingError(
      `DEEPINFRA_ENABLED=true but ${unmapped.length} configured model(s) have no DeepInfra mapping: ` +
        `${unmapped.join(', ')}. Known DeepInfra models: ${Object.keys(TO_DEEPINFRA)
          .map((slug) => `${slug} → ${TO_DEEPINFRA[slug]}`)
          .join('; ')}. ` +
        `Either point those env vars at a hosted model or add the mapping to ` +
        `src/services/controller/llm-routing.ts after confirming DeepInfra serves it.`,
    );
  }

  return {
    route,
    sideCallBaseUrl:
      route === 'deepinfra'
        ? DEEPINFRA_SIDE_CALL_BASE_URL
        : (env['OPENROUTER_BASE_URL'] ?? 'https://openrouter.ai/api/v1'),
    engineBaseUrl:
      route === 'deepinfra' ? DEEPINFRA_ENGINE_BASE_URL : 'https://openrouter.ai/api/v1',
    models: resolved,
    apiKeyPresent:
      route === 'deepinfra'
        ? deepinfraApiKey(env).length > 0
        : (env['OPENROUTER_API_KEY'] ?? '').length > 0,
  };
}

/** Every DeepInfra model id this build knows how to route to. Exported for tests. */
export function knownDeepinfraModelIds(): string[] {
  return Object.values(TO_DEEPINFRA);
}
