import { describe, it, expect } from 'vitest';
import {
  buildOpencodeConfig,
  buildOpencodeConfigContent,
  modelForAgent,
} from './opencode-config.js';

describe('buildOpencodeConfig (sealed harness config)', () => {
  const cfg = buildOpencodeConfig({
    model: 'openrouter/deepseek/deepseek-v4-pro',
    smallModel: 'openrouter/deepseek/deepseek-v4-flash',
  });

  it('sets the explicit model + small_model (no silent fallback)', () => {
    expect(cfg['model']).toBe('openrouter/deepseek/deepseek-v4-pro');
    expect(cfg['small_model']).toBe('openrouter/deepseek/deepseek-v4-flash');
  });

  it('disables the opencode/Zen provider + other providers', () => {
    expect(cfg['disabled_providers']).toContain('opencode');
    expect(cfg['disabled_providers']).toContain('anthropic');
  });

  it('sets per-model limit.context + limit.output so the config validates + auto-compaction fires', () => {
    const provider = cfg['provider'] as {
      openrouter: { models: Record<string, { limit: { context: number; output: number } }> };
    };
    const models = provider.openrouter.models;
    // context is SINGULAR by design; output is REQUIRED alongside it — the harness
    // config schema rejects a limit with context-but-no-output at boot (ConfigInvalidError).
    expect(models['deepseek/deepseek-v4-pro']!.limit.context).toBeGreaterThan(0);
    expect(models['deepseek/deepseek-v4-pro']!.limit.output).toBeGreaterThan(0);
    expect(models['deepseek/deepseek-v4-flash']!.limit.context).toBeGreaterThan(0);
    expect(models['deepseek/deepseek-v4-flash']!.limit.output).toBeGreaterThan(0);
  });

  it('sets per-model cost (USD/1M tokens) so the harness reports real spend, not $0', () => {
    const provider = cfg['provider'] as {
      openrouter: { models: Record<string, { cost?: { input: number; output: number; cache_read: number } }> };
    };
    const cost = provider.openrouter.models['deepseek/deepseek-v4-pro']!.cost;
    expect(cost).toBeDefined();
    expect(cost!.input).toBeGreaterThan(0);
    expect(cost!.output).toBeGreaterThan(0);
    expect(cost!.cache_read).toBeGreaterThanOrEqual(0);
  });

  it('pins the openrouter provider baseURL (api string) + npm package so it works with models.dev sealed off', () => {
    const provider = cfg['provider'] as {
      openrouter: { api?: string; npm?: string };
    };
    // V1 config: api is the plain baseURL string, npm is the SDK package. Without
    // the baseURL the SDK builds "undefined/chat/completions" and every gen dies.
    expect(provider.openrouter.api).toMatch(/^https:\/\/openrouter\.ai\/api\/v1$/);
    expect(provider.openrouter.npm).toBe('@openrouter/ai-sdk-provider');
  });

  // REGRESSION (2026-08-03). `order:['deepseek']` + `allow_fallbacks:true` was a
  // no-op: the first-party DeepSeek provider is excluded at ACCOUNT level, and
  // with fallbacks on OpenRouter silently drops the filtered entry and routes
  // anywhere. Live probes landed on Novita ($1.168/M prompt vs DeepSeek's
  // $0.435/M, and 27× worse on cache reads), and a $2.02 generation reconciles
  // against GMICloud at full rate. The pin has to name a provider that can
  // actually serve, and fallbacks have to be OFF or the pin means nothing.
  it('pins deepseek models to deepseek→streamlake with fallbacks OFF', () => {
    const provider = cfg['provider'] as {
      openrouter: { models: Record<string, { options?: { provider?: Record<string, unknown> } }> };
    };
    for (const slug of ['deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-flash']) {
      const prefs = provider.openrouter.models[slug]!.options!.provider!;
      // Order is tried in sequence: first-party takes over automatically the
      // moment the account-level exclusion is lifted, with no code change.
      expect(prefs['order']).toEqual(['deepseek', 'streamlake']);
      // OFF is the whole point — with it on, an unroutable first entry is
      // silently skipped and the request lands on an 8-27× more expensive host.
      // Accepted trade-off: both upstreams down ⇒ hard failure, not a silent bill.
      expect(prefs['allow_fallbacks']).toBe(false);
      // Snake_case is deliberate: OpenRouter's provider-preferences API shape.
      expect(Object.keys(prefs)).not.toContain('allowFallbacks');
    }
  });

  it('derives the preferred upstream from each model slug, not a hardcoded vendor', () => {
    const other = buildOpencodeConfig({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      smallModel: 'openrouter/deepseek/deepseek-v4-flash',
      plannerModel: 'openrouter/anthropic/claude-sonnet-4',
    });
    const provider = other['provider'] as {
      openrouter: { models: Record<string, { options?: { provider?: Record<string, unknown> } }> };
    };
    const prefs = provider.openrouter.models['anthropic/claude-sonnet-4']!.options!.provider!;
    expect(prefs['order']).toEqual(['anthropic']);
    // The streamlake secondary is a DEEPSEEK-specific, measured fix. Inventing
    // secondary pins for vendors nobody has priced is how the original bug got
    // written, so a non-deepseek model must not acquire one...
    expect(prefs['order']).not.toContain('streamlake');
    // ...and must keep its fallbacks ON, exactly as it always had them.
    expect(prefs['allow_fallbacks']).toBe(true);
  });

  it('keeps the plan agent on the build model when the planner default is the build model', () => {
    // The shipped VESSEL_AGENT_PLANNER_MODEL default is now the build model, so an
    // accidental plan invocation bills DeepSeek rates against a DeepSeek-tuned
    // spend cap — and the 131k context we register for it is actually true.
    const pure = buildOpencodeConfig({
      model: 'openrouter/deepseek/deepseek-v4-pro',
      smallModel: 'openrouter/deepseek/deepseek-v4-flash',
      plannerModel: 'openrouter/deepseek/deepseek-v4-pro',
    });
    const agent = pure['agent'] as { plan: { model: string } };
    expect(agent.plan.model).toBe('openrouter/deepseek/deepseek-v4-pro');
    const provider = pure['provider'] as { openrouter: { models: Record<string, unknown> } };
    // No premium model gets registered just by having a planner configured.
    expect(Object.keys(provider.openrouter.models).sort()).toEqual([
      'deepseek/deepseek-v4-flash',
      'deepseek/deepseek-v4-pro',
    ]);
  });

  it('locks external_directory to /opt/resources read-only + denies webfetch', () => {
    const perm = cfg['permission'] as { webfetch: string; external_directory: Record<string, string> };
    expect(perm.webfetch).toBe('deny');
    expect(perm.external_directory['*']).toBe('deny');
    expect(perm.external_directory['/opt/resources/*']).toBe('allow');
  });

  // ── The .env read deadlock (2026-08-03, generation 70db5940) ──────────────
  //
  // opencode's agent defaults ask before reading any dotenv file. There is no
  // responder in the container, so `ask` = an unbounded wait: 70db5940 asked to
  // read `app/.env.local`, went silent for 12m06s, and only ended when its
  // container was destroyed. These tests reproduce opencode's OWN resolution
  // (Permission.fromConfig + Permission.evaluate + Wildcard.match, verbatim
  // semantics from Astra/packages/opencode/src/permission/index.ts and
  // packages/core/src/util/wildcard.ts) so they assert the EFFECTIVE decision,
  // not merely that a key is present in the JSON.
  describe('permission resolution against opencode\'s own defaults', () => {
    type Rule = { permission: string; pattern: string; action: string };

    /** Verbatim port of core/util/wildcard.ts `match` (POSIX branch). */
    function wildcard(input: string, pattern: string): boolean {
      const escaped = pattern
        .replaceAll('\\', '/')
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
      return new RegExp('^' + escaped + '$', 's').test(input.replaceAll('\\', '/'));
    }

    /** Verbatim port of opencode's Permission.fromConfig. */
    function fromConfig(permission: Record<string, unknown>): Rule[] {
      const out: Rule[] = [];
      for (const [key, value] of Object.entries(permission)) {
        if (typeof value === 'string') {
          out.push({ permission: key, pattern: '*', action: value });
          continue;
        }
        for (const [pattern, action] of Object.entries(value as Record<string, string>)) {
          out.push({ permission: key, pattern, action });
        }
      }
      return out;
    }

    /** Verbatim port of opencode's Permission.evaluate — LAST match wins. */
    function evaluate(permission: string, pattern: string, ...rulesets: Rule[][]): Rule {
      const flat = rulesets.flat();
      for (let i = flat.length - 1; i >= 0; i--) {
        const r = flat[i]!;
        if (wildcard(permission, r.permission) && wildcard(pattern, r.pattern)) return r;
      }
      // opencode's own fallback when NOTHING matches: ask. Unreachable while the
      // defaults carry `*: allow`, and a deadlock the day they do not.
      return { permission, pattern: '*', action: 'ask' };
    }

    /** opencode's built-in `defaults` (agent/agent.ts), minus the dynamic dirs. */
    const OPENCODE_DEFAULTS = fromConfig({
      '*': 'allow',
      doom_loop: 'ask',
      external_directory: { '*': 'ask' },
      question: 'deny',
      plan_enter: 'deny',
      plan_exit: 'deny',
      read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' },
    });

    const user = fromConfig(cfg['permission'] as Record<string, unknown>);
    // The `build` agent's ruleset, exactly as agent.ts assembles it: defaults,
    // then the agent's own overrides, then the USER config last.
    const build = [
      OPENCODE_DEFAULTS,
      fromConfig({ question: 'allow', plan_enter: 'allow' }),
      user,
    ];

    it('would DEADLOCK on app/.env.local without the user rules (regression anchor)', () => {
      // This is what actually shipped and hung generation 70db5940.
      expect(evaluate('read', 'app/.env.local', OPENCODE_DEFAULTS).action).toBe('ask');
    });

    it('allows reading .env.local — the file the platform itself writes', () => {
      expect(evaluate('read', '.env.local', ...build).action).toBe('allow');
      expect(evaluate('read', 'app/.env.local', ...build).action).toBe('allow');
      expect(evaluate('read', '.env', ...build).action).toBe('allow');
      expect(evaluate('read', 'server/.env.production', ...build).action).toBe('allow');
    });

    it('leaves ordinary reads and the external-directory wall exactly as they were', () => {
      expect(evaluate('read', 'app/page.tsx', ...build).action).toBe('allow');
      // Outside /app is stopped BEFORE the read rules are consulted (read.ts
      // asserts external_directory first), and that wall is a deny, not a wait.
      expect(evaluate('external_directory', '/etc/*', ...build).action).toBe('deny');
      expect(evaluate('external_directory', '/opt/resources/skills/*', ...build).action).toBe('allow');
    });

    it('enumerates every rule that can still ASK, so a new one cannot appear unnoticed', () => {
      // Any `ask` reachable in this container is an unbounded wait. doom_loop is
      // the only one left and is covered host-side by the permission responder;
      // if this list grows, that new entry needs the same treatment.
      const asks = [OPENCODE_DEFAULTS, fromConfig({ question: 'allow', plan_enter: 'allow' }), user]
        .flat()
        .filter((r) => r.action === 'ask')
        // Keep only rules nothing later overrides for their own pattern.
        .filter((r) => evaluate(r.permission, r.pattern, ...build).action === 'ask')
        .map((r) => `${r.permission}:${r.pattern}`);
      expect([...new Set(asks)].sort()).toEqual(['doom_loop:*']);
    });
  });

  it('declares the baked skill library via skills.paths so on-demand skills are discoverable', () => {
    // opencode's skill discovery has NO default that reaches /opt/resources —
    // without this entry, every skill except the force-injected instructions
    // file is invisible to the model (can't be listed or loaded). No `urls`:
    // remote skill fetch is unwanted and blocked by the egress wall anyway.
    const skills = cfg['skills'] as { paths: string[]; urls?: string[] };
    expect(skills.paths).toEqual(['/opt/resources/skills']);
    expect(skills.urls).toBeUndefined();
  });

  it('still force-injects the universal design skill as instructions', () => {
    // Discovery makes skills loadable on demand; the visual bar must not depend
    // on the model choosing to load anything, so the injection stays.
    expect(cfg['instructions']).toEqual(['/opt/resources/skills/ui-ux-design/SKILL.md']);
  });
});

