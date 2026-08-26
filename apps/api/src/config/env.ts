// Environment variable validation schema using TypeBox (practice #15)
// Validates all required env vars at startup — fail fast on misconfiguration

import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { TypeCompiler } from '@sinclair/typebox/compiler';

const EnvSchema = Type.Object({
  // Server
  NODE_ENV: Type.Union([
    Type.Literal('development'),
    Type.Literal('production'),
    Type.Literal('test'),
  ]),
  PORT: Type.String({ default: '3000' }),
  HOST: Type.String({ default: '0.0.0.0' }),

  // Database
  DATABASE_URL: Type.String(),

  // Redis
  REDIS_URL: Type.String(),

  // JWT
  JWT_PRIVATE_KEY: Type.String({ description: 'RS256 private key (PEM)' }),
  JWT_PUBLIC_KEY: Type.String({ description: 'RS256 public key (PEM)' }),
  JWT_ACCESS_EXPIRY: Type.String({ default: '7d' }),
  JWT_REFRESH_EXPIRY: Type.String({ default: '180d' }),
  JWT_ISSUER: Type.String({ default: 'microdolphin' }),

  // Google OAuth
  GOOGLE_CLIENT_ID: Type.String({ default: '' }),

  // Sign in with Apple (BE-5) — ALL optional so the server boots without them.
  // When APPLE_CLIENT_ID is unset, POST /auth/apple returns 503 (not configured).
  // Verifying an Apple id_token only needs the audience (Service ID); the
  // Team ID / Key ID / private key are needed for the authorization-code
  // exchange variant, scaffolded for future use.
  APPLE_CLIENT_ID: Type.String({ default: '', description: 'Apple Service ID (OAuth client_id / id_token audience)' }),
  APPLE_TEAM_ID: Type.String({ default: '' }),
  APPLE_KEY_ID: Type.String({ default: '' }),
  // Base64-encoded contents of the .p8 private key. Empty = code-exchange disabled.
  APPLE_PRIVATE_KEY: Type.String({ default: '' }),

  // Anton (internal service)
  ANTON_URL: Type.String({ default: 'http://localhost:5001' }),
  ANTON_INTERNAL_SECRET: Type.String({ description: 'Shared secret for Core Services → Anton auth' }),

  // IC (Intent Classifier — L1 routing) + DAX (mobile engine)
  // core-services calls IC to decide web vs mobile, then dispatches.
  IC_URL: Type.String({ default: 'http://localhost:8080' }),
  IC_INTERNAL_AUTH_SECRET: Type.String({ default: '' }),
  // Shared IC audit Postgres DSN injected INTO each warm container so the
  // baked IC service (POSTGRES_DSN) reaches the ONE shared IC DB over the
  // sandbox network. A loopback host is rewritten to host.docker.internal at
  // injection time (see container-launcher.buildEnvVars). Local default points
  // at the ic-postgres compose service published on host port 5434.
  IC_POSTGRES_DSN: Type.String({ default: 'postgresql://ic:ic@localhost:5434/ic' }),
  DAX_URL: Type.String({ default: 'http://localhost:8000' }),
  DAX_INTERNAL_SECRET: Type.String({ default: '' }),
  // Mobile preview transport. When 'true', core-services injects EXPO_TUNNEL=1
  // into the sandbox container so DAX runs `expo start --tunnel` and publishes a
  // PUBLIC exp://…exp.direct URL a phone can scan off-WiFi (the LAN bridge IP a
  // co-located container advertises is unreachable from a real device). Injected
  // as process env so it overrides the engine's baked .env. Needs the ngrok/
  // exp.direct egress allowed in Squid (infra/squid/squid.conf). EXPO_TOKEN is
  // the Expo/ngrok auth token forwarded so the tunnel authenticates instead of
  // timing out; only injected when set.
  EXPO_TUNNEL_ENABLED: Type.String({ default: 'false' }),
  EXPO_TOKEN: Type.String({ default: '' }),
  // ngrok authtoken for `expo start --tunnel`. DIFFERENT from EXPO_TOKEN:
  // EXPO_TOKEN authenticates EAS (.apk) builds; NGROK_AUTHTOKEN authenticates the
  // tunnel itself (DAX reads it as settings.ngrok_authtoken → NGROK_AUTHTOKEN in
  // the expo subprocess). Without it the tunnel runs unauthenticated and fails
  // "took too long to connect". Get a free token at https://dashboard.ngrok.com
  // → Your Authtoken. Injected into the sandbox container only when set.
  NGROK_AUTHTOKEN: Type.String({ default: '' }),
  // LLM credentials forwarded INTO the generation container (IC-routing path).
  // The container's Anton/DAX runners read these; OPENROUTER_API_KEY is reused
  // from the existing summary/classifier config below.
  ANTHROPIC_API_KEY: Type.String({ default: '' }),
  // STREAM-4: legacy Anton-proxy semantic stall watchdog. Anton's 15s SSE
  // heartbeat (`: keepalive`) keeps nginx/undici's idle timer from ever
  // firing on a stuck-but-noisy run, so nothing else bounds "no meaningful
  // progress". streamWithSummary resets this timer on every upstream SSE
  // frame EXCEPT the heartbeat comment; expiry aborts the upstream fetch and
  // the run is classified `timed_out` (not billed, status 'failed').
  GENERATION_STALL_TIMEOUT_MINUTES: Type.String({ default: '12' }),

  // CORS — comma-separated list of allowed origins
  CORS_ORIGINS: Type.String({ default: 'http://localhost:5173,http://localhost:3001,http://localhost:3000,https://app.microdolphin.com' }),

  // Rate limiting
  RATE_LIMIT_MAX: Type.String({ default: '100' }),
  RATE_LIMIT_WINDOW: Type.String({ default: '60000' }),
  // Number of trusted reverse-proxy hops in front of this service.
  // Set to the exact number of load-balancer / ingress hops so Fastify can
  // correctly resolve request.ip without being spoofable via X-Forwarded-For.
  TRUST_PROXY_HOPS: Type.String({ default: '1' }),

  // Logging
  LOG_LEVEL: Type.String({ default: 'info' }),

  // MinIO (source — where Anton uploads generated zips)
  MINIO_ENDPOINT: Type.String({ default: 'http://localhost:9000' }),
  MINIO_ACCESS_KEY: Type.String({ default: 'minioadmin' }),
  MINIO_SECRET_KEY: Type.String({ default: 'minioadmin' }),
  MINIO_BUCKET: Type.String({ default: 'generated-projects' }),

  // Which store holds generated-app zip artifacts (upload + presigned download).
  // 'supabase' (prod default) or 'minio' (local dev, where Supabase S3 is
  // unreachable). Presigned MinIO URLs point at MINIO_ENDPOINT (localhost:9000),
  // reachable from the browser locally.
  ARTIFACT_BACKEND: Type.Union([Type.Literal('supabase'), Type.Literal('minio')], { default: 'supabase' }),

  // Supabase S3 (destination — long-term artifact storage)
  SUPABASE_S3_ENDPOINT: Type.String(),
  SUPABASE_S3_REGION: Type.String({ default: 'us-east-1' }),
  SUPABASE_S3_ACCESS_KEY_ID: Type.String(),
  SUPABASE_S3_SECRET_ACCESS_KEY: Type.String(),
  SUPABASE_BUCKET: Type.String({ default: 'runner-artifacts' }),
  PRESIGNED_URL_EXPIRES: Type.String({ default: '3600' }),

  // Docker sandbox
  DOCKER_SOCKET_PATH: Type.String({ default: '/var/run/docker.sock' }),
  // 4 GiB. The warm container now runs Anton (gunicorn) + Dax + IC as always-on
  // services, plus the generated project's dev-server/build — 512 MiB OOM-killed
  // them. Tune per host; this is the per-container hard cap.
  CONTAINER_MEMORY_LIMIT_BYTES: Type.String({ default: '4294967296' }),
  CONTAINER_CPU_QUOTA: Type.String({ default: '50000' }),
  CONTAINER_TTL_MINUTES: Type.String({ default: '30' }),
  PREVIEW_PORT_MIN: Type.String({ default: '8100' }),
  PREVIEW_PORT_MAX: Type.String({ default: '8200' }),
  PREVIEW_HOST: Type.String({ default: 'localhost' }),
  PREVIEW_BASE_URL: Type.String({ default: '' }), // e.g. https://yourapi.com/sandbox/proxy
  SANDBOX_MAX_CONCURRENCY: Type.String({ default: '5' }),
  SANDBOX_BUILD_TIMEOUT_SECONDS: Type.String({ default: '300' }),
  SANDBOX_CLEANUP_INTERVAL_SECONDS: Type.String({ default: '60' }),

  // Sandbox container launch (B2)
  // Egress goes through Squid SNI proxy (allowlist); B7 ships the infra.
  // Empty values are treated as "feature disabled" in dev environments.
  SANDBOX_NETWORK_NAME: Type.String({ default: 'microdolphin_sandbox' }),
  // LOCAL DEV: publish the in-container engine service ports (Anton 8000, Dax
  // 8001, IC 8080) to 127.0.0.1 on docker-assigned host ports instead of putting
  // containers on a custom bridge network. On Docker Desktop the host cannot
  // route to a container's bridge IP, so host-side CoreService must reach the
  // engines over published loopback ports. PROD leaves this false and uses the
  // bridge network + bridge-IP addressing (SANDBOX_NETWORK_NAME).
  SANDBOX_PUBLISH_HOST_PORTS: Type.String({ default: 'false' }),
  // The host IP that `host.docker.internal` resolves to INSIDE sandbox
  // containers. Empty (default) ⇒ use Docker's `host-gateway` token, which on
  // Linux resolves to the docker0 gateway (172.17.0.1). PROBLEM: the sandbox
  // egress firewall (infra/iptables/apply-sandbox-rules.sh) only allows traffic
  // to the SANDBOX bridge gateway (HOST_BRIDGE_IP, 172.30.0.1) on the infra
  // ports (5434/6379/9000/…), so a docker0-gateway resolution gets DROP'd and
  // the in-container IC/Dax time out connecting to Postgres/Redis. Set this to
  // the sandbox bridge gateway IP (must equal the iptables HOST_BRIDGE_IP) so
  // DNS and firewall agree. Only used on the bridge-network (prod) path.
  SANDBOX_HOST_GATEWAY_IP: Type.String({ default: '' }),
  EGRESS_PROXY: Type.String({ default: 'http://squid:3128' }),
  EGRESS_PROXY_ENFORCED: Type.String({ default: 'true' }),
  // gVisor runtime — B8 installs runsc. Empty string skips runtime flag.
  GVISOR_RUNTIME_NAME: Type.String({ default: 'runsc' }),
  // seccomp / AppArmor profiles — B8 ships them. Empty string skips that flag.
  SECCOMP_PROFILE_PATH: Type.String({ default: '/etc/microdolphin/seccomp.json' }),
  APPARMOR_PROFILE_NAME: Type.String({ default: 'microdolphin' }),
  // Reachable URL for Anton -> CoreService callback path
  CORE_SERVICES_URL: Type.String({ default: 'http://host.docker.internal:3000' }),
  // Host paths bind-mounted read-only into project containers
  HOST_ANTON_PATH: Type.String({ default: '/opt/microdolphin/anton' }),
  HOST_DAX_PATH: Type.String({ default: '/opt/microdolphin/dax' }),
  // Token for Anton -> CoreService callback auth — V1 / fallback when
  // INTERNAL_MTLS_ENABLED=false. With mTLS off and this empty, the
  // callback preHandler refuses every request (loud-fail safer than
  // silent allow).
  INTERNAL_SHARED_SECRET: Type.String({ default: '' }),

  // mTLS for internal service hops (B9). Off by default — V1 uses the
  // shared-secret header. Flip to 'true' on V2 deploys once Envoy is
  // terminating mTLS in front of CoreService and cert files exist on disk.
  INTERNAL_MTLS_ENABLED: Type.String({ default: 'false' }),
  INTERNAL_MTLS_CA_PATH: Type.String({ default: '/etc/microdolphin/ca.crt' }),
  INTERNAL_MTLS_CLIENT_CERT_PATH: Type.String({ default: '/etc/microdolphin/core-services.crt' }),
  INTERNAL_MTLS_CLIENT_KEY_PATH: Type.String({ default: '/etc/microdolphin/core-services.key' }),

  // Warm container pool (V2 — Postgres-backed; B1)
  WARM_POOL_TARGET_SIZE: Type.String({ default: '5' }),
  WARM_POOL_REFILL_POLICY: Type.String({ default: 'on_demand' }),       // on_demand only for now
  MAX_CONCURRENT_REFILLS: Type.String({ default: '10' }),
  POOL_SAFETY_CHECK_INTERVAL_S: Type.String({ default: '30' }),
  COLD_START_FALLBACK: Type.String({ default: 'true' }),
  COLD_START_MAX_WAIT_MS: Type.String({ default: '15000' }),
  BACKEND_PORT_MIN: Type.String({ default: '9100' }),
  BACKEND_PORT_MAX: Type.String({ default: '9999' }),
  CONTAINER_INACTIVITY_STOP_MINUTES: Type.String({ default: '15' }),
  // D6 — the LIVE BACKEND tier. A partial/extend generation that produces a
  // companion `server/` leaves a REACHABLE api-<projectId> backend behind, and the
  // user develops their existing frontend against it for days. That is deliberately
  // NOT the preview lifecycle: the 15-minute idle reaper above would kill a backend
  // nobody happened to call, and the container-state cache would expire in
  // CONTAINER_TTL_MINUTES*2 and 503 the api- lane over a live container.
  //
  // This is the single most expensive knob in the product (Neon scales to zero on
  // its own; a held sandbox container does not), so the tier is EXPLICITLY bounded
  // rather than accidentally unbounded: the value below is the idle budget, real
  // api-<id> traffic renews it, and once it lapses the normal reapers reclaim the
  // container on their usual clock. 10080 = 7 days.
  LIVE_BACKEND_TTL_MINUTES: Type.String({ default: '10080' }),

  // Unified sandbox-base image (Anton + Dax + IC baked in). The warm pool
  // builds from core-services-v2/sandbox-base and runs this.
  WARM_POOL_IMAGE: Type.String({ default: 'microdolphin/sandbox-base:latest' }),
  // Extra Linux capabilities to add on top of --cap-drop=ALL. Comma-separated.
  // Empty by default: the launcher runs engines via `docker exec --user`, so no
  // CAP_SETUID is needed. Set e.g. 'SETUID,SETGID' only if you switch the run
  // scripts to an in-container privilege drop.
  SANDBOX_CAP_ADD: Type.String({ default: '' }),
  // Dev-only: a host path to bind-mount Anton+Dax source over the baked-in code
  // for hot-reload (expects <path>/anton and <path>/dax). Empty in prod (the
  // image already contains both pipelines).
  BIND_MOUNT_SOURCE: Type.String({ default: '' }),

  // Neon — per-app Postgres provisioning (infra-side; never exposed to the
  // generation container beyond the resulting NEON_URL string). Two models:
  //   • project-per-app (preferred): NEON_ORG_ID set → each generated app gets
  //     its OWN Neon PROJECT `app-<projectId>` under the org (full isolation).
  //   • branch-per-app (legacy): NEON_PROJECT_ID set → a branch inside one
  //     shared project. Used only when NEON_ORG_ID is empty.
  NEON_API_KEY: Type.String({ default: '' }),
  NEON_PROJECT_ID: Type.String({ default: '' }),
  NEON_ORG_ID: Type.String({ default: '' }),

  // Preview token — HMAC-SHA256 secret for signing preview access tokens
  PREVIEW_TOKEN_SECRET: Type.String({ default: '' }),

  // ── Hosted admin panel for generated apps (P5 slice 1) ────────────────────
  // Default OFF. When 'false' the /projects/:id/admin/* routes are never
  // registered (404) and generation provisions no md_admin content schema, so a
  // flag-off deployment generates and behaves exactly as it did before.
  ADMIN_PANEL_ENABLED: Type.String({ default: 'false' }),
  // Where the hosted admin runtime is served (used to build the handoff link).
  // Empty = the mint endpoint returns a path-only URL for the caller to resolve.
  ADMIN_RUNTIME_URL: Type.String({ default: '' }),
  // Optional shared secret the runtime sends as x-admin-runtime-key. Empty = not
  // required; the scoped admin token is the real authentication either way.
  ADMIN_RUNTIME_KEY: Type.String({ default: '' }),
  // Single-use dashboard→runtime handoff token lifetime (seconds).
  ADMIN_HANDOFF_TTL_S: Type.String({ default: '60' }),
  // Scoped admin session token lifetime (seconds). 8h by default.
  ADMIN_SESSION_TTL_S: Type.String({ default: '28800' }),
  // Loopback port the admin runtime (Next) listens on. The preview proxy's
  // `admin-<projectId>` lane forwards to 127.0.0.1:<this>, which is why a
  // per-project panel host needs no nginx server block of its own — it rides the
  // existing `*.<PREVIEW_HOST_SUFFIX>` wildcard already pointed at the proxy.
  ADMIN_RUNTIME_PORT: Type.String({ default: '3200' }),

  // ── DAX Expo preview proxy ────────────────────────────────────────────────
  // A per-project reverse proxy that fronts a DAX container's Expo dev server:
  //   - Lane A: Expo Web (react-native-web) → in-browser iframe preview
  //   - Lane B: Metro dev server → real-device Expo Go (the phone hits the proxy)
  // The proxy runs as a DEDICATED http server on PREVIEW_PROXY_PORT (separate
  // from the main API so it never collides with @fastify/websocket). In prod you
  // route `*.preview.<domain>` to this port; locally a phone reaches it via
  // `<projectId>.<dev-LAN-IP>.nip.io:<port>` (nip.io needs no DNS setup).
  PREVIEW_PROXY_ENABLED: Type.String({ default: 'true' }),
  PREVIEW_PROXY_PORT: Type.String({ default: '3100' }),
  // Host suffix that marks a per-project preview subdomain; the DNS label before
  // it is the projectId. Prod e.g. '.preview.microdolphin.com'. Local nip.io
  // e.g. '.192.168.0.10.nip.io' (use your dev machine's LAN IP). Empty disables
  // subdomain routing (direct-LAN mode still works — the phone hits Metro itself).
  PREVIEW_HOST_SUFFIX: Type.String({ default: '' }),
  // Scheme advertised in preview URLs / QR. 'https' in prod (Cloudflare TLS),
  // 'http' for local nip.io testing.
  PREVIEW_PUBLIC_SCHEME: Type.String({ default: 'http' }),
  // TTL (seconds) for a registered preview target in Redis. DAX re-registers on
  // every generation; a stopped dev server's target simply expires.
  PREVIEW_TARGET_TTL_S: Type.String({ default: '3600' }),

  // ─── Razorpay (India gateway) ──────────────────────────────────────────────
  //
  // Two credential sets, selected by RAZORPAY_ENVIRONMENT, mirroring the
  // DODO_ENVIRONMENT switch below. Razorpay has no separate API host for test
  // mode — the key pair itself decides, which is exactly why holding both sets
  // and flipping one variable is safer than hand-editing live keys in and out
  // of a production file every time someone needs to test a checkout.
  //
  // DEFAULT IS live_mode, deliberately the opposite of Dodo's. Dodo defaults to
  // test because an unset value there costs nothing (a loud "product not
  // found"). Here the base RAZORPAY_KEY_* vars are the ones already populated
  // on every existing deployment, so defaulting to test would silently
  // switch India checkout off on upgrade. Selecting test_mode with blank test
  // keys fails LOUDLY rather than falling back to live — see
  // resolveRazorpayCredentials() in gateway/razorpay.client.ts.
  RAZORPAY_ENVIRONMENT: Type.String({ default: 'live_mode' }),
  // Live set — used when RAZORPAY_ENVIRONMENT is anything but 'test_mode'.
  RAZORPAY_KEY_ID: Type.String({ default: '' }),
  RAZORPAY_KEY_SECRET: Type.String({ default: '' }),
  RAZORPAY_WEBHOOK_SECRET: Type.String({ default: '' }),
  // Test set — used when RAZORPAY_ENVIRONMENT=test_mode. A Razorpay test key id
  // starts with `rzp_test_`; a live one with `rzp_live_`.
  RAZORPAY_KEY_ID_TEST: Type.String({ default: '' }),
  RAZORPAY_KEY_SECRET_TEST: Type.String({ default: '' }),
  RAZORPAY_WEBHOOK_SECRET_TEST: Type.String({ default: '' }),
  // Real INR-paise-per-credit top-up rate, one per Plan.topupRateTier (best|mid|high).
  // Empty = not configured — Razorpay top-ups fail closed (503) rather than
  // charging the wrong amount. See razorpay-topup.util.ts and the "paise bug"
  // note in roadmap/PROGRESS.md; this must come from a real product/finance
  // exchange-rate decision, not a guessed constant.
  RAZORPAY_TOPUP_PAISE_PER_CREDIT_BEST: Type.String({ default: '' }),
  RAZORPAY_TOPUP_PAISE_PER_CREDIT_MID: Type.String({ default: '' }),
  RAZORPAY_TOPUP_PAISE_PER_CREDIT_HIGH: Type.String({ default: '' }),

  // Dodo Payments — Merchant-of-Record gateway (international), replacing Stripe.
  // API key authenticates server-to-server calls (checkout, subscriptions,
  // usage-events ingest); webhook key verifies inbound webhook signatures
  // (payment.succeeded, dispute.opened, etc — see handlePaymentDisputed). Both
  // empty = Dodo checkout/webhooks fail closed (503), same fail-closed posture
  // Stripe had. DODO_ENVIRONMENT selects Dodo's 'test_mode' vs 'live_mode' API
  // base; DODO_BRAND_ID scopes checkout sessions to the configured storefront
  // brand when Dodo's account has more than one.
  DODO_PAYMENTS_API_KEY: Type.String({ default: '' }),
  DODO_PAYMENTS_WEBHOOK_KEY: Type.String({ default: '' }),
  DODO_ENVIRONMENT: Type.String({ default: 'test_mode' }),
  DODO_BRAND_ID: Type.String({ default: '' }),

  BILLING_HEALTH_CHECK_INTERVAL_MS: Type.String({ default: '30000' }),

  // ─── App payments ──────────────────────────────────────────────────────────
  // Payments for the apps our USERS generate — their customers paying them.
  // Entirely separate from the block above, which is MicroDolphin's own revenue.
  // With PAYMENTS_ENABLED=false the domain registers no routes at all, so every
  // /payments and /pay path 404s and nothing can be charged by accident.
  PAYMENTS_ENABLED: Type.String({ default: 'false' }),
  // Platform Connect credentials. A connected account's own keys are not
  // obtainable by a platform, so these sign every merchant-scoped Stripe call —
  // which is exactly why they must never enter a sandbox container.
  PAYMENTS_STRIPE_PLATFORM_SECRET_KEY: Type.String({ default: '' }),
  PAYMENTS_STRIPE_PLATFORM_SECRET_KEY_TEST: Type.String({ default: '' }),
  PAYMENTS_STRIPE_CONNECT_CLIENT_ID: Type.String({ default: '' }),
  PAYMENTS_STRIPE_WEBHOOK_SECRET: Type.String({ default: '' }),
  // Razorpay partner credentials, used ONLY for /v2/accounts management. The
  // transactional calls authenticate as the merchant with an OAuth token stored
  // per connected account.
  PAYMENTS_RAZORPAY_PARTNER_KEY_ID: Type.String({ default: '' }),
  PAYMENTS_RAZORPAY_PARTNER_KEY_SECRET: Type.String({ default: '' }),
  PAYMENTS_RAZORPAY_PARTNER_KEY_ID_TEST: Type.String({ default: '' }),
  PAYMENTS_RAZORPAY_PARTNER_KEY_SECRET_TEST: Type.String({ default: '' }),
  // OAuth app credentials. Razorpay's transactional endpoints authenticate AS the
  // merchant with a token they grant, so these drive the consent flow that
  // obtains it — distinct from the partner keys above, which only manage accounts.
  PAYMENTS_RAZORPAY_OAUTH_CLIENT_ID: Type.String({ default: '' }),
  PAYMENTS_RAZORPAY_OAUTH_CLIENT_SECRET: Type.String({ default: '' }),
  PAYMENTS_RAZORPAY_WEBHOOK_SECRET: Type.String({ default: '' }),
  // Key-encryption key for the envelope encryption protecting stored merchant
  // OAuth tokens and per-project relay secrets. Base64-encoded 32 bytes.
  PAYMENTS_KEK: Type.String({ default: '' }),
  // Pepper mixed into the project-token hash, so a database leak alone does not
  // let an attacker verify guessed tokens offline.
  PAYMENTS_BROKER_TOKEN_PEPPER: Type.String({ default: '' }),
  // Default platform cut in basis points. Below 10000 because a provider rejects
  // a fee equal to or greater than the charge.
  PAYMENTS_APPLICATION_FEE_BPS: Type.String({ default: '0' }),
  // Absolute per-order ceiling the broker enforces regardless of what a
  // generated app asks for — the blast-radius bound on a leaked project token.
  PAYMENTS_MAX_ORDER_MINOR: Type.String({ default: '5000000' }),
  PAYMENTS_RELAY_MAX_ATTEMPTS: Type.String({ default: '12' }),
  PAYMENTS_RELAY_BASE_DELAY_MS: Type.String({ default: '5000' }),

  // Vercel integration
  VERCEL_CLIENT_ID: Type.String({ default: '' }),
  VERCEL_CLIENT_SECRET: Type.String({ default: '' }),
  VERCEL_TOKEN_ENCRYPTION_KEY: Type.String({ default: '' }),
  VERCEL_BACKEND_URL: Type.String({ default: 'http://localhost:3000' }),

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

  // ── Real images (Unsplash) — A5 ─────────────────────────────────────────
  // Host-side pre-fetch: core-services derives image search queries from the
  // build prompt, fetches matching Unsplash photos, and injects the exact
  // hotlink URLs into the generation prompt so generated apps embed REAL
  // photography instead of gray placeholders. ALL optional so the server boots
  // and generations run normally when unset — an empty UNSPLASH_ACCESS_KEY
  // disables the feature (the pre-fetch returns []). Get a key at
  // https://unsplash.com/oauth/applications (host api.unsplash.com).
  UNSPLASH_ACCESS_KEY: Type.String({ default: '' }),
  // Kill-switch independent of the key (e.g. temporarily disable without
  // clearing the secret). Effective-enabled also requires a non-empty key.
  UNSPLASH_ENABLED: Type.String({ default: 'true' }),
  // Per-Unsplash-request timeout (ms). Bounds the pre-build critical path.
  UNSPLASH_TIMEOUT_MS: Type.String({ default: '6000' }),
  // Hard cap on photos fetched per generation (bounds latency + API spend;
  // Unsplash production limit is 5000 req/hr, so ≤6/gen is comfortable).
  UNSPLASH_MAX_IMAGES: Type.String({ default: '6' }),

  // ── AI scroll-video hero (fal.ai + ffmpeg) ──────────────────────────────
  // Host-side pre-fetch, same posture as the Unsplash block above: core-services
  // turns a chosen still image into a ~5s continuous clip via fal.ai, then
  // ffmpeg decodes it into WebP frames + a poster that are staged into the
  // generated site as LOCAL files (the build sandbox has zero network egress, so
  // a remote video URL would render nothing). ALL optional so the server boots
  // and generations run normally when unset — an empty FAL_API_KEY disables the
  // feature (the pre-fetch returns null), never a boot failure.
  FAL_API_KEY: Type.String({ default: '' }),
  // Kill-switch independent of the key (disable without clearing the secret).
  // Effective-enabled also requires a non-empty key AND SCROLL_VIDEO_ENABLED.
  FAL_ENABLED: Type.String({ default: 'true' }),
  // Image-to-video model slug on fal's queue API. SWAPPABLE: the client builds
  // a generic image-to-video body ({ prompt, image_url, duration }), so pointing
  // this at another fal image-to-video model needs no code change. The exact
  // slug below is validated at E2E time against a live fal account — treat it
  // as the intended default, not a verified one.
  FAL_VIDEO_MODEL: Type.String({ default: 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video' }),
  // Requested output resolution, sent to fal as `resolution` when non-empty.
  // THE quality lever: a measured kling-class default returned 1280x854, and
  // the frame extractor never upscales, so asking the model is the only way to
  // ship a sharper film. Models without the field ignore it, so this is safe
  // across FAL_VIDEO_MODEL swaps. Empty ⇒ the model's own default.
  FAL_VIDEO_RESOLUTION: Type.String({ default: '1080p' }),
  // ── Generated hero keyframe (fal text-to-image) ───────────────────────────
  // The A1 change. The source still for the film used to be an Unsplash keyword
  // search, which is why a brief asking for "Mercedes S-Class interior at dusk,
  // ambient lighting" came back as a daylight A-Class: no downstream prompt
  // fixes a wrong photograph. With this on, the still is GENERATED from the
  // planner's photographic brief instead, and the film inherits its art
  // direction. Off (or on any failure) the Unsplash + image-choice path is
  // unchanged — this is strictly additive.
  //
  // Text-to-image model slug on fal's queue API. SWAPPABLE: the client builds a
  // generic text-to-image body ({ prompt, num_images, image_size? }), so
  // pointing this at another fal text-to-image model needs no code change. The
  // exact slug below is validated at E2E time against a live fal account — treat
  // it as the intended default, not a verified one. Flux Pro 1.1 is the
  // photoreal/editorial default; `fal-ai/flux-pro/v1.1-ultra` and
  // `fal-ai/bytedance/seedream/v3/text-to-image` are the higher-resolution
  // alternatives (both prefer `aspect_ratio` over `image_size`).
  // MEASURED against the real API before choosing: `flux-pro/v1.1` returns
  // 1024x576 for landscape_16_9, which is smaller than the 1080p clip we ask
  // the video model for — i.e. the hero still would be the quality floor of the
  // whole film. `v1.1-ultra` returned 2752x1536 in 12s for the same brief, so
  // the still stops being the bottleneck. Swap freely; the client sends both
  // `image_size` and `aspect_ratio` and fal ignores whichever a model lacks.
  FAL_IMAGE_MODEL: Type.String({ default: 'fal-ai/flux-pro/v1.1-ultra' }),
  // Kill-switch independent of the key, so the generated-keyframe step can be
  // turned off (falling back to Unsplash) without disabling the film itself.
  // Effective-enabled also requires a non-empty FAL_API_KEY.
  FAL_IMAGE_ENABLED: Type.String({ default: 'true' }),
  // Requested output size, sent to fal as `image_size` when non-empty. The
  // Flux-family enum value for a 16:9 landscape frame — which is what a
  // full-page scroll-scrub background wants. Models without the field ignore it
  // (fal's schemas are permissive). Empty ⇒ the model's own default.
  FAL_IMAGE_SIZE: Type.String({ default: 'landscape_16_9' }),
  // Overall budget for one fal generate (submit + poll + fetch result). Video
  // models are slow; 4 minutes is generous but bounded. NOTE: the hero-image
  // call shares this knob but caps itself at HERO_IMAGE_TIMEOUT_CAP_MS
  // (image-gen.client.ts) because it sits on the SYNCHRONOUS build path.
  FAL_TIMEOUT_MS: Type.String({ default: '240000' }),
  // Delay between fal queue-status polls.
  FAL_POLL_INTERVAL_MS: Type.String({ default: '5000' }),
  // Feature switch for the scroll-scrub hero as a whole (independent of the fal
  // credentials, so the media pipeline can be turned off in one place).
  SCROLL_VIDEO_ENABLED: Type.String({ default: 'true' }),
  // Hard cap on clips produced per generation (bounds latency + fal spend —
  // video is by far the most expensive asset in a build).
  SCROLL_VIDEO_MAX_PER_GENERATION: Type.String({ default: '1' }),
  // CREDITS charged for ONE generated clip (the fal call is the priciest single
  // asset in a build, and it shipped unmetered until this knob existed).
  //
  // DERIVED, not guessed — from the house scale in cost-pricing.util.ts: one
  // credit is 4 cents of MARKED-UP provider cost, i.e. ~3.08 cents of raw spend
  // once the 30% margin (BILLING_MARGIN_BPS) is stripped. That basis is what
  // makes the flagship `full_web_app` 5 credits at its ~$0.157 measured LLM
  // cost. An image-to-video clip on the kling-class FAL_VIDEO_MODEL default is
  // ~$0.04-0.06 of provider spend PER SECOND, so the same arithmetic on the 8s
  // clip SCROLL_VIDEO_DURATION_SECONDS now asks for gives
  //   ceil(40 cents x 1.3 / 4) = 13 ... ceil(32 cents x 1.3 / 4) = 11
  // → 12. RAISED from 8 with the clip length: 8 was derived from a 5s clip at
  // ~$0.25, and leaving it there would have sold a 60%-longer clip at the old
  // price on every generation.
  //
  // The exact fal price is NOT yet confirmed against a real invoice (no live
  // fal key has run E2E), which is precisely why this is an env knob: correct
  // it per environment the day the first bill lands, no deploy required.
  //
  // Read in TWO places, and they must keep the same default: raw
  // `process.env` in `credit-calculator.util.ts` (like every other pricing
  // knob — see loadPricingConfigFromEnv) and `config.media.creditCost` in
  // app.config.ts. Change them together.
  SCROLL_VIDEO_CREDIT_COST: Type.String({ default: '23' }),
  // What fal charges US, in USD, for one clip / one generated hero image.
  //
  // These are for REPORTING, not billing — the user is charged in credits
  // (SCROLL_VIDEO_CREDIT_COST above). They exist because the cost we show a
  // user for a generation has to be the whole bill: the OpenRouter spend the
  // Controller meters exactly, PLUS whatever the run bought from fal. Without
  // them a run with a film reported only its LLM half and read as suspiciously
  // cheap.
  //
  // Like the credit knob these are list-price estimates, not invoice figures —
  // fal's queue API does not return a per-job price — which is exactly why they
  // are env knobs: correct them the day the first bill lands, no deploy needed.
  // The video default matches the $0.04-0.06/second basis the credit derivation
  // above uses, at SCROLL_VIDEO_DURATION_SECONDS=8; the image default is the
  // flux-pro/v1.1-ultra list price. RAISED from 0.25 with the clip length —
  // this figure is what the per-generation cost panel adds to the LLM spend, so
  // leaving it at the 5s price would under-report every build with a film.
  FAL_VIDEO_USD_PER_CLIP: Type.String({ default: '0.70' }),
  FAL_IMAGE_USD_PER_IMAGE: Type.String({ default: '0.06' }),
  // Requested clip length in seconds.
  //
  // RAISED from 5. The clip is stretched across the WHOLE document scroll, so
  // its length is the reader's whole scroll budget: at 5s a camera journey with
  // three phases (see services/media/camera-choreography.ts) gets under two
  // seconds a phase, which the video model renders as one hurried move. 8s is
  // the longest single take the kling-class default will produce in one call —
  // past it the model stitches, and a stitch is a CUT, which breaks the scrub.
  SCROLL_VIDEO_DURATION_SECONDS: Type.String({ default: '10' }),
  // Target frames across the clip (~30fps over 8s). The ACTUAL count written is
  // reported back by the extractor and can differ by ±1-2.
  //
  // RAISED from 120, which was the measured cause of "it looks choppy": 120
  // frames over a ~500vh page is a new image every ~37px of scroll and the eye
  // reads the steps. 240 halves that, and ScrollVideoFrames' SUBFRAME_STEPS
  // cross-fade divides it again to ~4px — the two changes are a pair, and the
  // component's MAX_FRAMES ceiling (300) must stay above this number or the
  // manifest is silently truncated and the end of the film never plays.
  SCROLL_VIDEO_FRAME_COUNT: Type.String({ default: '240' }),
  // Frame/poster width in px; height follows the source aspect ratio.
  // 1920 = full-HD ceiling; the extract filter never upscales past the source
  // (`scale='min(iw,W)'`), so a 720p/1080p clip stays at its native width and
  // only a larger source is bounded. Quality outranks payload here by
  // explicit user directive.
  SCROLL_VIDEO_FRAME_WIDTH: Type.String({ default: '1920' }),
  // Width of the phone-sized copy of the sequence, written to `m/` beside the
  // full-size frames. Set to 0 (or anything >= SCROLL_VIDEO_FRAME_WIDTH) to
  // ship one sequence for every device, as this did before the rung existed.
  //
  // WHY IT EXISTS: the whole sequence downloads before the scrub can start, so
  // the frame set is the page's weight — 240 frames at 1920px is ~25 MB, which
  // a phone on cellular never finishes. Those frames were then cover-fitted
  // down to a ~780px backing store on that device anyway (viewport CSS px x a
  // devicePixelRatio the component clamps to 2), so almost all of it was
  // decoded and discarded. 960 covers that backing store exactly and costs
  // about a quarter of the bytes.
  //
  // Costs a SECOND ffmpeg pass over the same clip (~10-30s, host-side, off the
  // generation's critical path). The pass is non-fatal: if it fails the
  // manifest simply omits `mobile`.
  SCROLL_VIDEO_MOBILE_FRAME_WIDTH: Type.String({ default: '960' }),
  // Absolute path to an ffmpeg binary. Empty ⇒ fall back to the bundled
  // `ffmpeg-static`. NOTE: this repo's .npmrc sets `ignore-scripts=true`, so
  // ffmpeg-static's postinstall download does NOT run and its binary is absent
  // — in practice this must point at a real ffmpeg (image-provided or a manually
  // fetched static build) for frame extraction to work. Unset simply degrades to
  // "no video hero". (ffprobe ships inside `ffprobe-static` and needs nothing.)
  FFMPEG_PATH: Type.String({ default: '' }),

  // ── Astra (opencode harness) — the Controller drives `opencode serve`. ──
  // Codegen model (confirmed on OpenRouter in Phase 0). Fallback per D9 is
  // openrouter/anthropic/claude-sonnet-4 (one-line change).
  ASTRA_MODEL: Type.String({ default: 'openrouter/deepseek/deepseek-v4-pro' }),
  ASTRA_SMALL_MODEL: Type.String({ default: 'openrouter/deepseek/deepseek-v4-flash' }),
  // Model for the read-only `plan` agent (blank = leave opencode's default, i.e.
  // pure ASTRA_MODEL). This defaults to the SAME model as the build on purpose.
  // The previous default (openrouter/anthropic/claude-sonnet-4) was a live
  // landmine: nothing in the pipeline routes to the plan agent today, but any
  // accidental plan invocation would have billed Sonnet-4 rates (~7x DeepSeek
  // input, ~17x output) against a spend cap tuned for DeepSeek — and it was
  // registered with DeepSeek's 131k context window, which is not Sonnet's, so
  // auto-compaction would have fired at the wrong boundary. Override per
  // environment if a genuinely stronger planner is ever wanted.
  ASTRA_PLANNER_MODEL: Type.String({ default: 'openrouter/deepseek/deepseek-v4-pro' }),
  ASTRA_OPENCODE_PORT: Type.String({ default: '8000' }),
  // Spend watchdog (Controller meters tokens itself — opencode has no cap).
  // Raised from the original 0.75: that cap was tight enough that it routinely
  // fired mid-build, killing a run before the clean-build-gate's verification
  // and repair turns (ASTRA_CLEAN_BUILD_MAX_REPAIRS) got a chance to run — the
  // user was handed a truncated, unverified app instead of a finished one. 2.50
  // gives those loops real room without being an open-ended budget.
  ASTRA_MAX_SPEND_USD: Type.String({ default: '2.50' }),
  // Fraction of ASTRA_MAX_SPEND_USD at which the run should start winding down
  // gracefully (finish the current step, skip further exploration, favor
  // converging over adding scope) instead of running flat-out until the hard
  // cap kills it mid-turn. NOT implemented here — the spend watchdog lives in
  // src/services/controller/, owned by another agent. This only exposes the
  // knob (config.astra.spendWinddownRatio) for that watchdog to read. Validated
  // to (0, 1]; a value outside that range falls back to the 0.8 default rather
  // than producing a nonsensical wind-down point (<=0% or >100% of the cap).
  ASTRA_SPEND_WINDDOWN_RATIO: Type.String({ default: '0.8' }),
  ASTRA_NO_PROGRESS_TIMEOUT_MS: Type.String({ default: '180000' }),
  ASTRA_MAX_WALLCLOCK_MS: Type.String({ default: '1800000' }),
  // Motion/3D gens only (composer style=animated|3d). The heavy web-experience
  // template's cold `next build` streams NO events, so a silent compile breaches
  // the standard no-progress budget and the pipeline SIGKILLs a healthy
  // container mid-gen. The spend cap above is deliberately NOT raised.
  ASTRA_MOTION_NO_PROGRESS_TIMEOUT_MS: Type.String({ default: '420000' }),
  ASTRA_MOTION_MAX_WALLCLOCK_MS: Type.String({ default: '2700000' }),
  // Ceiling on ONE opencode tool execution. A tool call in flight counts as
  // liveness (it emits one `running` event then nothing until it returns), so
  // the no-progress arm above is suppressed while one is running and THIS is the
  // budget that reaps a genuinely wedged tool. Orthogonal to the motion budgets.
  ASTRA_TOOL_EXECUTION_TIMEOUT_MS: Type.String({ default: '900000' }),
  // How long a BUILDING turn may run without writing a single file. Every other
  // arm here measures activity, and web run-4 had 34 minutes and ~$0.90 of it —
  // tool calls flowing the whole time, chasing errors that were not there, with
  // the last file_write 37 minutes before the run went quiet. A reading loop and
  // a repair loop look identical by activity; what separates them is that a
  // repair eventually edits something. Applied ONLY to turns whose job is to
  // change files (build, repair) — a plan or audit turn writes nothing by
  // design. 0 disables the arm.
  ASTRA_NO_WRITE_PROGRESS_TIMEOUT_MS: Type.String({ default: '600000' }),
  // How long a turn BLOCKED on an unanswered opencode permission ask may sit
  // before the stall arm kills it. The host answers asks in milliseconds
  // (controller/permission-responder.ts), so reaching this means the reply never
  // landed. Deliberately far shorter than the tool ceiling above: a blocked tool
  // call is reported as `running` and used to inherit that ceiling, which is how
  // generation 70db5940 sat silent for 12m06s with no breach at all. Clamped to
  // ASTRA_NO_PROGRESS_TIMEOUT_MS.
  ASTRA_PERMISSION_ASK_TIMEOUT_MS: Type.String({ default: '60000' }),
  // Blank = rules-only safety gate (no extra model spend); a slug adds a classifier.
  ASTRA_SAFETY_CLASSIFIER_MODEL: Type.String({ default: '' }),
  ASTRA_OPENCODE_DB: Type.String({ default: '/app/.opencode/opencode.db' }),
  // CLEAN-BUILD GATE — host-side proof that the generated app compiles and
  // serves before the user is shown a preview. Set 'false' to fall back to the
  // model's own honour-system verification (the pre-gate behaviour).
  ASTRA_CLEAN_BUILD_GATE: Type.String({ default: 'true' }),
  // How many repair turns a failing gate may drive. Each one is a real model
  // turn, so this is a spend decision: 2 clears the overwhelming majority of
  // generated-code defects, and a third rarely converges when the first two did
  // not. 0 disables repair while keeping the reporting.
  ASTRA_CLEAN_BUILD_MAX_REPAIRS: Type.String({ default: '2' }),

  // Exa web-search API key. opencode's `websearch` tool
  // (Astra/packages/opencode/src/tool/websearch.ts, and the V2 core copy at
  // Astra/packages/core/src/tool/websearch.ts) is gated on EITHER this key
  // being set OR the active provider being opencode's own hosted provider
  // (`webSearchEnabled` in Astra/packages/opencode/src/tool/registry.ts:
  // `providerID === ProviderV2.ID.opencode || flags.exa || flags.parallel`).
  // ASTRA_MODEL runs through OpenRouter/DeepSeek, not the opencode provider,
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
  ASTRA_RESEARCH_ENABLED: Type.String({ default: 'false' }),
  // Same fast-model family as the other pre-build gates (OPENROUTER_QUESTIONS_MODEL,
  // the ambiguity gate, brief-expander) — this call must stay cheap and fail-open
  // well inside its own timeout, not reach for a slow/expensive model.
  ASTRA_RESEARCH_MODEL: Type.String({ default: 'google/gemini-2.5-flash' }),
  // Run opencode's read-only `plan` agent BEFORE the build turn, in the same
  // session, so the builder executes a plan it already committed to instead of
  // deciding structure while it writes code. Costs one extra turn.
  //
  // The plan agent's model is ASTRA_PLANNER_MODEL. Keep that in the DeepSeek
  // family: it is registered with DeepSeek's 131k context window, so a model
  // with a different window auto-compacts at the wrong boundary, and the spend
  // cap is tuned for DeepSeek rates. That mismatch was harmless while nothing
  // invoked the plan agent — it is not harmless now that this flag exists.
  ASTRA_PLAN_PHASE_ENABLED: Type.String({ default: 'true' }),
  // Headless-render verification after a web build: load the real page in
  // Chromium, collect console errors, same-origin request failures, WebGL
  // health and per-canvas pixel variance, then repair what it finds.
  //
  // Default OFF until the image carrying Chromium has actually been built and
  // smoke-tested on a worker — the probe has never been executed against a real
  // container, so shipping it on by default would put an unproven step in front
  // of every generation.
  ASTRA_VISUAL_VERIFY_ENABLED: Type.String({ default: 'false' }),
  // Repair rounds the visual gate may spend. Each is a full engine turn.
  ASTRA_VISUAL_VERIFY_MAX_REPAIRS: Type.String({ default: '2' }),

  // Cost-based credit pricing — applied per generation in cost-pricing.util.ts
  // MARGIN_BPS is basis points (3000 = 30%), applied only to main-gen LLM cost.
  // Summary + classifier costs are passed through to the user without margin.
  // COST_CENTS_PER_CREDIT is the marked-up LLM COST (not the customer sale
  // price) that equals one credit: 4 = 4 cents of cost per credit (≈3.08
  // cents of raw LLM spend before the 30% margin). See
  // CREDIT_COST_RATIO_AND_METERING_PLAN.md §3 for the derivation — the
  // published action-table (microdolphin-pricing.md, $0.158-$0.25/credit
  // SALE price) only reconciles with real measured generation costs at
  // this basis (verified against the ACTUAL integer-flooring formula in
  // cost-pricing.util.ts, not just the plan's continuous-math approximation
  // — an earlier draft of this basis, 5, was checked against real computed
  // output and found to mis-predict its own flagship number). Do NOT set
  // this to a sale-price-like value (e.g. 25) — that divides charged
  // credits by ~6x and silently guts margin.
  // BILLING_CREDIT_PRICE_CENTS is the DEPRECATED old name for the same
  // knob (was defaulted to 10, i.e. 2.5x the calibrated value). Kept as a
  // fallback alias for one release — read only when
  // BILLING_COST_CENTS_PER_CREDIT is unset — then remove it.
  // METERED_MODE selects the charging path: 'off' = action-table only
  // (credit-calculator.util.ts); 'shadow' = compute + persist metered
  // credits but still charge the table (for calibration/observation);
  // 'full' = charge the metered/cost-derived credits (pure metered — the
  // decided model, see plan §5). ANTON_FALLBACK_COST_CENTS is charged when
  // Anton's response omits cost data (also used as the action-table
  // fallback trigger).
  BILLING_MARGIN_BPS: Type.String({ default: '3000' }),
  BILLING_COST_CENTS_PER_CREDIT: Type.String({ default: '4' }),
  /** @deprecated removed next release — use BILLING_COST_CENTS_PER_CREDIT */
  BILLING_CREDIT_PRICE_CENTS: Type.String({ default: '10' }),
  BILLING_METERED_MODE: Type.String({ default: 'full' }),
  BILLING_MIN_CREDITS_PER_GENERATION: Type.String({ default: '1' }),
  BILLING_MAX_CREDITS_PER_GENERATION: Type.String({ default: '100' }),
  BILLING_ANTON_FALLBACK_COST_CENTS: Type.String({ default: '5' }),
  // CREDITS_METERED — does the MEASURED main-generation cost actually bill?
  //
  // Default 'false', and that default is a deliberate decision rather than a
  // safe-looking placeholder. Until now nothing measured it at all: the
  // cost-buffer listener matched an event name and payload key the engine has
  // never emitted (`cost.update` / top-level `costUsd` vs the real `cost_update`
  // / `data.cost`), so `costBuffer.mainCents` was 0 for EVERY generation, every
  // charge fell through to BILLING_ANTON_FALLBACK_COST_CENTS, and every one of
  // them logged `fallback_used`.
  //
  // That listener is now fixed, so the real per-generation cost is available and
  // logged (`cost_metered_observed`). Flipping this to 'true' is what makes it
  // BILL — main_gen_cost_cents starts flowing into computeCreditsFromCost
  // instead of the constant, which changes what users are charged, in both
  // directions and by a lot for a heavy run. That is a pricing decision, not a
  // bug fix, so it is the operator's to make after reading the observed numbers.
  CREDITS_METERED: Type.String({ default: 'false' }),

  // GitHub App integration
  GITHUB_APP_ID: Type.String({ default: '' }),
  GITHUB_CLIENT_ID: Type.String({ default: '' }),
  GITHUB_CLIENT_SECRET: Type.String({ default: '' }),
  GITHUB_PRIVATE_KEY: Type.String({ default: '' }),
  GITHUB_WEBHOOK_SECRET: Type.String({ default: '' }),
  GITHUB_APP_SLUG: Type.String({ default: 'microdolphin-dev' }),
  GITHUB_TOKEN_ENCRYPTION_KEY: Type.String({ default: '' }),
  // Backend base URL — used to build the OAuth callback URL sent to GitHub
  // e.g. https://api.microdolphin.com  (no trailing slash)
  GITHUB_BACKEND_URL: Type.String({ default: 'http://localhost:3000' }),
  // Frontend base URL — used to redirect users after OAuth completes
  // e.g. https://app.microdolphin.com  (no trailing slash)
  APP_FRONTEND_URL: Type.String({ default: 'http://localhost:5173' }),

  // App base URL — used by Stripe and Cashfree gateway clients to build
  // return URLs (success/cancel/webhook). Same value as APP_FRONTEND_URL in
  // most setups; kept distinct so payment-return paths can point to a
  // dedicated landing page if needed. Without this set, both gateways throw
  // "APP_BASE_URL is not configured" at first checkout attempt.
  APP_BASE_URL: Type.String({ default: '' }),

  // Transactional email — Resend (BE-2 password reset)
  // Leave RESEND_API_KEY empty in dev — the mailer falls back to log-only mode.
  RESEND_API_KEY: Type.String({ default: '' }),
  // "From" address shown to recipients. Must be from a domain verified in Resend.
  RESEND_FROM_EMAIL: Type.String({ default: 'noreply@vessel.local' }),

  // Lab / test mode — expose /lab/* routes and bypass billing for the test user.
  // ALL default to empty/false so production is unaffected when unset.
  TEST_MODE: Type.String({ default: 'false' }),
  TEST_USER_EMAIL: Type.String({ default: '' }),
  TEST_USER_PASSWORD: Type.String({ default: '' }),

  // Figma integration — ALL optional so the server boots without any of them.
  // When FIGMA_CLIENT_ID/SECRET are unset, /figma/connect returns 503.
  FIGMA_CLIENT_ID: Type.String({ default: '' }),
  FIGMA_CLIENT_SECRET: Type.String({ default: '' }),
  // Full OAuth redirect URL registered with the Figma app. Empty = derived as
  // {GITHUB_BACKEND_URL}/figma/callback (same backend base the github flow uses).
  FIGMA_OAUTH_REDIRECT: Type.String({ default: '' }),
  // Frontend base the backend redirects to after a successful Figma OAuth
  // (→ {FIGMA_FRONTEND_URL}/figma/connected). Empty = falls back to
  // APP_FRONTEND_URL. Set this to your LOCAL frontend (e.g. http://localhost:3001)
  // so local testing lands on the local UI instead of production.
  FIGMA_FRONTEND_URL: Type.String({ default: '' }),
  // AES-256-GCM key (base64, 32 bytes). Empty = falls back to
  // GITHUB_TOKEN_ENCRYPTION_KEY so one key can cover both integrations.
  FIGMA_TOKEN_ENCRYPTION_KEY: Type.String({ default: '' }),
  FIGMA_API_BASE: Type.String({ default: 'https://api.figma.com' }),
  // When 'true' (default) the container env gets ANTON_FIGMA_VISION/
  // DAX_FIGMA_VISION=true for generations with a Figma frame attached.
  FIGMA_VISION_ENABLED: Type.String({ default: 'true' }),
});

export type Env = Static<typeof EnvSchema>;

const envChecker = TypeCompiler.Compile(EnvSchema);

/**
 * Parse and validate environment variables at startup.
 * Throws with clear error messages if required vars are missing.
 */
export function parseEnv(): Env {
  // Spread into a plain object so Value.Default can inject schema defaults
  // without mutating the read-only process.env.
  const raw: Record<string, unknown> = { ...process.env };

  // Strip null values so Value.Default can replace them with schema defaults.
  // If a corrupt env file sets a key to null (e.g. JSON-format save), TypeBox
  // reports "Expected string" even though Value.Default would fill it in — but
  // only for truly absent keys, not for keys that are present with null values.
  for (const key of Object.keys(raw)) {
    if (raw[key] === null) delete raw[key];
  }

  // Apply default values declared in the schema for any missing vars.
  // TypeBox's Check() does NOT auto-apply defaults — it only validates what
  // is present. Without this step, vars like PORT, LOG_LEVEL, KAFKA_BROKERS
  // etc. would fail as "Required property" if omitted from .env.production.
  Value.Default(EnvSchema, raw);

  if (!envChecker.Check(raw)) {
    const errors = [...envChecker.Errors(raw)];
    const missing = errors.map((e) => `${e.path}: ${e.message}`).join('\n');
    throw new Error(`Environment validation failed:\n${missing}`);
  }

  return raw as unknown as Env;
}

/**
 * Additional secrets validation for production.
 * Some vars have empty-string defaults (valid in dev) but MUST be non-empty
 * in production — a running instance with blank payment or auth secrets is a
 * security incident waiting to happen.
 *
 * Call this after parseEnv() in server.ts when NODE_ENV=production.
 */
export function validateProductionSecrets(env: Env): void {
  if (env.NODE_ENV !== 'production') return;

  // Checked FIRST — this is a more fundamental misconfiguration than a missing
  // secret, and reporting it first makes the cause unambiguous.
  //
  // TEST_MODE is a lab-only switch, and it is NOT a credential: the code paths
  // it opens key off the mere PRESENCE of an `x-lab-token` header whose value is
  // never compared against anything. With TEST_MODE=true in production, any
  // authenticated user who adds `x-lab-token: x` to a request gets:
  //   - src/plugins/rate-limit.ts            → no rate limiting at all
  //   - generation.routes.ts (balance check) → short-circuits to allowed /
  //                                            estimated_credits: 0
  //   - generation.routes.ts (deduct)        → the generation is never billed
  //   - generation.routes.ts (media deduct)  → paid fal.ai clips are never billed
  // i.e. unlimited unmetered LLM and fal.ai spend on the operator's account.
  // `.env.example` shipped TEST_MODE=true for the local lab UI, so a deploy that
  // copied it inherited the bypass. A comment is not an interlock — refuse to boot.
  if (env.TEST_MODE === 'true') {
    throw new Error(
      'TEST_MODE=true is not permitted when NODE_ENV=production.\n' +
      'It disables rate limiting and both generation billing paths for any request ' +
      'carrying an x-lab-token header (the header value is never validated).\n' +
      'Set TEST_MODE=false in the production environment.',
    );
  }

  // Secrets that are optional in dev but mandatory in production
  const required: Array<keyof Env> = [
    // Inter-service auth — an empty secret means all callers get dev_user on Anton
    'ANTON_INTERNAL_SECRET',
    // Vercel integration — RELAXED to optional (no Vercel creds at launch).
    // Re-add VERCEL_CLIENT_ID / VERCEL_CLIENT_SECRET / VERCEL_TOKEN_ENCRYPTION_KEY
    // to this list when the Vercel deploy integration goes live.
    // GitHub App — every production instance must be wired to a real app
    'GITHUB_APP_ID',
    'GITHUB_PRIVATE_KEY',
    'GITHUB_WEBHOOK_SECRET',
    'GITHUB_TOKEN_ENCRYPTION_KEY',
    'PREVIEW_TOKEN_SECRET',
    // Payment processors — Dodo Payments (international, Merchant-of-Record,
    // replacing Stripe) and Razorpay (India). Without these, paid-plan
    // subscriptions / topups will silently skip the checkout call and return
    // no payment_url to the frontend.
    'DODO_PAYMENTS_API_KEY',
    'DODO_PAYMENTS_WEBHOOK_KEY',
    // Used by both gateway clients to build payment-return URLs. Missing
    // value throws "APP_BASE_URL is not configured" at first checkout
    // (uncaught — surfaces as a 500).
    'APP_BASE_URL',
  ];

  // Razorpay's required trio follows RAZORPAY_ENVIRONMENT. Demanding the live
  // keys while running test_mode would force an operator to keep live
  // credentials in a test deployment purely to satisfy a boot check — which is
  // how live keys end up on staging boxes in the first place.
  required.push(
    ...(env.RAZORPAY_ENVIRONMENT === 'test_mode'
      ? (['RAZORPAY_KEY_ID_TEST', 'RAZORPAY_KEY_SECRET_TEST', 'RAZORPAY_WEBHOOK_SECRET_TEST'] as const)
      : (['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'] as const)),
  );

  // App payments is opt-in, so its secrets are only mandatory once it is turned
  // on. Booting with PAYMENTS_ENABLED=true and a blank KEK would mean storing a
  // merchant's OAuth token unencrypted; booting with a blank webhook secret
  // would mean rejecting every provider callback. Both fail closed at boot
  // instead of at the first real payment.
  if (env.PAYMENTS_ENABLED === 'true') {
    // Unconditional: without these nothing can be stored or verified at all.
    // A blank KEK would mean writing a merchant's credential in the clear.
    required.push('PAYMENTS_KEK', 'PAYMENTS_BROKER_TOKEN_PEPPER', 'APP_BASE_URL');

    // Provider credentials are required only for the providers actually in use.
    //
    // Stripe runs BYO here — the merchant brings their own restricted key, so
    // there is no platform key and no shared webhook secret to demand. Requiring
    // them would force an operator to invent placeholder values just to boot,
    // which trains people to put junk in .env.production. They become required
    // only if a platform key is configured, i.e. someone has opted into Connect.
    if (env.PAYMENTS_STRIPE_PLATFORM_SECRET_KEY !== '') {
      required.push('PAYMENTS_STRIPE_WEBHOOK_SECRET');
    }
    if (env.PAYMENTS_RAZORPAY_PARTNER_KEY_ID !== '') {
      required.push('PAYMENTS_RAZORPAY_PARTNER_KEY_SECRET', 'PAYMENTS_RAZORPAY_WEBHOOK_SECRET');
    }
  }

  const blank = required.filter((key) => !env[key]);

  if (blank.length > 0) {
    throw new Error(
      `Production secrets are missing or empty:\n  ${blank.join('\n  ')}\n` +
      'Set these in .env.production before deploying.',
    );
  }

  // A KEK of the wrong length silently produces a weaker cipher or throws deep
  // inside the first encrypt. Check the shape at boot, where the error can name
  // the variable.
  if (env.PAYMENTS_ENABLED === 'true') {
    const kekBytes = Buffer.from(env.PAYMENTS_KEK, 'base64');
    if (kekBytes.length !== 32) {
      throw new Error(
        `PAYMENTS_KEK must be a base64-encoded 32-byte key (got ${kekBytes.length} bytes). ` +
        'Generate one with: openssl rand -base64 32',
      );
    }
  }


  // GITHUB_PRIVATE_KEY is base64-encoded PEM. Decode at boot and verify the
  // result looks like a real private key — catches the silent-failure mode
  // flagged by AUDIT-065 where an empty / corrupt env value boots cleanly
  // but produces cryptic RSA errors at first use of the GitHub App client.
  const decoded = Buffer.from(env.GITHUB_PRIVATE_KEY, 'base64').toString('utf-8');
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(decoded)) {
    throw new Error(
      'GITHUB_PRIVATE_KEY did not decode to a PEM private key. ' +
      'Verify the env var contains the base64-encoded contents of the ' +
      'GitHub App\'s .pem file (no surrounding quotes, no whitespace).',
    );
  }
}
