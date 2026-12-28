// Application config — loaded and validated at startup
// Uses satisfies for type-safe config objects (practice #20)

import { loadEnvFiles } from './load-env.js';
import { parseEnv } from './env/index.js';
import { resolvePriceBasis } from './env/billing.js';
import {
  DEEPINFRA_SIDE_CALL_BASE_URL,
  llmRoute,
} from '../services/controller/llm-routing.js';

// MUST stay immediately before parseEnv(). parseEnv() reads process.env at
// MODULE SCOPE, so the env files have to be in process.env by this line or the
// whole config object is built from schema defaults. Doing it here rather than
// in an entry point means every consumer — the server, migrate, the deploy's env
// gate — gets the same env by construction, whatever imports it first. See
// load-env.ts for why the PM2 `--require dotenv/config` preload could not be
// trusted to do it.
loadEnvFiles();

/**
 * The validated environment.
 *
 * Exported so code that needs a raw value can read `env.SOME_KEY` instead of
 * `process.env.SOME_KEY`. The difference is not stylistic: `env` has been
 * checked against the schema and had its defaults applied, so a missing or
 * misspelled key fails at boot with a named error rather than surfacing as
 * `undefined` deep inside a request. Prefer a typed `config.*` field where one
 * exists; `env` is for the values that do not warrant one.
 */
export const env = parseEnv();

/**
 * The live LLM gateway. Resolved from the PARSED env (so the schema default
 * applies) rather than raw `process.env`, and once, so every consumer in this
 * file is answering the same question with the same answer.
 */
const LLM_ROUTE = llmRoute({ DEEPINFRA_ENABLED: env.DEEPINFRA_ENABLED });

/**
 * Base URL host-side side calls append `/chat/completions` to. On the DeepInfra
 * route this OVERRIDES OPENROUTER_BASE_URL rather than requiring the operator to
 * also repoint it — two env vars that must agree is two env vars that will
 * eventually disagree, and the failure mode is calling DeepInfra's endpoint with
 * OpenRouter's key or vice versa.
 */
const LLM_SIDE_CALL_BASE_URL =
  LLM_ROUTE === 'deepinfra' ? DEEPINFRA_SIDE_CALL_BASE_URL : env.OPENROUTER_BASE_URL;

/** Parse time strings like '15m', '7d' to milliseconds */
function parseTimeToMs(time: string): number {
  const match = time.match(/^(\d+)(ms|s|m|h|d)$/);
  if (!match) throw new Error(`Invalid time format: ${time}`);
  
  const value = parseInt(match[1]!, 10);
  const unit = match[2]!;
  
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  
  return value * (multipliers[unit] ?? 1);
}

/**
 * Parse an env numeric that MUST be a positive integer, falling back when it is
 * not.
 *
 * `parseInt('', 10)` is NaN, and the env schema's `Type.String({ default })`
 * only supplies its default when the variable is ABSENT — a variable that is
 * present but EMPTY (`FAL_TIMEOUT_MS=` in a .env, or an unset value injected by
 * a deploy template) satisfies the schema and parses to NaN. NaN then propagates
 * silently: `setTimeout(NaN)` fires immediately, `frameCount <= 0` does not
 * reject it, and the failure surfaces as an inexplicable degraded feature rather
 * than a boot error. Anchoring on the documented default is the safe answer.
 */
export function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Same contract as `positiveInt`, but ZERO is a legitimate configured value
 * rather than a symptom of an empty variable.
 *
 * Needed wherever 0 is the documented OFF switch — SCROLL_VIDEO_MOBILE_FRAME_
 * WIDTH=0 means "one sequence for every device". Under `positiveInt` that 0
 * would be indistinguishable from garbage and the default would be restored, so
 * the kill switch would not switch anything off. NaN and negatives still fall
 * back, which is the property the whole layer exists for.
 */