// Every agent names its model. `build` used to INHERIT the top-level `model`,
// and inheritance is not observable from outside: on 2026-08-03 generation
// feb1c2c2 ran its entire build turn — agent `build`, per the session DB — on
// anthropic/claude-sonnet-4, the PLANNER model, because the build turn continues
// the plan turn's session and the session carried the model with it. The ledger
// recorded those calls as DeepSeek and the spend cap metered them at DeepSeek
// rates, so a $1.04 run was checked against a $0.75 budget and passed.
describe('per-agent model pinning', () => {
  const withPlanner = buildOpencodeConfig({
    model: 'openrouter/deepseek/deepseek-v4-pro',
    smallModel: 'openrouter/deepseek/deepseek-v4-flash',
    plannerModel: 'openrouter/anthropic/claude-sonnet-4',
  });
  const noPlanner = buildOpencodeConfig({
    model: 'openrouter/deepseek/deepseek-v4-pro',
    smallModel: 'openrouter/deepseek/deepseek-v4-flash',
  });

  it('pins the build agent explicitly rather than letting it inherit', () => {
    const agent = withPlanner['agent'] as { build: { model: string } };
    expect(agent.build.model).toBe('openrouter/deepseek/deepseek-v4-pro');
  });

  it('pins build even with NO planner configured', () => {
    // The inheritance is what has to go, not the divergence — a config with one
    // model still must say which model the build agent runs.
    const agent = noPlanner['agent'] as { build: { model: string }; plan?: unknown };
    expect(agent.build.model).toBe('openrouter/deepseek/deepseek-v4-pro');
    expect(agent.plan).toBeUndefined();
  });

  it('keeps the two settings independent — a planner mistake cannot move build', () => {
    const agent = withPlanner['agent'] as { build: { model: string }; plan: { model: string } };
    expect(agent.plan.model).toBe('openrouter/anthropic/claude-sonnet-4');
    expect(agent.build.model).toBe('openrouter/deepseek/deepseek-v4-pro');
    expect(agent.build.model).not.toBe(agent.plan.model);
  });
});

