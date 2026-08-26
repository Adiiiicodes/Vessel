// Application config — loaded and validated at startup
// Uses satisfies for type-safe config objects (practice #20)

import { loadEnvFiles } from './load-env.js';
import { parseEnv } from './env.js';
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

const env = parseEnv();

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
 * ASTRA_SPEND_WINDDOWN_RATIO is a fraction of the spend cap, and a value at or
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
  jwt: {
    privateKey: string;
    publicKey: string;
    accessExpiryMs: number;
    refreshExpiryMs: number;
    issuer: string;
  };
  anton: {
    url: string;
    internalSecret: string;
  };
  ic: {
    /**
     * Central/standalone IC base URL. DEV/FALLBACK ONLY — UNUSED on the warm
     * hot path. With the warm-container model IC runs INSIDE each claimed
     * container and classification is done against `http://<bridgeIp>:8080`
     * (see generation.routes.ts `classify` hook). Kept for the non-warm /
     * standalone classifier client and tests.
     */
    url: string;
    internalAuthSecret: string;
    /**
     * Shared IC audit Postgres DSN injected as POSTGRES_DSN into each warm
     * container so the baked IC service reaches the ONE shared IC DB. Loopback
     * hosts are rewritten to host.docker.internal at injection time.
     */
    postgresDsn: string;
  };
  dax: {
    url: string;
    internalSecret: string;
    expoTunnelEnabled: boolean;
    expoToken: string;
    ngrokAuthtoken: string;
  };
  /** DAX Expo preview reverse-proxy (Lane A web iframe + Lane B Expo Go). */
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
     * Acceptable shared secrets for the internal `/internal/dax/preview` callback.
     * DAX sends `x-internal-auth`; we accept any configured internal secret so a
     * single value (IC / DAX / Anton) works without env drift. Empty = endpoint
     * refuses every request (loud-fail safer than silent allow).
     */
    internalAuthSecrets: string[];
  };
  /** LLM credentials forwarded into the generation container (IC-routing path). */
  generation: {
    anthropicApiKey: string;
    openrouterApiKey: string;
    /**
     * STREAM-4: legacy Anton-proxy semantic stall watchdog — minutes of no
     * non-heartbeat SSE activity before streamWithSummary aborts the upstream
     * fetch and classifies the run `timed_out`. Anton's 15s heartbeat keeps
     * the transport alive even when the pipeline itself makes no progress.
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
    coreServicesUrl: string;
    hostAntonPath: string;
    hostDaxPath: string;
    internalSharedSecret: string;
    // mTLS for internal calls (B9). When enabled, the Anton client uses the
    // cert/key pair to authenticate to Anton and the callback preHandler
    // validates the peer cert (via Envoy's X-Forwarded-Client-Cert in front
    // of CoreService). V1 default is false — shared-secret fallback.
    internalMtlsEnabled: boolean;
    internalMtlsCaPath: string;
    internalMtlsClientCertPath: string;
    internalMtlsClientKeyPath: string;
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
    /** Unified sandbox-base image (Anton + Dax + IC baked in) the warm pool runs. */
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
    healthCheckIntervalMs: number;
    razorpay: {
      webhookSecret: string;
      /** 'test_mode' selects the RAZORPAY_*_TEST credential set; anything else is live. */
      environment: string;
    };
    /** Dodo Payments — Merchant-of-Record gateway replacing Stripe. */
    dodo: {
      apiKey: string;
      webhookKey: string;
      environment: string;
      brandId: string;
    };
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
     * False (the default) keeps every charge on the existing constant-fallback
     * path — byte-identical to the behaviour before the cost-buffer listener was
     * repaired, when `mainCents` was structurally 0. True routes the real
     * measured cost into the credit formula, which changes what users pay. See
     * CREDITS_METERED in env.ts.
     */
    creditsMetered: boolean;
  };
  /**
   * App payments — our USERS' apps charging THEIR customers. Deliberately a
   * sibling of `billing`, not a member of it: different money, different
   * tenancy, different compliance posture.
   */
  payments: {
    /** Master switch. False registers no routes at all. */
    enabled: boolean;
    stripe: {
      platformSecretKey: string;
      platformSecretKeyTest: string;
      connectClientId: string;
      webhookSecret: string;
    };
    razorpay: {
      partnerKeyId: string;
      partnerKeySecret: string;
      partnerKeyIdTest: string;
      partnerKeySecretTest: string;
      /** OAuth app used to obtain the per-merchant token transactional calls need. */
      oauthClientId: string;
      oauthClientSecret: string;
      webhookSecret: string;
    };
    /** Base64 32-byte key-encryption key for stored merchant credentials. */
    kek: string;
    /** Pepper for project-token hashing. */
    brokerTokenPepper: string;
    defaultApplicationFeeBps: number;
    maxOrderMinor: number;
    relay: {
      maxAttempts: number;
      baseDelayMs: number;
    };
  };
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
  vercel: {
    clientId: string;
    clientSecret: string;
    tokenEncryptionKey: string;
    backendUrl: string;
    callbackUrl: string;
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
  email: {
    /** Resend API key. Empty string = log-only fallback (dev/test). */
    resendApiKey: string;
    /** Verified sender address shown to recipients. */
    fromEmail: string;
  };
  google: {
    clientId: string;
  };
  /** Sign in with Apple (BE-5). Empty clientId = integration not configured (503). */
  apple: {
    /** Apple Service ID — the OAuth client_id and the id_token audience. */
    clientId: string;
    teamId: string;
    keyId: string;
    /** Decoded .p8 private key (PEM). Empty = code-exchange path disabled. */
    privateKey: string;
  };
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
  astra: {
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
    safetyClassifierModel: string;
    opencodeDb: string;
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
   * Hosted admin panel for the user's generated app (P5 slice 1). ONE flag, two
   * effects, both server-side: with it off the `/projects/:id/admin/*` routes are
   * not registered at all (so they 404) and generation provisions no `md_admin`
   * content schema — a flag-off deployment behaves exactly as it did before the
   * feature existed. Tier entitlement (`has_admin_panel`) is enforced separately
   * and independently; this flag is the kill switch, not the authorization.
   */
  adminPanel: {
    enabled: boolean;
    /**
     * Optional shared secret the hosted runtime sends as `x-admin-runtime-key`.
     * Empty = not required (the scoped admin token is the actual authentication).
     */
    runtimeKey: string;
    /** Base URL of the hosted runtime, used to build the handoff link. */
    runtimeUrl: string;
    /** Lifetime of the single-use handoff token the dashboard mints, in seconds. */
    handoffTtlS: number;
    /** Lifetime of the scoped admin session token the runtime holds, in seconds. */
    sessionTtlS: number;
    /**
     * Loopback port the admin runtime listens on. The preview proxy's
     * `admin-<projectId>` lane forwards there, giving each project a stable,
     * bookmarkable panel host on the existing preview wildcard.
     */
    runtimePort: number;
    /**
     * Dashboard base URL the admin lane bounces an unauthenticated visitor to,
     * so a bookmark that arrives with no session can be re-granted a handoff.
     * Mirrors APP_FRONTEND_URL — the panel has no login of its own by design.
     */
    frontendUrl: string;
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
    // Convert escaped \n in env to actual newlines for PEM format
    privateKey: env.JWT_PRIVATE_KEY.replace(/\\n/g, '\n'),
    publicKey: env.JWT_PUBLIC_KEY.replace(/\\n/g, '\n'),
    accessExpiryMs: parseTimeToMs(env.JWT_ACCESS_EXPIRY),
    refreshExpiryMs: parseTimeToMs(env.JWT_REFRESH_EXPIRY),
    issuer: env.JWT_ISSUER,
  },
  anton: {
    url: env.ANTON_URL,
    internalSecret: env.ANTON_INTERNAL_SECRET,
  },
  ic: {
    url: env.IC_URL,
    internalAuthSecret: env.IC_INTERNAL_AUTH_SECRET,
    postgresDsn: env.IC_POSTGRES_DSN,
  },
  dax: {
    url: env.DAX_URL,
    internalSecret: env.DAX_INTERNAL_SECRET,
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
    // De-duped, non-empty internal secrets accepted on the DAX callback.
    internalAuthSecrets: [
      env.IC_INTERNAL_AUTH_SECRET,
      env.DAX_INTERNAL_SECRET,
      env.INTERNAL_SHARED_SECRET,
    ].filter((s, i, arr) => s !== '' && arr.indexOf(s) === i),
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
    coreServicesUrl: env.CORE_SERVICES_URL,
    hostAntonPath: env.HOST_ANTON_PATH,
    hostDaxPath: env.HOST_DAX_PATH,
    internalSharedSecret: env.INTERNAL_SHARED_SECRET,
    internalMtlsEnabled: env.INTERNAL_MTLS_ENABLED === 'true',
    internalMtlsCaPath: env.INTERNAL_MTLS_CA_PATH,
    internalMtlsClientCertPath: env.INTERNAL_MTLS_CLIENT_CERT_PATH,
    internalMtlsClientKeyPath: env.INTERNAL_MTLS_CLIENT_KEY_PATH,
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
    healthCheckIntervalMs: parseInt(env.BILLING_HEALTH_CHECK_INTERVAL_MS, 10),
    razorpay: {
      // Follows RAZORPAY_ENVIRONMENT alongside the API keys. Verifying a
      // test-mode webhook against the live signing secret rejects every
      // callback — the subscription then never leaves `pending` and the
      // customer is wedged, with nothing in the logs but a signature warning.
      webhookSecret:
        env.RAZORPAY_ENVIRONMENT === 'test_mode'
          ? env.RAZORPAY_WEBHOOK_SECRET_TEST
          : env.RAZORPAY_WEBHOOK_SECRET,
      environment: env.RAZORPAY_ENVIRONMENT,
    },
    dodo: {
      apiKey: env.DODO_PAYMENTS_API_KEY,
      webhookKey: env.DODO_PAYMENTS_WEBHOOK_KEY,
      environment: env.DODO_ENVIRONMENT,
      brandId: env.DODO_BRAND_ID,
    },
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
    // Off by default — see CREDITS_METERED in env.ts. The measured cost is
    // captured and logged either way; this decides whether it CHARGES.
    creditsMetered: env.CREDITS_METERED === 'true',
  },
  payments: {
    enabled: env.PAYMENTS_ENABLED === 'true',
    stripe: {
      platformSecretKey: env.PAYMENTS_STRIPE_PLATFORM_SECRET_KEY,
      platformSecretKeyTest: env.PAYMENTS_STRIPE_PLATFORM_SECRET_KEY_TEST,
      connectClientId: env.PAYMENTS_STRIPE_CONNECT_CLIENT_ID,
      webhookSecret: env.PAYMENTS_STRIPE_WEBHOOK_SECRET,
    },
    razorpay: {
      partnerKeyId: env.PAYMENTS_RAZORPAY_PARTNER_KEY_ID,
      partnerKeySecret: env.PAYMENTS_RAZORPAY_PARTNER_KEY_SECRET,
      partnerKeyIdTest: env.PAYMENTS_RAZORPAY_PARTNER_KEY_ID_TEST,
      partnerKeySecretTest: env.PAYMENTS_RAZORPAY_PARTNER_KEY_SECRET_TEST,
      oauthClientId: env.PAYMENTS_RAZORPAY_OAUTH_CLIENT_ID,
      oauthClientSecret: env.PAYMENTS_RAZORPAY_OAUTH_CLIENT_SECRET,
      webhookSecret: env.PAYMENTS_RAZORPAY_WEBHOOK_SECRET,
    },
    kek: env.PAYMENTS_KEK,
    brokerTokenPepper: env.PAYMENTS_BROKER_TOKEN_PEPPER,
    defaultApplicationFeeBps: parseInt(env.PAYMENTS_APPLICATION_FEE_BPS, 10),
    maxOrderMinor: parseInt(env.PAYMENTS_MAX_ORDER_MINOR, 10),
    relay: {
      maxAttempts: parseInt(env.PAYMENTS_RELAY_MAX_ATTEMPTS, 10),
      baseDelayMs: parseInt(env.PAYMENTS_RELAY_BASE_DELAY_MS, 10),
    },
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
  vercel: {
    clientId: env.VERCEL_CLIENT_ID,
    clientSecret: env.VERCEL_CLIENT_SECRET,
    tokenEncryptionKey: env.VERCEL_TOKEN_ENCRYPTION_KEY,
    backendUrl: env.VERCEL_BACKEND_URL,
    callbackUrl: `${env.VERCEL_BACKEND_URL}/vercel/callback`,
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
  email: {
    resendApiKey: env.RESEND_API_KEY,
    fromEmail: env.RESEND_FROM_EMAIL,
  },
  google: {
    clientId: env.GOOGLE_CLIENT_ID,
  },
  apple: {
    clientId: env.APPLE_CLIENT_ID,
    teamId: env.APPLE_TEAM_ID,
    keyId: env.APPLE_KEY_ID,
    // .p8 is base64-encoded in env (same convention as GITHUB_PRIVATE_KEY).
    privateKey: env.APPLE_PRIVATE_KEY
      ? Buffer.from(env.APPLE_PRIVATE_KEY, 'base64').toString('utf-8')
      : '',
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
  astra: {
    model: env.ASTRA_MODEL,
    smallModel: env.ASTRA_SMALL_MODEL,
    plannerModel: env.ASTRA_PLANNER_MODEL,
    opencodePort: Number(env.ASTRA_OPENCODE_PORT) || 8000,
    maxSpendUsd: Number(env.ASTRA_MAX_SPEND_USD) || 2.5,
    spendWinddownRatio: ratioFraction(env.ASTRA_SPEND_WINDDOWN_RATIO, 0.8),
    noProgressMs: Number(env.ASTRA_NO_PROGRESS_TIMEOUT_MS) || 180_000,
    maxWallclockMs: Number(env.ASTRA_MAX_WALLCLOCK_MS) || 1_800_000,
    motionNoProgressMs: Number(env.ASTRA_MOTION_NO_PROGRESS_TIMEOUT_MS) || 420_000,
    motionMaxWallclockMs: Number(env.ASTRA_MOTION_MAX_WALLCLOCK_MS) || 2_700_000,
    toolExecutionMs: Number(env.ASTRA_TOOL_EXECUTION_TIMEOUT_MS) || 900_000,
    // Not the usual `Number(x) || default`: an explicit 0 means "disable this
    // arm", and `0 || 600_000` would silently turn it back on. Only a value
    // that is not a number at all falls back.
    noWriteProgressMs: Number.isFinite(Number(env.ASTRA_NO_WRITE_PROGRESS_TIMEOUT_MS))
      ? Math.max(0, Number(env.ASTRA_NO_WRITE_PROGRESS_TIMEOUT_MS))
      : 600_000,
    safetyClassifierModel: env.ASTRA_SAFETY_CLASSIFIER_MODEL,
    opencodeDb: env.ASTRA_OPENCODE_DB,
    // Default-ON: shipping a preview we never checked is the behaviour this
    // replaces, so the opt-out has to be explicit.
    cleanBuildGate: env.ASTRA_CLEAN_BUILD_GATE !== 'false',
    cleanBuildMaxRepairs: Math.max(0, Number(env.ASTRA_CLEAN_BUILD_MAX_REPAIRS) || 0),
    exaApiKey: env.EXA_API_KEY,
    researchEnabled: env.ASTRA_RESEARCH_ENABLED === 'true',
    researchModel: env.ASTRA_RESEARCH_MODEL,
    planPhaseEnabled: env.ASTRA_PLAN_PHASE_ENABLED === 'true',
    visualVerifyEnabled: env.ASTRA_VISUAL_VERIFY_ENABLED === 'true',
    visualVerifyMaxRepairs: Math.max(0, Math.min(4, Number(env.ASTRA_VISUAL_VERIFY_MAX_REPAIRS) || 2)),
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
  adminPanel: {
    // Default OFF. Turning it on is a deliberate, per-environment decision.
    enabled: env.ADMIN_PANEL_ENABLED === 'true',
    runtimeKey: env.ADMIN_RUNTIME_KEY,
    runtimeUrl: env.ADMIN_RUNTIME_URL,
    handoffTtlS: parseInt(env.ADMIN_HANDOFF_TTL_S, 10),
    sessionTtlS: parseInt(env.ADMIN_SESSION_TTL_S, 10),
    runtimePort: positiveInt(env.ADMIN_RUNTIME_PORT, 3200),
    frontendUrl: env.APP_FRONTEND_URL,
  },
} satisfies AppConfig;
