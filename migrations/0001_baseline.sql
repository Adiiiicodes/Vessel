-- 0001_baseline.sql — Vessel schema baseline (ADR-0002)
--
-- ONE migration replacing the 60 the engine accumulated. Produced mechanically,
-- not by hand: the 60 originals were applied in order to a scratch Postgres 16,
-- the modules removed in T011-T015a were dropped, and the result was pg_dump'd.
-- So this file is the schema those migrations actually produce, minus what this
-- product no longer has -- not a re-derivation somebody might have got wrong.
--
-- 49 tables -> 30. Dropped, each verified to have ZERO references in the
-- surviving apps/api source before being removed:
--   admin_audit                                        hosted admin CMS (T015a)
--   app_payment_{intents,webhook_events,               letting GENERATED apps take
--                relay_deliveries,dead_letters}        payments (T015)
--   payment_{audit_log,connect_accounts}
--   project_payment_{configs,tokens}
--   {app_,}maintenance_subscriptions                   paid app maintenance (T015)
--   store_{apps,connections,listings,submissions}      App Store / Play publishing (T015)
--   vercel_{projects,installations,deployments}        Vercel deploy integration (T015)
--   billing_webhook_events                             never written to; superseded
--                                                      by payment_webhook_events
--
-- KEPT despite appearing on the removal list, because live code still queries
-- them -- the platform's OWN billing survives; only payments BY generated apps
-- were removed: billing_event_retries, billing_dead_letter_events,
-- payment_webhook_events, user_payment_preferences, dodo_products,
-- gateway_supported_countries.
--
-- Dropped columns: every stripe_* (Stripe was replaced by Dodo before this baseline)
-- and every cf_* (Cashfree, before that). No surviving SQL reads or writes them.
--
-- Deliberate schema changes in this baseline, with the reason each exists:
--   * project_containers.container_id is NULLABLE (T018). Releasing a dead
--     container reference writes NULL here. The earlier NOT NULL -- migration
--     006, never dropped -- made that UPDATE throw, the caller swallowed the
--     error and re-entered the same branch, and the resume path recursed until
--     the stack blew. The column being nullable is load-bearing, not cosmetic.
--   * projects.engine is ('web','mobile','both'), not ('anton','dax','both')
--     (T016). Those were the retired engines' names; they are lanes.
--   * projects.termination_reason accepts 'failed_engine' where it accepted
--     'failed_anton'. The other seven values are unchanged and were read off the
--     live constraint rather than reconstructed -- an earlier draft of this file
--     guessed the list and silently dropped three of them.
--   * project_containers.username and .host are KEPT. The task list called them
--     dead; container.service.ts writes both on every provision (three INSERT
--     sites). Dropping them would break every container claim.
--
-- Regenerate: the exact procedure was recorded under T021.

--
--

--
-- Name: uuid-ossp; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;

--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: apk_builds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.apk_builds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    user_id uuid NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    apk_key text,
    size_bytes bigint,
    error text,
    container_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    CONSTRAINT apk_builds_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'building'::text, 'uploading'::text, 'ready'::text, 'failed'::text])))
);