// The ledger's model attribution and the harness config must be the SAME claim:
// the config decides what actually runs, the ledger decides what we believe ran,
// and when they disagree the money is wrong with nothing to notice.
describe('modelForAgent (shared by the config writer and the ledger)', () => {
  const refs = { model: 'build-model', plannerModel: 'planner-model' };

  it('routes the plan agent to the planner', () => {
    expect(modelForAgent('plan', refs)).toBe('planner-model');
  });

  it('routes build, an unnamed agent, and any other agent to the build model', () => {
    expect(modelForAgent('build', refs)).toBe('build-model');
    expect(modelForAgent(undefined, refs)).toBe('build-model');
    // A future agent must not silently acquire the planner's model.
    expect(modelForAgent('audit', refs)).toBe('build-model');
  });

  it('falls back to the build model when no planner is configured', () => {
    expect(modelForAgent('plan', { model: 'build-model' })).toBe('build-model');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// DEEPINFRA ROUTE (DEEPINFRA_ENABLED=true)
//
// OpenRouter credits ran out; the account holds DeepInfra credit and DeepInfra
// hosts the same models. The toggle has to move the whole engine WITHOUT
// changing anything on the OpenRouter path — that second half is the property
// that makes the change safe to deploy, so it is asserted first and by
// comparison, not by inspection.
// ─────────────────────────────────────────────────────────────────────────────

const ROUTE_OFF = { DEEPINFRA_ENABLED: 'false' };
const ROUTE_ON = { DEEPINFRA_ENABLED: 'true' };
const ENGINE_INPUT = {
  model: 'openrouter/deepseek/deepseek-v4-pro',
  smallModel: 'openrouter/deepseek/deepseek-v4-flash',
  plannerModel: 'openrouter/deepseek/deepseek-v4-pro',
};

describe('flag off ⇒ the emitted config is byte-identical to what shipped', () => {
  it('produces the same JSON with the flag absent, empty, or any non-"true" value', () => {
    const shipped = buildOpencodeConfigContent(ENGINE_INPUT, {});
    for (const value of ['false', '', 'TRUE', 'True', '1', 'yes']) {
      expect(buildOpencodeConfigContent(ENGINE_INPUT, { DEEPINFRA_ENABLED: value })).toBe(shipped);
    }
  });

  it('still names OpenRouter, its SDK, and the DeepSeek upstream pin', () => {
    const cfg = buildOpencodeConfig(ENGINE_INPUT, ROUTE_OFF);
    const provider = cfg['provider'] as {
      openrouter: {
        api: string;
        npm: string;
        models: Record<string, { options?: { provider?: Record<string, unknown> } }>;
      };
      deepinfra?: unknown;
    };
    expect(provider.deepinfra).toBeUndefined();
    expect(provider.openrouter.api).toBe('https://openrouter.ai/api/v1');
    expect(provider.openrouter.npm).toBe('@openrouter/ai-sdk-provider');
    expect(cfg['model']).toBe('openrouter/deepseek/deepseek-v4-pro');
    // The hard upstream pin stays on this path — it is the only thing making the
    // local price table a true statement about OpenRouter.
    const prefs = provider.openrouter.models['deepseek/deepseek-v4-pro']!.options!.provider!;
    expect(prefs['allow_fallbacks']).toBe(false);
    expect(prefs['order']).toEqual(['deepseek', 'streamlake']);
    expect(cfg['disabled_providers']).toContain('deepinfra');
  });
});

describe('flag on ⇒ the DeepInfra provider block', () => {
  const cfg = buildOpencodeConfig(ENGINE_INPUT, ROUTE_ON);
  const provider = cfg['provider'] as {
    deepinfra: {
      api: string;
      npm: string;
      models: Record<
        string,
        {
          limit: { context: number; output: number };
          cost?: { input: number; output: number; cache_read: number };
          options?: unknown;
        }
      >;
    };
    openrouter?: unknown;
  };

  it('swaps the provider entry entirely — OpenRouter is gone, not merely unused', () => {
    expect(provider.openrouter).toBeUndefined();
    expect(provider.deepinfra).toBeDefined();
  });

  it('pins the SDK package opencode can load for this provider', () => {
    expect(provider.deepinfra.npm).toBe('@ai-sdk/deepinfra');
  });

  // THE SINGLE EASIEST THING TO GET WRONG HERE. `@ai-sdk/deepinfra` builds every
  // request URL as `${baseURL}/openai${path}`. Handing it the `/openai` suffix
  // yields `/v1/openai/openai/chat/completions` and 404s every turn — a failure
  // that only appears after a warm container exists and a user is watching.
  it('pins the base URL WITHOUT /openai, because the SDK appends it', () => {
    expect(provider.deepinfra.api).toBe('https://api.deepinfra.com/v1');
    expect(provider.deepinfra.api).not.toContain('/openai');
  });

  it('maps model, small_model and BOTH agents to DeepInfra ids', () => {
    expect(cfg['model']).toBe('deepinfra/deepseek-ai/DeepSeek-V4-Pro');
    expect(cfg['small_model']).toBe('deepinfra/deepseek-ai/DeepSeek-V4-Flash');
    const agent = cfg['agent'] as { build: { model: string }; plan: { model: string } };
    expect(agent.build.model).toBe('deepinfra/deepseek-ai/DeepSeek-V4-Pro');
    expect(agent.plan.model).toBe('deepinfra/deepseek-ai/DeepSeek-V4-Pro');
  });

  it('keeps per-agent pinning independent when the planner differs', () => {
    const split = buildOpencodeConfig(
      { ...ENGINE_INPUT, plannerModel: 'openrouter/deepseek/deepseek-v4-flash' },
      ROUTE_ON,
    );
    const agent = split['agent'] as { build: { model: string }; plan: { model: string } };
    expect(agent.build.model).toBe('deepinfra/deepseek-ai/DeepSeek-V4-Pro');
    expect(agent.plan.model).toBe('deepinfra/deepseek-ai/DeepSeek-V4-Flash');
  });

  it('registers the models under their DeepInfra keys with limits intact', () => {
    const models = provider.deepinfra.models;
    expect(Object.keys(models).sort()).toEqual([
      'deepseek-ai/DeepSeek-V4-Flash',
      'deepseek-ai/DeepSeek-V4-Pro',
    ]);
    for (const m of Object.values(models)) {
      expect(m.limit.context).toBeGreaterThan(0);
      expect(m.limit.output).toBeGreaterThan(0);
    }
  });

  // `provider: {order, allow_fallbacks}` is an OpenRouter GATEWAY concept. There
  // is no upstream to pin at a first-party host, so sending it would be an
  // unknown field on every request that also reads to the next person as though
  // upstream pinning were still doing something.
  it('carries NO OpenRouter provider-preference options', () => {
    for (const m of Object.values(provider.deepinfra.models)) {
      expect(m.options).toBeUndefined();
    }
    expect(JSON.stringify(cfg)).not.toContain('allow_fallbacks');
    expect(JSON.stringify(cfg)).not.toContain('streamlake');
  });

  it('prices with DeepInfra rates, not the OpenRouter table', () => {
    const cost = provider.deepinfra.models['deepseek-ai/DeepSeek-V4-Pro']!.cost;
    expect(cost).toBeDefined();
    // DeepInfra's V4-Pro input is ~$1.305/M — 3x OpenRouter's $0.435/M. Emitting
    // the OpenRouter number here is how the harness under-reports a run's spend.
    expect(cost!.input).toBeCloseTo(1.305, 3);
    expect(cost!.output).toBeCloseTo(2.6, 3);
    expect(cost!.cache_read).toBeCloseTo(0.1, 3);
  });

  it('seals the catalog the other way round — openrouter is now the disabled one', () => {
    const disabled = cfg['disabled_providers'] as string[];
    expect(disabled).toContain('openrouter');
    expect(disabled).not.toContain('deepinfra');
    expect(disabled).toContain('opencode');
  });

  it('keeps the secret out of the config string', () => {
    const json = buildOpencodeConfigContent(ENGINE_INPUT, {
      ...ROUTE_ON,
      DEEPINFRA_API_KEY: 'di-super-secret',
    });
    expect(json).not.toContain('di-super-secret');
    expect(json).not.toContain('apiKey');
  });

  it('refuses to emit a config for a model DeepInfra does not host', () => {
    expect(() =>
      buildOpencodeConfig(
        { ...ENGINE_INPUT, plannerModel: 'openrouter/anthropic/claude-sonnet-4' },
        ROUTE_ON,
      ),
    ).toThrow(/no DeepInfra mapping/);
  });
});