export function nonNegativeInt(raw: string | undefined, fallback: number): number {
  const parsed = parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Same contract as `positiveInt` for a fractional value — sub-dollar prices
 * (`FAL_IMAGE_USD_PER_IMAGE=0.06`) truncate to 0 under parseInt, which would
 * silently drop the media half of a reported generation cost.
 *
 * Zero is REJECTED along with negatives and NaN: a price of zero is never a
 * deliberate configuration, it is an empty or malformed variable, and taking it
 * literally would report a paid clip as free.
 */
export function positiveFloat(raw: string | undefined, fallback: number): number {
  const parsed = parseFloat(String(raw ?? ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Same contract as `positiveFloat` for a value that must be a ratio in (0, 1] —
 * VESSEL_AGENT_SPEND_WINDDOWN_RATIO is a fraction of the spend cap, and a value at or
 * below 0 (wind down immediately, or never) or above 1 (wind down after the
 * hard cap already fired) is not a usable graceful-wind-down point. Falls back
 * to the documented default rather than let a malformed/empty env var reach
 * the watchdog as a nonsensical threshold.
 */
export function ratioFraction(raw: string | undefined, fallback: number): number {
  const parsed = parseFloat(String(raw ?? ''));
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : fallback;
}

export interface AppConfig {
  server: {
    port: number;
    host: string;
    env: 'development' | 'production' | 'test';
    /** Comma-separated list of allowed CORS origins */
    corsOrigins: string;
    /** Number of trusted reverse-proxy hops — passed directly to Fastify trustProxy */
    proxyHops: number;
  };
  database: {
    url: string;
  };
  redis: {
    url: string;
  };
  /**
   * Token verification. No private key and no refresh lifetime: this service
   * has not signed a token since T059 — apps/auth does — and `accessExpiryMs`
   * survives as the TTL for the revocation records the API writes, not as a
   * statement about how long a token lives.
   */
  jwt: {
    publicKey: string;
    accessExpiryMs: number;
    issuer: string;
  };
  /**
   * Internal service-to-service auth. Every hop that carries no user JWT — the
   * sandbox -> API callbacks, preview registration, and the API -> in-container
   * agent direction — authenticates with `sharedSecret`, or with mTLS when
   * `mtlsEnabled` is on (the shared secret is then the fallback, not the path).
   */
  internal: {
    sharedSecret: string;
    mtlsEnabled: boolean;
    mtlsCaPath: string;
    mtlsClientCertPath: string;
    mtlsClientKeyPath: string;
  };
  /** Mobile-lane runtime knobs (Expo dev server + tunnel transport). */
  mobile: {
    expoTunnelEnabled: boolean;
    expoToken: string;
    ngrokAuthtoken: string;
  };
  /** Expo preview reverse-proxy (web iframe + Expo Go). */
  preview: {
    /** Master switch — when false the proxy server never binds a port. */
    proxyEnabled: boolean;
    /** Dedicated port for the preview proxy http server. */
    proxyPort: number;
    /** Subdomain suffix that identifies a preview host; label before it = projectId. */
    hostSuffix: string;
    /** Scheme advertised in preview/QR URLs (https prod, http local). */
    publicScheme: string;
    /** Redis TTL (seconds) for a registered preview target. */
    targetTtlS: number;
    /**
     * Acceptable shared secrets for the internal preview-registration callback.
     * The caller sends `x-internal-auth`. Kept as an array so a secret rotation
     * can accept old+new for one deploy; today it holds INTERNAL_SHARED_SECRET
     * alone. Empty = endpoint refuses every request (loud-fail safer than
     * silent allow).
     */
    internalAuthSecrets: string[];
  };
  /** LLM credentials forwarded into the generation container (IC-routing path). */
  generation: {
    anthropicApiKey: string;
    openrouterApiKey: string;
    /**
     * Semantic stall watchdog — minutes of no non-heartbeat SSE activity before
     * streamWithSummary aborts the upstream fetch and classifies the run
     * `timed_out`. The agent's heartbeat keeps the transport alive even when the
     * pipeline itself makes no progress, so idle-timeout alone never fires.
     */
    stallTimeoutMinutes: number;
  };
  rateLimit: {
    max: number;
    windowMs: number;
  };
  logging: {
    level: string;
  };
  minio: {
    endpoint: string;
    accessKey: string;
    secretKey: string;
    bucket: string;
  };
  /** Which store holds generated-app zip artifacts (upload + presigned download). */
  artifactBackend: 'supabase' | 'minio';
  supabase: {
    s3Endpoint: string;
    s3Region: string;
    s3AccessKeyId: string;
    s3SecretAccessKey: string;
    bucket: string;
    presignedUrlExpires: number;
  };
  docker: {
    socketPath: string;
    host: string;
    memoryLimit: number;
    cpuQuota: number;
    containerTtlMinutes: number;
    previewPortMin: number;
    previewPortMax: number;
    previewHost: string;
    previewBaseUrl: string;
    maxConcurrency: number;
    buildTimeoutSeconds: number;
    cleanupIntervalSeconds: number;
    previewTokenSecret: string;
    sandboxNetworkName: string;
    sandboxHostGatewayIp: string;  // empty = use Docker's `host-gateway` token
    egressProxy: string;
    egressProxyEnforced: boolean;
    gvisorRuntimeName: string;     // empty string = skip runtime flag (dev)
    seccompProfilePath: string;    // empty string = skip seccomp flag
    apparmorProfileName: string;   // empty string = skip apparmor flag
    /** Refuse to launch when a configured isolation layer is missing on the host (default: degrade loudly). */
    isolationStrict: boolean;
    /** Limits beyond memory/CPU — see services/sandbox/container-limits.ts. 0 = that limit off. */
    pidsLimit: number;
    fsizeLimitMb: number;
    nofileLimit: number;
    diskQuota: string;             // empty string = no writable-layer quota
    coreServicesUrl: string;
    backendPortMin: number;
    backendPortMax: number;
    warmPoolTargetSize: number;
    warmPoolRefillPolicy: string;
    maxConcurrentRefills: number;
    poolSafetyCheckIntervalS: number;
    coldStartFallback: boolean;
    coldStartMaxWaitMs: number;
    inactivityStopMinutes: number;
    /**
     * D6 — idle budget, in minutes, for a project whose partial generation produced
     * a LIVE companion backend. While that budget is unexpired the idle reaper skips
     * the container and the container-state cache is held for at least as long, so
     * the api-<projectId> lane keeps answering. Renewed by real api- traffic.
     */
    liveBackendTtlMinutes: number;
    /** Workspace base image the warm pool runs; built from `sandbox/base`. */
    warmPoolImage: string;
    /** Extra Linux caps on top of cap-drop=ALL (empty when using exec --user). */
    sandboxCapAdd: string[];
    /** Dev-only host path to bind Anton+Dax source over the baked-in code. */
    bindMountSource: string;
    /**
     * LOCAL DEV: publish engine service ports to 127.0.0.1 (no custom network)
     * and address engines over loopback. PROD=false → bridge network + bridge IP.
     */
    publishHostPorts: boolean;
  };
  /** Neon per-app Postgres provisioning (infra-side credentials). */
  neon: {
    apiKey: string;
    projectId: string;
    /** Org for the project-per-app model; when set, each app gets its own Neon project. */
    orgId: string;
  };
  billing: {
    // No `razorpay`, `dodo` or `healthCheckIntervalMs` — the gateway they
    // configured was removed in ADR-0008, and they had no other reader.
    pricing: {
      /** Margin on main-gen LLM cost, in basis points. 3000 = 30%. */
      marginBps: number;
      /**
       * Marked-up LLM cost that equals one credit, in cents. 4 = 4 cents of
       * cost per credit (≈3.08 cents of raw LLM spend before the 30%
       * margin). This is NOT the customer sale price (see
       * microdolphin-pricing.md, $0.158-$0.25/credit) — do not "fix" this to
       * a sale-price-like number, see cost-pricing.util.ts docstring.
       */
      costCentsPerCredit: number;
      /** Floor charge per generation. */
      minCredits: number;
      /** Cap per generation — protects against runaway prompts. */
      maxCredits: number;
      /** Fallback main-gen cost in cents when Anton omits cost data. */
      antonFallbackCostCents: number;
      /** off = action table only; shadow = compute+store but charge table; full = charge metered. */
      meteredMode: 'off' | 'shadow' | 'full';
    };
    /**
     * Does the MEASURED main-generation cost bill, or only get logged?
     *
     * True (the default since T110) routes the run's real measured cost into
     * the credit formula. False keeps every charge on the constant-fallback
     * path — byte-identical to the behaviour before the cost-buffer listener
     * was repaired, when `mainCents` was structurally 0. See
     * BILLING_PRICE_BASIS in config/env/billing.ts; the flag is a price basis,
     * never a metering on/off switch.
     */
    creditsMetered: boolean;
  };
  /**
   * App payments — our USERS' apps charging THEIR customers. Deliberately a
   * sibling of `billing`, not a member of it: different money, different
   * tenancy, different compliance posture.
   */
  github: {
    appId: string;
    clientId: string;
    clientSecret: string;
    privateKey: string;
    webhookSecret: string;
    appSlug: string;
    tokenEncryptionKey: string;
    /** Full backend callback URL sent to GitHub during OAuth, e.g. https://api.microdolphin.com/github/callback */
    callbackUrl: string;
    /** Frontend base URL for post-OAuth redirects, e.g. https://app.microdolphin.com */
    frontendUrl: string;
  };
  figma: {
    /** Figma OAuth app client ID. Empty = integration not configured (503 on /figma/connect). */
    clientId: string;
    /** Figma OAuth app client secret. Empty = integration not configured. */
    clientSecret: string;
    /** Full OAuth redirect URL sent to Figma, e.g. https://api.microdolphin.com/figma/callback */
    callbackUrl: string;
    /** AES-256-GCM key (base64). Falls back to the github token encryption key when unset. */
    tokenEncryptionKey: string;
    /** Figma REST API base, default https://api.figma.com */
    apiBase: string;
    /** When true, ANTON_FIGMA_VISION/DAX_FIGMA_VISION=true is injected for Figma generations. */
    visionEnabled: boolean;
    /** Frontend base URL for post-OAuth redirects (shared with github). */
    frontendUrl: string;
  };
  // `email`, `google` and `apple` were removed in T059 with the service that
  // read them. Transactional mail is apps/auth's (internal/mailer, the same
  // Resend account and the same subject lines), Google sign-in is
  // apps/auth/internal/oauth, and Apple sign-in was never implemented in
  // either — it was a 503 scaffold here and was not in the rewrite's scope.
  /**
   * Which gateway serves chat-completions traffic. `openrouter` unless
   * DEEPINFRA_ENABLED=true. Read by the boot log and the container launcher; the
   * mapping itself lives in services/controller/llm-routing.ts.
   */
  llmRoute: 'openrouter' | 'deepinfra';
  openrouter: {
    /**
     * The EFFECTIVE key for the live route — DEEPINFRA_API_KEY when DeepInfra is
     * enabled, OPENROUTER_API_KEY otherwise.
     *
     * Resolved here rather than at each call site on purpose: a dozen features
     * gate themselves on `if (!apiKey) return <disabled>` (image plan, media
     * plan, questions gate, classifier). Had this stayed the raw
     * OPENROUTER_API_KEY, flipping the route would have silently switched all of
     * them off instead of moving them to DeepInfra.
     */
    apiKey: string;
    model: string;
    /** Cheap fast model used by the pre-generation prompt classifier. */
    classifierModel: string;
    /** Multimodal model for the image-to-app vision pre-pass (image → UI spec). */
    visionModel: string;
    /** Cheap fast model used by the Astra clarifying-questions ambiguity gate. */
    questionsModel: string;
    /**
     * OpenAI-compatible gateway base URL for HOST-SIDE side calls, i.e. the one
     * `/chat/completions` is appended to. NOT the engine's base URL — see the
     * warning in llm-routing.ts about DeepInfra's two forms.
     */
    baseUrl: string;
    url: string;
    timeoutMs: number;
    /** Longer timeout for the vision pre-pass (base64 image upload + inference). */
    visionTimeoutMs: number;
    /** Hard ceiling for the ambiguity-gate call — CONTRACT.md: fail-open, <=10s. */
    questionsTimeoutMs: number;
  };
  /** Astra (opencode harness) — drives `opencode serve` in the warm container. */
  agent: {
    model: string;
    smallModel: string;
    plannerModel: string;
    opencodePort: number;
    maxSpendUsd: number;
    /**
     * Fraction of `maxSpendUsd` at which the spend watchdog should start
     * winding a run down gracefully rather than let it run flat-out into the
     * hard cap. Exposed here for the watchdog (src/services/controller/,
     * owned by a different agent) to read — this module does not implement
     * wind-down behaviour itself.
     */
    spendWinddownRatio: number;
    noProgressMs: number;
    maxWallclockMs: number;
    /**
     * Raised no-progress / wall-clock ceilings for motion (animated/3D) gens —
     * their heavy template build streams no events and takes longer overall.
     */
    motionNoProgressMs: number;
    motionMaxWallclockMs: number;
    /**
     * Ceiling on ONE opencode tool execution. An in-flight tool call suppresses
     * the no-progress arm (it is liveness, not a stall) and this bounds it
     * instead — orthogonal to the motion budgets, which size the stall window.
     */
    toolExecutionMs: number;
    /**
     * Ceiling on a BUILDING turn that writes no files. Measures product rather
     * than activity — the one thing that tells a repair loop apart from a
     * runaway reading loop. Applied to build/repair turns only; 0 disables.
     */
    noWriteProgressMs: number;
    /** Ceiling on a HEADLESS turn blocked on an unanswered permission ask. */
    permissionAskMs: number;
    /** The same ceiling when a PERSON is being asked. Far longer; see env.ts. */
    userPermissionAskMs: number;
    safetyClassifierModel: string;
    opencodeDb: string;
    /** Harness feature overrides (ASTRA_FEATURES in the container). Empty = the sealed config's defaults. */
    features: string;
    /**
     * Whether workspace containers call the model through this API's LLM gateway
     * (services/llm-gateway) with a per-container token, instead of holding the
     * provider key. `llmGatewayUrl` is this API's origin as a sandbox reaches it;
     * blank (the default) means the gateway is not used.
     */
    llmGatewayEnabled: boolean;
    llmGatewayUrl: string;
    /**
     * Enforce, host-side, that the generated app typechecks, builds and serves
     * before the preview is shown. False ⇒ verification is left to the model.
     */
    cleanBuildGate: boolean;
    /** Repair turns a failing clean-build gate may drive. 0 ⇒ report only. */
    cleanBuildMaxRepairs: number;
    /**
     * Exa web-search API key, forwarded to opencode so its `websearch` tool can
     * actually reach Exa. Empty = disabled (the tool stays registered but has
     * nothing to call with) — see EXA_API_KEY in env.ts for why web search is
     * dead in every generation without it.
     */
    exaApiKey: string;
    /**
     * Pre-build domain-research pass (questions/domain-research.ts). Default
     * OFF — see env.ts. `researchModel` is read even when disabled so a caller
     * that flips the flag on later doesn't also need to set a model.
     */
    researchEnabled: boolean;
    researchModel: string;
    /**
     * Run the read-only `plan` agent before the build turn, in the same session
     * (sandbox/plan-phase.ts). The plan agent's model is `plannerModel`.
     */
    planPhaseEnabled: boolean;
    /**
     * Headless-render verification (sandbox/visual-verify.ts + page-probe.mjs).
     * Default OFF: the probe is unproven against a real container.
     */
    visualVerifyEnabled: boolean;
    visualVerifyMaxRepairs: number;
  };
  /**
   * Real images (Unsplash, A5) — host-side pre-fetch that injects real photo
   * URLs into the build prompt. `enabled` is the effective switch: true only
   * when UNSPLASH_ENABLED is 'true' AND an access key is present, so callers can
   * gate on this single flag (an empty key means feature-off, never a boot fail).
   */
  unsplash: {
    accessKey: string;
    enabled: boolean;
    timeoutMs: number;
    maxImages: number;
  };
  /**
   * AI scroll-video hero (fal.ai + ffmpeg) — host-side production of a short
   * continuous clip, decoded into local WebP frames that are staged into the
   * generated site (the build sandbox has zero network egress). `enabled` is the
   * effective switch: true only when SCROLL_VIDEO_ENABLED and FAL_ENABLED are
   * both 'true' AND a fal key is present, so callers gate on this single flag
   * (an empty key means feature-off, never a boot fail).
   */
  media: {
    falApiKey: string;
    /** Image-to-video model slug; swappable without a code change. */
    falModel: string;
    /** Requested fal output resolution (e.g. `1080p`); empty ⇒ the model default. */
    resolution: string;
    enabled: boolean;
    /**
     * GENERATED HERO KEYFRAME (A1). Text-to-image model slug; swappable without
     * a code change, same posture as `falModel`.
     */
    imageModel: string;
    /**
     * Effective switch for generating the hero still instead of searching
     * Unsplash for it: FAL_IMAGE_ENABLED **and** a fal key **and** the media
     * feature itself. False ⇒ the pre-existing Unsplash + image-choice path,
     * byte-identically.
     */
    imageEnabled: boolean;
    /** Requested `image_size` (e.g. `landscape_16_9`); empty ⇒ the model default. */
    imageSize: string;
    /** Budget for one fal generate: submit + poll + fetch result. */
    timeoutMs: number;
    pollIntervalMs: number;
    /** Hard cap on clips per generation — video is the priciest asset. */
    maxPerGeneration: number;
    /**
     * Credits charged for ONE generated clip. Mirrors what
     * `credit-calculator.util.ts` charges for the `scroll_video_clip` action
     * (both read SCROLL_VIDEO_CREDIT_COST); see env.ts for the derivation from
     * the cost-pricing calibration basis.
     */
    creditCost: number;
    /**
     * What fal charges US per clip / per generated hero image, in USD. Used to
     * REPORT a generation's true total cost (LLM + media), never to bill — see
     * FAL_VIDEO_USD_PER_CLIP in env.ts.
     */
    videoUsdPerClip: number;
    imageUsdPerImage: number;
    durationSeconds: number;
    /** Target frames; the extractor reports the ACTUAL count it wrote. */
    frameCount: number;
    frameWidth: number;
    /**
     * Width of the phone-sized copy of the sequence (`m/` beside the full-size
     * frames). 0, or anything >= frameWidth, ships one sequence for every
     * device. See SCROLL_VIDEO_MOBILE_FRAME_WIDTH in env.ts.
     */
    mobileFrameWidth: number;
    /** Empty ⇒ fall back to the bundled ffmpeg-static binary. */
    ffmpegPath: string;
  };
  /**
   * Admin-page SCAFFOLD for the user's generated app. The kill switch for a
   * GENERATION-time feature: with it on, `admin_panel: true` on a generate
   * request selects the `web-db` starter template and provisions the app's
   * `md_admin` content schema, so the app the user receives has a working admin
   * page of its own.
   *
   * It does NOT mean this platform hosts anything. The hosted CMS -- its routes,
   * its runtime, its handoff tokens -- was removed in T015a; the six env keys
   * that described it went with it in T023. Only the scaffold survives, which is
   * why the flag is named for the scaffold now.
   */
  adminScaffold: {
    enabled: boolean;
  };
}

export const config = {
  server: {
    port: parseInt(env.PORT, 10),
    host: env.HOST,
    env: env.NODE_ENV,
    corsOrigins: env.CORS_ORIGINS,
    proxyHops: parseInt(env.TRUST_PROXY_HOPS, 10),
  },
  database: {
    url: env.DATABASE_URL,
  },
  redis: {
    url: env.REDIS_URL,
  },
  jwt: {
    // Convert escaped \n in env to actual newlines for PEM format. apps/auth
    // does the same un-escaping for the same reason: both read the one-line
    // values in infra/compose/env/api.env, because a compose env_file has no
    // multi-line value syntax.
    publicKey: env.JWT_PUBLIC_KEY.replace(/\\n/g, '\n'),
    accessExpiryMs: parseTimeToMs(env.JWT_ACCESS_EXPIRY),
    issuer: env.JWT_ISSUER,
  },
  internal: {
    sharedSecret: env.INTERNAL_SHARED_SECRET,
    mtlsEnabled: env.INTERNAL_MTLS_ENABLED === 'true',
    mtlsCaPath: env.INTERNAL_MTLS_CA_PATH,
    mtlsClientCertPath: env.INTERNAL_MTLS_CLIENT_CERT_PATH,
    mtlsClientKeyPath: env.INTERNAL_MTLS_CLIENT_KEY_PATH,
  },
  mobile: {
    expoTunnelEnabled: env.EXPO_TUNNEL_ENABLED === 'true',
    expoToken: env.EXPO_TOKEN,
    ngrokAuthtoken: env.NGROK_AUTHTOKEN,
  },
  preview: {
    proxyEnabled: env.PREVIEW_PROXY_ENABLED === 'true',
    proxyPort: parseInt(env.PREVIEW_PROXY_PORT, 10),
    hostSuffix: env.PREVIEW_HOST_SUFFIX,
    publicScheme: env.PREVIEW_PUBLIC_SCHEME,
    targetTtlS: parseInt(env.PREVIEW_TARGET_TTL_S, 10),
    // Non-empty internal secrets accepted on the preview-registration callback.
    internalAuthSecrets: [env.INTERNAL_SHARED_SECRET].filter((s) => s !== ''),
  },
  generation: {
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    openrouterApiKey: env.OPENROUTER_API_KEY,
    stallTimeoutMinutes: parseInt(env.GENERATION_STALL_TIMEOUT_MINUTES, 10),
  },
  rateLimit: {
    max: parseInt(env.RATE_LIMIT_MAX, 10),
    windowMs: parseInt(env.RATE_LIMIT_WINDOW, 10),
  },
  logging: {
    level: env.LOG_LEVEL,
  },
  minio: {
    endpoint: env.MINIO_ENDPOINT,
    accessKey: env.MINIO_ACCESS_KEY,
    secretKey: env.MINIO_SECRET_KEY,
    bucket: env.MINIO_BUCKET,
  },
  artifactBackend: env.ARTIFACT_BACKEND,
  supabase: {
    s3Endpoint: env.SUPABASE_S3_ENDPOINT,
    s3Region: env.SUPABASE_S3_REGION,
    s3AccessKeyId: env.SUPABASE_S3_ACCESS_KEY_ID,
    s3SecretAccessKey: env.SUPABASE_S3_SECRET_ACCESS_KEY,
    bucket: env.SUPABASE_BUCKET,
    presignedUrlExpires: parseInt(env.PRESIGNED_URL_EXPIRES, 10),
  },
  docker: {
    socketPath: env.DOCKER_SOCKET_PATH,
    host: env.DOCKER_HOST,
    memoryLimit: parseInt(env.CONTAINER_MEMORY_LIMIT_BYTES, 10),
    cpuQuota: parseInt(env.CONTAINER_CPU_QUOTA, 10),
    containerTtlMinutes: parseInt(env.CONTAINER_TTL_MINUTES, 10),
    previewPortMin: parseInt(env.PREVIEW_PORT_MIN, 10),
    previewPortMax: parseInt(env.PREVIEW_PORT_MAX, 10),
    previewHost: env.PREVIEW_HOST,
    previewBaseUrl: env.PREVIEW_BASE_URL,
    maxConcurrency: parseInt(env.SANDBOX_MAX_CONCURRENCY, 10),
    buildTimeoutSeconds: parseInt(env.SANDBOX_BUILD_TIMEOUT_SECONDS, 10),
    cleanupIntervalSeconds: parseInt(env.SANDBOX_CLEANUP_INTERVAL_SECONDS, 10),
    previewTokenSecret: env.PREVIEW_TOKEN_SECRET,
    sandboxNetworkName: env.SANDBOX_NETWORK_NAME,
    sandboxHostGatewayIp: env.SANDBOX_HOST_GATEWAY_IP,
    publishHostPorts: env.SANDBOX_PUBLISH_HOST_PORTS === 'true',
    egressProxy: env.EGRESS_PROXY,
    egressProxyEnforced: env.EGRESS_PROXY_ENFORCED === 'true',
    gvisorRuntimeName: env.GVISOR_RUNTIME_NAME,
    seccompProfilePath: env.SECCOMP_PROFILE_PATH,
    apparmorProfileName: env.APPARMOR_PROFILE_NAME,
    isolationStrict: env.SANDBOX_ISOLATION_STRICT === 'true',
    pidsLimit: parseInt(env.SANDBOX_PIDS_LIMIT, 10),
    fsizeLimitMb: parseInt(env.SANDBOX_FSIZE_LIMIT_MB, 10),
    nofileLimit: parseInt(env.SANDBOX_NOFILE_LIMIT, 10),
    diskQuota: env.SANDBOX_DISK_QUOTA,
    coreServicesUrl: env.CORE_SERVICES_URL,
    backendPortMin: parseInt(env.BACKEND_PORT_MIN, 10),
    backendPortMax: parseInt(env.BACKEND_PORT_MAX, 10),
    warmPoolTargetSize: parseInt(env.WARM_POOL_TARGET_SIZE, 10),
    warmPoolRefillPolicy: env.WARM_POOL_REFILL_POLICY,
    maxConcurrentRefills: parseInt(env.MAX_CONCURRENT_REFILLS, 10),
    poolSafetyCheckIntervalS: parseInt(env.POOL_SAFETY_CHECK_INTERVAL_S, 10),
    coldStartFallback: env.COLD_START_FALLBACK === 'true',
    coldStartMaxWaitMs: parseInt(env.COLD_START_MAX_WAIT_MS, 10),
    inactivityStopMinutes: parseInt(env.CONTAINER_INACTIVITY_STOP_MINUTES, 10),
    liveBackendTtlMinutes: parseInt(env.LIVE_BACKEND_TTL_MINUTES, 10),
    warmPoolImage: env.WARM_POOL_IMAGE,
    sandboxCapAdd: env.SANDBOX_CAP_ADD.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    bindMountSource: env.BIND_MOUNT_SOURCE,
  },
  neon: {
    apiKey: env.NEON_API_KEY,
    projectId: env.NEON_PROJECT_ID,
    orgId: env.NEON_ORG_ID,
  },
  billing: {
    pricing: {
      marginBps: parseInt(env.BILLING_MARGIN_BPS, 10),
      // Read the same way loadPricingConfigFromEnv() does (cost-pricing.util.ts):
      // raw process.env, not the TypeBox-defaulted `env` object, so the
      // deprecated-alias fallback is honored (a schema default would otherwise
      // mask a legacy BILLING_CREDIT_PRICE_CENTS-only setup with '4').
      costCentsPerCredit: parseInt(
        process.env.BILLING_COST_CENTS_PER_CREDIT ?? process.env.BILLING_CREDIT_PRICE_CENTS ?? '4',
        10,
      ),
      minCredits: parseInt(env.BILLING_MIN_CREDITS_PER_GENERATION, 10),
      maxCredits: parseInt(env.BILLING_MAX_CREDITS_PER_GENERATION, 10),
      antonFallbackCostCents: parseInt(env.BILLING_ANTON_FALLBACK_COST_CENTS, 10),
      meteredMode: env.BILLING_METERED_MODE as 'off' | 'shadow' | 'full',
    },
    // MEASURED by default since T110 — see BILLING_PRICE_BASIS in
    // config/env/billing.ts, which is the explicit name for this choice and
    // wins whenever it is set. The field keeps the name `creditsMetered`
    // because five call sites and their tests spell it that way; what changed
    // is which way it points and how it is decided.
    creditsMetered:
      resolvePriceBasis(env.BILLING_PRICE_BASIS, env.CREDITS_METERED) === 'measured',
  },
  github: {
    appId: env.GITHUB_APP_ID,
    clientId: env.GITHUB_CLIENT_ID,
    clientSecret: env.GITHUB_CLIENT_SECRET,
    // env.GITHUB_PRIVATE_KEY is a string per the TypeBox schema (default '');
    // dropping the `|| ''` fallback so the type assertion is the single source
    // of truth (AUDIT-065). Production validity is enforced separately in
    // `validateProductionSecrets()` — both that the var is non-empty AND that
    // the decoded value contains a recognizable PEM header.
    privateKey: Buffer.from(env.GITHUB_PRIVATE_KEY, 'base64').toString('utf-8'),
    webhookSecret: env.GITHUB_WEBHOOK_SECRET,
    appSlug: env.GITHUB_APP_SLUG,
    tokenEncryptionKey: env.GITHUB_TOKEN_ENCRYPTION_KEY,
    callbackUrl: `${env.GITHUB_BACKEND_URL}/github/callback`,
    frontendUrl: env.APP_FRONTEND_URL,
  },
  figma: {
    clientId: env.FIGMA_CLIENT_ID,
    clientSecret: env.FIGMA_CLIENT_SECRET,
    // Derived like the github callback when FIGMA_OAUTH_REDIRECT is unset.
    callbackUrl: env.FIGMA_OAUTH_REDIRECT || `${env.GITHUB_BACKEND_URL}/figma/callback`,
    // Fall back to the github key so a single AES-256-GCM key covers both.
    tokenEncryptionKey: env.FIGMA_TOKEN_ENCRYPTION_KEY || env.GITHUB_TOKEN_ENCRYPTION_KEY,
    apiBase: env.FIGMA_API_BASE,
    visionEnabled: env.FIGMA_VISION_ENABLED === 'true',
    // Where to send the browser after a successful connect. Figma-specific
    // override so local testing can return to the local frontend without
    // repointing APP_FRONTEND_URL (which github/vercel also use).
    frontendUrl: env.FIGMA_FRONTEND_URL || env.APP_FRONTEND_URL,
  },
  llmRoute: LLM_ROUTE,
  openrouter: {
    // Effective key + base URL for the live route — see the interface docs.
    apiKey: LLM_ROUTE === 'deepinfra' ? env.DEEPINFRA_API_KEY : env.OPENROUTER_API_KEY,
    model: env.OPENROUTER_MODEL,
    classifierModel: env.OPENROUTER_CLASSIFIER_MODEL,
    visionModel: env.OPENROUTER_VISION_MODEL,
    questionsModel: env.OPENROUTER_QUESTIONS_MODEL,
    baseUrl: LLM_SIDE_CALL_BASE_URL,
    url: `${LLM_SIDE_CALL_BASE_URL.replace(/\/$/, '')}/chat/completions`,
    timeoutMs: 20_000,
    visionTimeoutMs: 45_000,
    questionsTimeoutMs: 10_000,
  },
  agent: {
    model: env.VESSEL_AGENT_MODEL,
    smallModel: env.VESSEL_AGENT_SMALL_MODEL,
    plannerModel: env.VESSEL_AGENT_PLANNER_MODEL,
    opencodePort: Number(env.VESSEL_AGENT_OPENCODE_PORT) || 8000,
    maxSpendUsd: Number(env.VESSEL_AGENT_MAX_SPEND_USD) || 2.5,
    spendWinddownRatio: ratioFraction(env.VESSEL_AGENT_SPEND_WINDDOWN_RATIO, 0.8),
    noProgressMs: Number(env.VESSEL_AGENT_NO_PROGRESS_TIMEOUT_MS) || 180_000,
    maxWallclockMs: Number(env.VESSEL_AGENT_MAX_WALLCLOCK_MS) || 1_800_000,
    motionNoProgressMs: Number(env.VESSEL_AGENT_MOTION_NO_PROGRESS_TIMEOUT_MS) || 420_000,
    motionMaxWallclockMs: Number(env.VESSEL_AGENT_MOTION_MAX_WALLCLOCK_MS) || 2_700_000,
    toolExecutionMs: Number(env.VESSEL_AGENT_TOOL_EXECUTION_TIMEOUT_MS) || 900_000,
    // Not the usual `Number(x) || default`: an explicit 0 means "disable this
    // arm", and `0 || 600_000` would silently turn it back on. Only a value
    // that is not a number at all falls back.
    noWriteProgressMs: Number.isFinite(Number(env.VESSEL_AGENT_NO_WRITE_PROGRESS_TIMEOUT_MS))
      ? Math.max(0, Number(env.VESSEL_AGENT_NO_WRITE_PROGRESS_TIMEOUT_MS))
      : 600_000,
    permissionAskMs: Number(env.VESSEL_AGENT_PERMISSION_ASK_TIMEOUT_MS) || 60_000,
    userPermissionAskMs: Number(env.VESSEL_AGENT_USER_PERMISSION_ASK_TIMEOUT_MS) || 600_000,
    safetyClassifierModel: env.VESSEL_AGENT_SAFETY_CLASSIFIER_MODEL,
    opencodeDb: env.VESSEL_AGENT_OPENCODE_DB,
    features: env.VESSEL_AGENT_FEATURES,
    // Anything but an explicit 'false' is on: a typo must not put the key back.
    llmGatewayEnabled: env.VESSEL_AGENT_LLM_GATEWAY_ENABLED.trim().toLowerCase() !== 'false',
    llmGatewayUrl: env.VESSEL_AGENT_LLM_GATEWAY_URL,
    // Default-ON: shipping a preview we never checked is the behaviour this
    // replaces, so the opt-out has to be explicit.
    cleanBuildGate: env.VESSEL_AGENT_CLEAN_BUILD_GATE !== 'false',
    cleanBuildMaxRepairs: Math.max(0, Number(env.VESSEL_AGENT_CLEAN_BUILD_MAX_REPAIRS) || 0),
    exaApiKey: env.EXA_API_KEY,
    researchEnabled: env.VESSEL_AGENT_RESEARCH_ENABLED === 'true',
    researchModel: env.VESSEL_AGENT_RESEARCH_MODEL,
    planPhaseEnabled: env.VESSEL_AGENT_PLAN_PHASE_ENABLED === 'true',
    visualVerifyEnabled: env.VESSEL_AGENT_VISUAL_VERIFY_ENABLED === 'true',
    visualVerifyMaxRepairs: Math.max(0, Math.min(4, Number(env.VESSEL_AGENT_VISUAL_VERIFY_MAX_REPAIRS) || 2)),
  },
  unsplash: {
    accessKey: env.UNSPLASH_ACCESS_KEY,
    // Feature-on requires the flag AND a key — empty key ⇒ disabled, never a
    // boot failure (mirrors the other optional integrations).
    enabled: env.UNSPLASH_ENABLED === 'true' && env.UNSPLASH_ACCESS_KEY !== '',
    timeoutMs: parseInt(env.UNSPLASH_TIMEOUT_MS, 10),
    maxImages: parseInt(env.UNSPLASH_MAX_IMAGES, 10),
  },
  media: {
    falApiKey: env.FAL_API_KEY,
    falModel: env.FAL_VIDEO_MODEL,
    // Feature-on requires BOTH flags AND a key — empty key ⇒ disabled, never a
    // boot failure (mirrors unsplash above).
    enabled:
      env.SCROLL_VIDEO_ENABLED === 'true' &&
      env.FAL_ENABLED === 'true' &&
      env.FAL_API_KEY !== '',
    imageModel: env.FAL_IMAGE_MODEL,
    imageSize: env.FAL_IMAGE_SIZE,
    // Generated keyframe is a SUB-feature of the film: it needs its own flag,
    // the fal credentials, AND the media feature to be on. Gating it on the
    // same three conditions as `enabled` (plus its own flag) means it can never
    // be the only thing that runs — there is no build where we pay for a hero
    // image and then have no clip to animate it into.
    imageEnabled:
      env.SCROLL_VIDEO_ENABLED === 'true' &&
      env.FAL_ENABLED === 'true' &&
      env.FAL_IMAGE_ENABLED === 'true' &&
      env.FAL_API_KEY !== '' &&
      env.FAL_IMAGE_MODEL !== '',
    // Every numeric goes through positiveInt: a present-but-empty env var passes
    // the string schema and would otherwise land here as NaN. Fallbacks mirror
    // the documented defaults in env.ts exactly — change them together.
    timeoutMs: positiveInt(env.FAL_TIMEOUT_MS, 240_000),
    pollIntervalMs: positiveInt(env.FAL_POLL_INTERVAL_MS, 5_000),
    resolution: env.FAL_VIDEO_RESOLUTION,
    maxPerGeneration: positiveInt(env.SCROLL_VIDEO_MAX_PER_GENERATION, 1),
    // Same default as credit-calculator.util.ts's SCROLL_VIDEO_CLIP_CREDITS_DEFAULT
    // (both read SCROLL_VIDEO_CREDIT_COST) — change them together.
    creditCost: positiveInt(env.SCROLL_VIDEO_CREDIT_COST, 23),
    // positiveFloat, not positiveInt: these are sub-dollar prices and parseInt
    // would truncate 0.25 to 0, reporting a paid clip as free.
    videoUsdPerClip: positiveFloat(env.FAL_VIDEO_USD_PER_CLIP, 0.7),
    imageUsdPerImage: positiveFloat(env.FAL_IMAGE_USD_PER_IMAGE, 0.06),
    durationSeconds: positiveInt(env.SCROLL_VIDEO_DURATION_SECONDS, 10),
    frameCount: positiveInt(env.SCROLL_VIDEO_FRAME_COUNT, 240),
    // 1920, NOT 1280: env.ts's documented default was raised to the full-HD
    // ceiling and this mirror was left behind, so a PRESENT-BUT-EMPTY
    // `SCROLL_VIDEO_FRAME_WIDTH=` silently shipped 1280px frames — exactly the
    // "feature quietly degraded rather than a boot error" failure this whole
    // positiveInt layer exists to prevent. Keep the two in lockstep.
    frameWidth: positiveInt(env.SCROLL_VIDEO_FRAME_WIDTH, 1920),
    // NOT positiveInt: 0 is the documented "one sequence for every device"
    // setting, and positiveInt would read it as garbage and restore the
    // default — i.e. the kill switch would not switch anything off.
    mobileFrameWidth: nonNegativeInt(env.SCROLL_VIDEO_MOBILE_FRAME_WIDTH, 960),
    ffmpegPath: env.FFMPEG_PATH,
  },
  adminScaffold: {
    // Default OFF. Turning it on is a deliberate, per-environment decision.
    enabled: env.ADMIN_SCAFFOLD_ENABLED === 'true',
  },
} satisfies AppConfig;