--
-- Name: billing_dead_letter_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.billing_dead_letter_events (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    provider character varying(20) NOT NULL,
    provider_event_id character varying(255),
    event_type character varying(100) NOT NULL,
    payload jsonb NOT NULL,
    failure_reason text NOT NULL,
    retry_count integer DEFAULT 0 NOT NULL,
    resolved boolean DEFAULT false NOT NULL,
    resolved_at timestamp with time zone,
    resolved_by character varying(100),
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: billing_event_retries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.billing_event_retries (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    provider character varying(20) NOT NULL,
    provider_event_id character varying(255) NOT NULL,
    event_type character varying(100) NOT NULL,
    payload jsonb NOT NULL,
    attempt integer DEFAULT 1 NOT NULL,
    not_before timestamp with time zone NOT NULL,
    last_error text,
    locked_at timestamp with time zone,
    locked_by character varying(100),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: dodo_products; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dodo_products (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    environment character varying(10) NOT NULL,
    kind character varying(20) NOT NULL,
    plan_code character varying(20),
    billing_period character varying(10),
    credits integer,
    rate_tier character varying(10),
    dodo_product_id character varying(100) NOT NULL,
    price_cents integer NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: figma_connections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.figma_connections (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    figma_user_id text,
    figma_handle text,
    access_token_encrypted text NOT NULL,
    refresh_token_encrypted text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    scopes text DEFAULT 'file_content:read'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: gateway_supported_countries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gateway_supported_countries (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    country_code character varying(2) NOT NULL,
    country_name character varying(100) NOT NULL,
    gateway character varying(20) NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: generation_attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.generation_attachments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    storage_key text NOT NULL,
    content_type text NOT NULL,
    bytes integer NOT NULL,
    project_id uuid,
    generation_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    attached_at timestamp with time zone
);

--
-- Name: generation_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.generation_events (
    id bigint NOT NULL,
    project_id uuid NOT NULL,
    generation_id uuid,
    seq integer NOT NULL,
    event_name text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    record text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: generation_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.generation_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: generation_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.generation_events_id_seq OWNED BY public.generation_events.id;

--
-- Name: github_installations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.github_installations (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    installation_id bigint NOT NULL,
    github_username text NOT NULL,
    github_email text,
    account_type text DEFAULT 'user'::text NOT NULL,
    permissions jsonb,
    repository_selection text DEFAULT 'all'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    user_access_token_encrypted text,
    installed_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: github_repositories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.github_repositories (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    installation_id uuid NOT NULL,
    user_id uuid NOT NULL,
    github_repo_id bigint NOT NULL,
    repo_name text NOT NULL,
    repo_full_name text NOT NULL,
    is_private boolean DEFAULT true NOT NULL,
    project_id uuid,
    default_branch text DEFAULT 'main'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: ledger_transactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ledger_transactions (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    wallet_id uuid,
    subscription_id uuid,
    amount_credits integer NOT NULL,
    direction character varying(10) NOT NULL,
    transaction_type character varying(50) NOT NULL,
    credit_source character varying(20) NOT NULL,
    payg_multiplier_applied numeric(4,2) DEFAULT 1.0 NOT NULL,
    reference_type character varying(50),
    reference_id uuid,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: llm_call_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.llm_call_events (
    id bigint NOT NULL,
    generation_id text NOT NULL,
    project_id text,
    user_id text,
    is_refinement boolean DEFAULT false NOT NULL,
    call_index integer NOT NULL,
    agent text,
    provider text,
    model text NOT NULL,
    input_tokens integer DEFAULT 0 NOT NULL,
    cached_input_tokens integer DEFAULT 0 NOT NULL,
    cache_creation_tokens integer DEFAULT 0 NOT NULL,
    prompt_tokens integer DEFAULT 0 NOT NULL,
    completion_tokens integer DEFAULT 0 NOT NULL,
    total_tokens integer DEFAULT 0 NOT NULL,
    cost_usd numeric(14,6) DEFAULT 0 NOT NULL,
    latency_ms integer,
    finish_reason text,
    is_fallback boolean DEFAULT false NOT NULL,
    call_ts timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    stage text,
    units integer,
    provider_gen_id text,
    provider_name text,
    served_model text,
    cost_source text
);

--
-- Name: llm_call_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.llm_call_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

--
-- Name: llm_call_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.llm_call_events_id_seq OWNED BY public.llm_call_events.id;

--
-- Name: monthly_overflow_charges; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.monthly_overflow_charges (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    subscription_id uuid NOT NULL,
    billing_period_start timestamp with time zone NOT NULL,
    billing_period_end timestamp with time zone NOT NULL,
    total_payg_credits integer DEFAULT 0 NOT NULL,
    payg_dollar_rate_cents integer NOT NULL,
    total_amount_cents integer DEFAULT 0 NOT NULL,
    status character varying(20) DEFAULT 'pending'::character varying NOT NULL,
    provider character varying(20) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    dodo_payment_id character varying(100)
);

--
-- Name: partial_gen_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.partial_gen_sessions (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    project_id uuid NOT NULL,
    source_repo_full_name text,
    source_branch text,
    base_commit_sha text,
    status text DEFAULT 'created'::text NOT NULL,
    analysis_result jsonb,
    understanding_overrides jsonb,
    gap_target jsonb,
    questions jsonb,
    answers jsonb,
    confirmed_spec jsonb,
    delivery jsonb,
    error jsonb,
    generation_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    converged_spec_summary jsonb,
    mode text DEFAULT 'extend'::text NOT NULL,
    user_prompt text,
    conversion_spec jsonb
);

--
-- Name: payment_webhook_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payment_webhook_events (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    provider character varying(20) NOT NULL,
    provider_event_id character varying(255) NOT NULL,
    event_type character varying(100) NOT NULL,
    payload jsonb NOT NULL,
    processing_status character varying(20) DEFAULT 'pending'::character varying NOT NULL,
    processed_at timestamp with time zone,
    retry_count integer DEFAULT 0 NOT NULL,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: plan_credit_tiers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.plan_credit_tiers (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    plan_code character varying(20) NOT NULL,
    credits integer NOT NULL,
    monthly_cents integer NOT NULL,
    annual_cents integer NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    monthly_price_inr_paise integer,
    annual_price_inr_paise integer
);

--
-- Name: plans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.plans (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    code character varying(20) NOT NULL,
    name character varying(100) NOT NULL,
    monthly_price_usd integer DEFAULT 0 NOT NULL,
    annual_monthly_price_usd integer DEFAULT 0 NOT NULL,
    monthly_credits integer DEFAULT 0 NOT NULL,
    topup_rate_tier character varying(20) DEFAULT 'high'::character varying NOT NULL,
    payg_multiplier numeric(4,2) DEFAULT 1.0 NOT NULL,
    payg_dollar_rate_cents integer DEFAULT 0 NOT NULL,
    supports_mobile boolean DEFAULT false NOT NULL,
    supports_private_projects boolean DEFAULT false NOT NULL,
    supports_payg boolean DEFAULT false NOT NULL,
    max_domains integer DEFAULT 0 NOT NULL,
    max_team_members integer DEFAULT 1 NOT NULL,
    has_admin_panel boolean DEFAULT false NOT NULL,
    has_advanced_admin_panel boolean DEFAULT false NOT NULL,
    has_rbac boolean DEFAULT false NOT NULL,
    has_advanced_analytics boolean DEFAULT false NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    monthly_price_inr integer DEFAULT 0 NOT NULL,
    annual_price_inr integer DEFAULT 0 NOT NULL,
    razorpay_plan_monthly_id character varying(100),
    razorpay_plan_annual_id character varying(100),
    has_3d boolean DEFAULT false NOT NULL,
    credit_rollover_months integer DEFAULT 0 NOT NULL,
    has_store_publishing boolean DEFAULT false NOT NULL
);

--
-- Name: port_allocations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.port_allocations (
    port integer NOT NULL,
    port_kind text NOT NULL,
    allocated_to text NOT NULL,
    allocated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT port_allocations_port_kind_check CHECK ((port_kind = ANY (ARRAY['preview'::text, 'backend'::text])))
);

--
-- Name: project_containers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_containers (
    project_id uuid NOT NULL,
    container_id text,
    preview_port integer,
    host text DEFAULT '10.1.0.1'::text NOT NULL,
    username text DEFAULT 'root'::text NOT NULL,
    status text DEFAULT 'provisioning'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_active_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid,
    image_id text,
    last_started_at timestamp with time zone,
    last_stopped_at timestamp with time zone,
    backend_port integer,
    CONSTRAINT project_containers_status_check CHECK ((status = ANY (ARRAY['provisioning'::text, 'running'::text, 'stopped'::text, 'resuming'::text, 'failed'::text, 'destroyed'::text])))
);

--
-- Name: project_messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    role text NOT NULL,
    content text NOT NULL,
    stream_events jsonb DEFAULT '[]'::jsonb NOT NULL,
    generation_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    attachments jsonb,
    CONSTRAINT project_messages_role_check CHECK ((role = ANY (ARRAY['user'::text, 'assistant'::text, 'system'::text])))
);

--
-- Name: projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.projects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    title text NOT NULL,
    summary text,
    status text NOT NULL,
    termination_reason text,
    is_starred boolean DEFAULT false NOT NULL,
    refinement_count integer DEFAULT 0 NOT NULL,
    artifact_url text,
    last_activity_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    engine text,
    astra_session_id text,
    platform text,
    astra_sessions jsonb DEFAULT '{}'::jsonb NOT NULL,
    astra_session_meta jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT projects_engine_check CHECK (((engine IS NULL) OR (engine = ANY (ARRAY['web'::text, 'mobile'::text, 'both'::text])))),
    CONSTRAINT projects_platform_check CHECK (((platform IS NULL) OR (platform = ANY (ARRAY['web'::text, 'mobile'::text])))),
    CONSTRAINT projects_status_check CHECK ((status = ANY (ARRAY['generating'::text, 'ready'::text, 'ready_with_warnings'::text, 'failed'::text]))),
    CONSTRAINT projects_termination_reason_check CHECK (((termination_reason IS NULL) OR (termination_reason = ANY (ARRAY['completed'::text, 'completed_no_preview'::text, 'aborted_by_user'::text, 'client_disconnect'::text, 'failed_engine'::text, 'failed_pipeline'::text, 'timed_out'::text, 'workspace_not_bootable_generation_failed'::text]))))
);

--
-- Name: sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    refresh_token_hash character varying(64) NOT NULL,
    user_agent text,
    ip_address inet,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.subscriptions (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    plan_id uuid NOT NULL,
    billing_mode character varying(20) NOT NULL,
    provider character varying(20) NOT NULL,
    status character varying(20) DEFAULT 'pending'::character varying NOT NULL,
    current_period_start timestamp with time zone DEFAULT now() NOT NULL,
    current_period_end timestamp with time zone DEFAULT now() NOT NULL,
    payg_enabled boolean DEFAULT false NOT NULL,
    payg_monthly_cap_cents integer DEFAULT 0 NOT NULL,
    cancel_at_period_end boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    rzp_subscription_id character varying(100),
    rzp_customer_id character varying(100),
    rzp_payment_link_id character varying(100),
    plan_change_rzp_sub_id character varying(100),
    plan_change_stripe_session_id character varying(100),
    plan_change_plan_code character varying(50),
    plan_change_billing_period character varying(20),
    dodo_subscription_id character varying(100),
    dodo_customer_id character varying(100),
    dodo_checkout_session_id character varying(100),
    dodo_payg_subscription_id character varying(100),
    dodo_payg_mandate_cap_cents integer,
    credit_tier_credits integer
);

--
-- Name: topup_purchases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.topup_purchases (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    credits_purchased integer NOT NULL,
    amount_paid_cents integer NOT NULL,
    rate_per_credit_cents integer NOT NULL,
    provider character varying(20) NOT NULL,
    status character varying(20) DEFAULT 'pending'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    payment_url text,
    refunded_credits integer DEFAULT 0 NOT NULL,
    refunded_at timestamp with time zone,
    rzp_payment_link_id character varying(100),
    dodo_checkout_session_id character varying(100),
    dodo_payment_id character varying(100)
);

--
-- Name: usage_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.usage_events (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    app_id uuid,
    project_id uuid,
    action_type character varying(50) NOT NULL,
    revision_number integer,
    base_credits integer NOT NULL,
    payg_multiplier_applied numeric(4,2) DEFAULT 1.0 NOT NULL,
    credits_charged integer NOT NULL,
    billed_via character varying(20) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    llm_main_cost_cents integer,
    llm_summary_cost_cents integer,
    llm_classifier_cost_cents integer,
    tokens_in integer,
    tokens_out integer,
    estimate_cents integer,
    estimate_source character varying(20),
    cost_derived_credits integer,
    action_table_credits integer,
    generation_id uuid
);

--
-- Name: user_payment_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_payment_preferences (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    country_code character varying(2) NOT NULL,
    payment_gateway character varying(20) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    rzp_customer_id character varying(100),
    dodo_customer_id character varying(100)
);

--
-- Name: user_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_preferences (
    user_id uuid NOT NULL,
    theme character varying(20) DEFAULT 'dark'::character varying NOT NULL,
    email_notifications boolean DEFAULT true NOT NULL,
    marketing_emails boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    location_enabled boolean DEFAULT false NOT NULL,
    help_improve boolean DEFAULT true NOT NULL
);

--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    email character varying(255) NOT NULL,
    password_hash character varying(255),
    name character varying(100) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider character varying(50) DEFAULT 'email'::character varying NOT NULL,
    provider_id character varying(255),
    handle character varying(50) NOT NULL,
    bio character varying(200),
    phone character varying(20),
    email_verified boolean DEFAULT false NOT NULL,
    email_verified_at timestamp with time zone
);

--
-- Name: wallets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.wallets (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    monthly_credits_remaining integer DEFAULT 0 NOT NULL,
    topup_credits_remaining integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    frozen boolean DEFAULT false NOT NULL,
    rollover_credits_remaining integer DEFAULT 0 NOT NULL,
    rollover_expires_at timestamp with time zone
);

--
-- Name: warm_containers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.warm_containers (
    container_id text NOT NULL,
    preview_port integer NOT NULL,
    backend_port integer NOT NULL,
    image_id text NOT NULL,
    host text DEFAULT 'localhost'::text NOT NULL,
    status text DEFAULT 'building'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_health_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT warm_containers_status_check CHECK ((status = ANY (ARRAY['building'::text, 'available'::text, 'claimed'::text, 'reaping'::text])))
);

--
-- Name: generation_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.generation_events ALTER COLUMN id SET DEFAULT nextval('public.generation_events_id_seq'::regclass);

--
-- Name: llm_call_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.llm_call_events ALTER COLUMN id SET DEFAULT nextval('public.llm_call_events_id_seq'::regclass);

--
-- Name: apk_builds apk_builds_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.apk_builds
    ADD CONSTRAINT apk_builds_pkey PRIMARY KEY (id);

--
-- Name: billing_dead_letter_events billing_dead_letter_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billing_dead_letter_events
    ADD CONSTRAINT billing_dead_letter_events_pkey PRIMARY KEY (id);

--
-- Name: billing_event_retries billing_event_retries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.billing_event_retries
    ADD CONSTRAINT billing_event_retries_pkey PRIMARY KEY (id);

--
-- Name: dodo_products dodo_products_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dodo_products
    ADD CONSTRAINT dodo_products_pkey PRIMARY KEY (id);

--
-- Name: figma_connections figma_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.figma_connections
    ADD CONSTRAINT figma_connections_pkey PRIMARY KEY (id);

--
-- Name: figma_connections figma_connections_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.figma_connections
    ADD CONSTRAINT figma_connections_user_id_key UNIQUE (user_id);

--
-- Name: gateway_supported_countries gateway_supported_countries_country_code_gateway_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gateway_supported_countries
    ADD CONSTRAINT gateway_supported_countries_country_code_gateway_key UNIQUE (country_code, gateway);

--
-- Name: gateway_supported_countries gateway_supported_countries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gateway_supported_countries
    ADD CONSTRAINT gateway_supported_countries_pkey PRIMARY KEY (id);

--
-- Name: generation_attachments generation_attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.generation_attachments
    ADD CONSTRAINT generation_attachments_pkey PRIMARY KEY (id);

--
-- Name: generation_events generation_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.generation_events
    ADD CONSTRAINT generation_events_pkey PRIMARY KEY (id);

--
-- Name: github_installations github_installations_installation_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.github_installations
    ADD CONSTRAINT github_installations_installation_id_key UNIQUE (installation_id);

--
-- Name: github_installations github_installations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.github_installations
    ADD CONSTRAINT github_installations_pkey PRIMARY KEY (id);

--
-- Name: github_repositories github_repositories_installation_id_github_repo_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.github_repositories
    ADD CONSTRAINT github_repositories_installation_id_github_repo_id_key UNIQUE (installation_id, github_repo_id);

--
-- Name: github_repositories github_repositories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.github_repositories
    ADD CONSTRAINT github_repositories_pkey PRIMARY KEY (id);

--
-- Name: ledger_transactions ledger_transactions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_pkey PRIMARY KEY (id);

--
-- Name: llm_call_events llm_call_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.llm_call_events
    ADD CONSTRAINT llm_call_events_pkey PRIMARY KEY (id);

--
-- Name: monthly_overflow_charges monthly_overflow_charges_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monthly_overflow_charges
    ADD CONSTRAINT monthly_overflow_charges_pkey PRIMARY KEY (id);

--
-- Name: partial_gen_sessions partial_gen_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.partial_gen_sessions
    ADD CONSTRAINT partial_gen_sessions_pkey PRIMARY KEY (id);

--
-- Name: payment_webhook_events payment_webhook_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_webhook_events
    ADD CONSTRAINT payment_webhook_events_pkey PRIMARY KEY (id);

--
-- Name: payment_webhook_events payment_webhook_events_provider_provider_event_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payment_webhook_events
    ADD CONSTRAINT payment_webhook_events_provider_provider_event_id_key UNIQUE (provider, provider_event_id);

--
-- Name: plan_credit_tiers plan_credit_tiers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_credit_tiers
    ADD CONSTRAINT plan_credit_tiers_pkey PRIMARY KEY (id);

--
-- Name: plan_credit_tiers plan_credit_tiers_plan_code_credits_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_credit_tiers
    ADD CONSTRAINT plan_credit_tiers_plan_code_credits_key UNIQUE (plan_code, credits);

--
-- Name: plans plans_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plans
    ADD CONSTRAINT plans_code_key UNIQUE (code);

--
-- Name: plans plans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plans
    ADD CONSTRAINT plans_pkey PRIMARY KEY (id);

--
-- Name: port_allocations port_allocations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.port_allocations
    ADD CONSTRAINT port_allocations_pkey PRIMARY KEY (port);

--
-- Name: project_containers project_containers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_containers
    ADD CONSTRAINT project_containers_pkey PRIMARY KEY (project_id);

--
-- Name: project_messages project_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_messages
    ADD CONSTRAINT project_messages_pkey PRIMARY KEY (id);

--
-- Name: projects projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);

--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

--
-- Name: subscriptions subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_pkey PRIMARY KEY (id);

--
-- Name: topup_purchases topup_purchases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.topup_purchases
    ADD CONSTRAINT topup_purchases_pkey PRIMARY KEY (id);

--
-- Name: usage_events usage_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.usage_events
    ADD CONSTRAINT usage_events_pkey PRIMARY KEY (id);

--
-- Name: user_payment_preferences user_payment_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_payment_preferences
    ADD CONSTRAINT user_payment_preferences_pkey PRIMARY KEY (id);

--
-- Name: user_payment_preferences user_payment_preferences_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_payment_preferences
    ADD CONSTRAINT user_payment_preferences_user_id_key UNIQUE (user_id);

--
-- Name: user_preferences user_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_preferences
    ADD CONSTRAINT user_preferences_pkey PRIMARY KEY (user_id);

--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);

--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

--
-- Name: wallets wallets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallets
    ADD CONSTRAINT wallets_pkey PRIMARY KEY (id);

--
-- Name: wallets wallets_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallets
    ADD CONSTRAINT wallets_user_id_key UNIQUE (user_id);

--
-- Name: warm_containers warm_containers_backend_port_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.warm_containers
    ADD CONSTRAINT warm_containers_backend_port_key UNIQUE (backend_port);

--
-- Name: warm_containers warm_containers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.warm_containers
    ADD CONSTRAINT warm_containers_pkey PRIMARY KEY (container_id);

--
-- Name: warm_containers warm_containers_preview_port_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.warm_containers
    ADD CONSTRAINT warm_containers_preview_port_key UNIQUE (preview_port);

--
-- Name: idx_apk_builds_project_recent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_apk_builds_project_recent ON public.apk_builds USING btree (project_id, created_at DESC);

--
-- Name: idx_billing_event_retries_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_billing_event_retries_due ON public.billing_event_retries USING btree (not_before, locked_at);

--
-- Name: idx_billing_event_retries_unique_event; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_billing_event_retries_unique_event ON public.billing_event_retries USING btree (provider, provider_event_id, attempt);

--
-- Name: idx_dead_letter_resolved; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dead_letter_resolved ON public.billing_dead_letter_events USING btree (resolved);

--
-- Name: idx_dodo_products_addon; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_dodo_products_addon ON public.dodo_products USING btree (environment, billing_period) WHERE (((kind)::text = 'addon'::text) AND is_active);

--
-- Name: idx_dodo_products_singleton; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_dodo_products_singleton ON public.dodo_products USING btree (environment, kind) WHERE (((kind)::text = ANY ((ARRAY['payg_mandate'::character varying, 'maintenance'::character varying])::text[])) AND is_active);

--
-- Name: idx_dodo_products_subscription; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_dodo_products_subscription ON public.dodo_products USING btree (environment, plan_code, billing_period, credits) WHERE (((kind)::text = 'subscription'::text) AND is_active);

--
-- Name: idx_dodo_products_topup; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_dodo_products_topup ON public.dodo_products USING btree (environment, credits, rate_tier) WHERE (((kind)::text = 'topup'::text) AND is_active);

--
-- Name: idx_figma_connections_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_figma_connections_user_id ON public.figma_connections USING btree (user_id);

--
-- Name: idx_gateway_country_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gateway_country_code ON public.gateway_supported_countries USING btree (country_code);

--
-- Name: idx_generation_attachments_orphan_gc; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_generation_attachments_orphan_gc ON public.generation_attachments USING btree (created_at) WHERE (generation_id IS NULL);

--
-- Name: idx_generation_attachments_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_generation_attachments_user_id ON public.generation_attachments USING btree (user_id);

--
-- Name: idx_generation_events_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_generation_events_created_at ON public.generation_events USING btree (created_at);

--
-- Name: idx_generation_events_generation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_generation_events_generation ON public.generation_events USING btree (generation_id, seq) WHERE (generation_id IS NOT NULL);

--
-- Name: idx_generation_events_project_seq; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_generation_events_project_seq ON public.generation_events USING btree (project_id, seq);

--
-- Name: idx_github_installations_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_github_installations_status ON public.github_installations USING btree (status);

--
-- Name: idx_github_installations_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_github_installations_user_id ON public.github_installations USING btree (user_id);

--
-- Name: idx_github_repositories_installation_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_github_repositories_installation_id ON public.github_repositories USING btree (installation_id);

--
-- Name: idx_github_repositories_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_github_repositories_project_id ON public.github_repositories USING btree (project_id);

--
-- Name: idx_github_repositories_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_github_repositories_user_id ON public.github_repositories USING btree (user_id);

--
-- Name: idx_ledger_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ledger_created_at ON public.ledger_transactions USING btree (created_at DESC);

--
-- Name: idx_ledger_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ledger_type ON public.ledger_transactions USING btree (transaction_type);

--
-- Name: idx_ledger_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ledger_user_id ON public.ledger_transactions USING btree (user_id);

--
-- Name: idx_ledger_user_type_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ledger_user_type_created ON public.ledger_transactions USING btree (user_id, transaction_type, created_at);

--
-- Name: idx_llm_call_events_generation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_llm_call_events_generation ON public.llm_call_events USING btree (generation_id);

--
-- Name: idx_llm_call_events_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_llm_call_events_model ON public.llm_call_events USING btree (model);

--
-- Name: idx_llm_call_events_project_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_llm_call_events_project_created ON public.llm_call_events USING btree (project_id, created_at DESC) WHERE (project_id IS NOT NULL);

--
-- Name: idx_llm_call_events_provider_gen; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_llm_call_events_provider_gen ON public.llm_call_events USING btree (generation_id, provider_gen_id) WHERE (provider_gen_id IS NOT NULL);

--
-- Name: idx_llm_call_events_stage; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_llm_call_events_stage ON public.llm_call_events USING btree (generation_id, stage) WHERE (stage IS NOT NULL);

--
-- Name: idx_llm_call_events_user_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_llm_call_events_user_created ON public.llm_call_events USING btree (user_id, created_at DESC) WHERE (user_id IS NOT NULL);

--
-- Name: idx_messages_generation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_generation ON public.project_messages USING btree (generation_id) WHERE (generation_id IS NOT NULL);

--
-- Name: idx_messages_project_order; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_messages_project_order ON public.project_messages USING btree (project_id, created_at);

--
-- Name: idx_one_active_apk_build_per_project; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_one_active_apk_build_per_project ON public.apk_builds USING btree (project_id) WHERE (status = ANY (ARRAY['queued'::text, 'building'::text, 'uploading'::text]));

--
-- Name: idx_one_live_container_per_project; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_one_live_container_per_project ON public.project_containers USING btree (project_id) WHERE (status <> ALL (ARRAY['destroyed'::text, 'failed'::text]));

--
-- Name: idx_overflow_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_overflow_status ON public.monthly_overflow_charges USING btree (status);

--
-- Name: idx_overflow_subscription_period; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_overflow_subscription_period ON public.monthly_overflow_charges USING btree (subscription_id, billing_period_end);

--
-- Name: idx_overflow_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_overflow_user_id ON public.monthly_overflow_charges USING btree (user_id);

--
-- Name: idx_partial_gen_sessions_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_partial_gen_sessions_project_id ON public.partial_gen_sessions USING btree (project_id);

--
-- Name: idx_partial_gen_sessions_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_partial_gen_sessions_status ON public.partial_gen_sessions USING btree (status);

--
-- Name: idx_partial_gen_sessions_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_partial_gen_sessions_user_id ON public.partial_gen_sessions USING btree (user_id);

--
-- Name: idx_plan_credit_tiers_plan_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_plan_credit_tiers_plan_code ON public.plan_credit_tiers USING btree (plan_code);

--
-- Name: idx_port_allocations_kind; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_port_allocations_kind ON public.port_allocations USING btree (port_kind);

--
-- Name: idx_project_containers_last_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_containers_last_active ON public.project_containers USING btree (last_active_at);

--
-- Name: idx_project_containers_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_containers_status ON public.project_containers USING btree (status);

--
-- Name: idx_project_containers_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_containers_user_id ON public.project_containers USING btree (user_id);

--
-- Name: idx_projects_inflight; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_inflight ON public.projects USING btree (status, created_at) WHERE (status = 'generating'::text);

--
-- Name: idx_projects_user_activity; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_user_activity ON public.projects USING btree (user_id, last_activity_at DESC);

--
-- Name: idx_projects_user_starred; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_user_starred ON public.projects USING btree (user_id, is_starred, last_activity_at DESC) WHERE (is_starred = true);

--
-- Name: idx_sessions_expires_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_expires_at ON public.sessions USING btree (expires_at);

--
-- Name: idx_sessions_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_user_id ON public.sessions USING btree (user_id);

--
-- Name: idx_subscriptions_billing_mode_status_period_end; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_subscriptions_billing_mode_status_period_end ON public.subscriptions USING btree (billing_mode, status, current_period_end);

--
-- Name: idx_subscriptions_dodo_subscription_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_subscriptions_dodo_subscription_id ON public.subscriptions USING btree (dodo_subscription_id) WHERE (dodo_subscription_id IS NOT NULL);

--
-- Name: idx_subscriptions_rzp_subscription_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_subscriptions_rzp_subscription_id ON public.subscriptions USING btree (rzp_subscription_id) WHERE (rzp_subscription_id IS NOT NULL);

--
-- Name: idx_subscriptions_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_subscriptions_status ON public.subscriptions USING btree (status);

--
-- Name: idx_subscriptions_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_subscriptions_user_id ON public.subscriptions USING btree (user_id);

--
-- Name: idx_subscriptions_user_id_active_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_subscriptions_user_id_active_unique ON public.subscriptions USING btree (user_id) WHERE ((status)::text = ANY ((ARRAY['active'::character varying, 'past_due'::character varying, 'pending'::character varying])::text[]));

--
-- Name: idx_topup_dodo_checkout_session_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_topup_dodo_checkout_session_id ON public.topup_purchases USING btree (dodo_checkout_session_id) WHERE (dodo_checkout_session_id IS NOT NULL);

--
-- Name: idx_topup_rzp_payment_link_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_topup_rzp_payment_link_id ON public.topup_purchases USING btree (rzp_payment_link_id) WHERE (rzp_payment_link_id IS NOT NULL);

--
-- Name: idx_topup_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_topup_user_id ON public.topup_purchases USING btree (user_id);

--
-- Name: idx_usage_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_usage_created_at ON public.usage_events USING btree (created_at DESC);

--
-- Name: idx_usage_events_generation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_usage_events_generation ON public.usage_events USING btree (generation_id) WHERE (generation_id IS NOT NULL);

--
-- Name: idx_usage_events_project_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_usage_events_project_created ON public.usage_events USING btree (project_id, created_at DESC) WHERE (project_id IS NOT NULL);

--
-- Name: idx_usage_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_usage_user_id ON public.usage_events USING btree (user_id);

--
-- Name: idx_users_email_lower; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_email_lower ON public.users USING btree (lower((email)::text));

--
-- Name: idx_users_handle; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_users_handle ON public.users USING btree (handle);

--
-- Name: idx_users_provider_provider_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_users_provider_provider_id ON public.users USING btree (provider, provider_id) WHERE (provider_id IS NOT NULL);

--
-- Name: idx_wallets_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_wallets_user_id ON public.wallets USING btree (user_id);

--
-- Name: idx_warm_containers_last_health; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_warm_containers_last_health ON public.warm_containers USING btree (last_health_at);

--
-- Name: idx_warm_containers_status_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_warm_containers_status_created ON public.warm_containers USING btree (status, created_at);

--
-- Name: idx_webhook_events_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_webhook_events_created ON public.payment_webhook_events USING btree (created_at DESC);

--
-- Name: idx_webhook_events_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_webhook_events_status ON public.payment_webhook_events USING btree (processing_status);

--
-- Name: idx_webhook_status_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_webhook_status_created ON public.payment_webhook_events USING btree (processing_status, created_at);

--
-- Name: uq_llm_call_events_gen_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_llm_call_events_gen_idx ON public.llm_call_events USING btree (generation_id, call_index);

--
-- Name: projects trg_projects_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_projects_updated_at BEFORE UPDATE ON public.projects FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: figma_connections update_figma_connections_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_figma_connections_updated_at BEFORE UPDATE ON public.figma_connections FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: github_installations update_github_installations_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_github_installations_updated_at BEFORE UPDATE ON public.github_installations FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: monthly_overflow_charges update_overflow_charges_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_overflow_charges_updated_at BEFORE UPDATE ON public.monthly_overflow_charges FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: partial_gen_sessions update_partial_gen_sessions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_partial_gen_sessions_updated_at BEFORE UPDATE ON public.partial_gen_sessions FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: user_payment_preferences update_payment_prefs_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_payment_prefs_updated_at BEFORE UPDATE ON public.user_payment_preferences FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: subscriptions update_subscriptions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_subscriptions_updated_at BEFORE UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: users update_users_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: wallets update_wallets_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_wallets_updated_at BEFORE UPDATE ON public.wallets FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: apk_builds apk_builds_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.apk_builds
    ADD CONSTRAINT apk_builds_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- Name: apk_builds apk_builds_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.apk_builds
    ADD CONSTRAINT apk_builds_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: figma_connections figma_connections_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.figma_connections
    ADD CONSTRAINT figma_connections_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: project_containers fk_container_project; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_containers
    ADD CONSTRAINT fk_container_project FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- Name: generation_attachments generation_attachments_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.generation_attachments
    ADD CONSTRAINT generation_attachments_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;

--
-- Name: generation_attachments generation_attachments_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.generation_attachments
    ADD CONSTRAINT generation_attachments_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: generation_events generation_events_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.generation_events
    ADD CONSTRAINT generation_events_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- Name: github_installations github_installations_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.github_installations
    ADD CONSTRAINT github_installations_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: github_repositories github_repositories_installation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.github_repositories
    ADD CONSTRAINT github_repositories_installation_id_fkey FOREIGN KEY (installation_id) REFERENCES public.github_installations(id) ON DELETE CASCADE;

--
-- Name: github_repositories github_repositories_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.github_repositories
    ADD CONSTRAINT github_repositories_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: ledger_transactions ledger_transactions_subscription_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id);

--
-- Name: ledger_transactions ledger_transactions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: ledger_transactions ledger_transactions_wallet_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ledger_transactions
    ADD CONSTRAINT ledger_transactions_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES public.wallets(id);

--
-- Name: monthly_overflow_charges monthly_overflow_charges_subscription_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monthly_overflow_charges
    ADD CONSTRAINT monthly_overflow_charges_subscription_id_fkey FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id);

--
-- Name: monthly_overflow_charges monthly_overflow_charges_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.monthly_overflow_charges
    ADD CONSTRAINT monthly_overflow_charges_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: partial_gen_sessions partial_gen_sessions_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.partial_gen_sessions
    ADD CONSTRAINT partial_gen_sessions_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- Name: partial_gen_sessions partial_gen_sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.partial_gen_sessions
    ADD CONSTRAINT partial_gen_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: plan_credit_tiers plan_credit_tiers_plan_code_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.plan_credit_tiers
    ADD CONSTRAINT plan_credit_tiers_plan_code_fkey FOREIGN KEY (plan_code) REFERENCES public.plans(code);

--
-- Name: project_messages project_messages_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_messages
    ADD CONSTRAINT project_messages_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- Name: projects projects_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: sessions sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: subscriptions subscriptions_plan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.plans(id);

--
-- Name: subscriptions subscriptions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.subscriptions
    ADD CONSTRAINT subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: topup_purchases topup_purchases_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.topup_purchases
    ADD CONSTRAINT topup_purchases_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: usage_events usage_events_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.usage_events
    ADD CONSTRAINT usage_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

--
-- Name: user_payment_preferences user_payment_preferences_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_payment_preferences
    ADD CONSTRAINT user_payment_preferences_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: user_preferences user_preferences_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_preferences
    ADD CONSTRAINT user_preferences_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
-- Name: wallets wallets_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.wallets
    ADD CONSTRAINT wallets_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

--
--
