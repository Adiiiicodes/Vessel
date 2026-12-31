import { describe, it, expect } from 'vitest';
import {
  buildOpencodeConfig,
  buildOpencodeConfigContent,
  ANSWER_AGENT,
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
    expect(provider.openrouter.npm).toBe('@ai-sdk/openai-compatible');
  });

  // REGRESSION (2026-08-03). `order:['deepseek']` + `allow_fallbacks:true` was a
  // no-op: the first-party DeepSeek provider is excluded at ACCOUNT level, and
  // with fallbacks on OpenRouter silently drops the filtered entry and routes
  // anywhere. Live probes landed on Novita ($1.168/M prompt vs DeepSeek's
  // $0.435/M, and 27× worse on cache reads), and a $2.02 generation reconciles
  // against GMICloud at full rate. The pin has to name a provider that can
  // actually serve, and fallbacks have to be OFF or the pin means nothing.
  it('pins deepseek models to measured hosts with fallbacks OFF', () => {
    const provider = cfg['provider'] as {
      openrouter: { models: Record<string, { options?: { provider?: Record<string, unknown> } }> };
    };
    const expected: Record<string, string[]> = {
      // v4-pro: deepseek/streamlake stopped listing it (2026-12-31).
      'deepseek/deepseek-v4-pro': ['siliconflow/fp8', 'deepinfra/fp8'],
      // Order is tried in sequence: first-party takes over automatically the
      // moment the account-level exclusion is lifted, with no code change.
      'deepseek/deepseek-v4-flash': ['deepseek', 'streamlake'],
    };
    for (const [slug, order] of Object.entries(expected)) {
      const prefs = provider.openrouter.models[slug]!.options!.provider!;
      expect(prefs['order']).toEqual(order);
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

  it('states only the three rules that are about the sandbox, and nothing else', () => {
    // T098 DELETED two keys from this object and the assertion is exhaustive on
    // purpose: `read` and `external_directory` existed only because nothing could
    // answer an `ask`, and a later edit that quietly puts one back would restore
    // a policy that now decides on a watching user's behalf. Adding a fourth key
    // has to be a deliberate change to this list.
    const perm = cfg['permission'] as Record<string, unknown>;
    expect(Object.keys(perm).sort()).toEqual(['bash', 'edit', 'webfetch']);
    expect(perm['edit']).toBe('allow');
    expect(perm['bash']).toBe('allow');
    // The only rule here that is a real boundary rather than a stand-in for a
    // missing human: the container's egress allowlist is the wall, and this makes
    // the tool refuse in the model's vocabulary instead of hanging on a
    // connection that will never open.
    expect(perm['webfetch']).toBe('deny');
  });

  // ── The .env read deadlock (2026-08-03, generation 70db5940) ──────────────
  //
  // opencode's agent defaults ask before reading any dotenv file, and until T098
  // nothing in the container could answer an `ask` — so `ask` meant an unbounded
  // wait: 70db5940 asked to read `app/.env.local`, went silent for 12m06s, and
  // only ended when its container was destroyed.
  //
  // T098 PUT THE DEFAULT BACK, so these tests now assert the opposite decision
  // from the one they were written to assert, and that is the point rather than a
  // regression. What changed is not the risk but who carries it: an ask reaches
  // a person on a thread turn, and on a headless run
  // `permission-responder.ts` answers it in milliseconds. The rule was the wrong
  // place to say "yes" because the rule cannot tell those two apart.
  //
  // They still reproduce opencode's OWN resolution (Permission.fromConfig +
  // Permission.evaluate + Wildcard.match, verbatim semantics from
  // Astra/packages/opencode/src/permission/index.ts and
  // packages/core/src/util/wildcard.ts) so they assert the EFFECTIVE decision,
  // not merely that a key is absent from the JSON.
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

    /**
     * opencode's built-in `defaults` (agent/agent.ts).
     *
     * The `external_directory` whitelist is modelled rather than omitted now,
     * because it is the thing T098's removal depends on: opencode builds it from
     * its truncation dir, its tmp dir and every configured SKILL and REFERENCE
     * directory, so `skills.paths` (asserted below to be
     * `/opt/resources/skills`) becomes `/opt/resources/skills/*: allow`. Our old
     * `external_directory: { '*': 'deny' }` overrode that whitelist as well as
     * the ask, which is why dropping it is a widening AND a fix.
     */
    const OPENCODE_DEFAULTS = fromConfig({
      '*': 'allow',
      doom_loop: 'ask',
      external_directory: { '*': 'ask', '/opt/resources/skills/*': 'allow' },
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

    it('would DEADLOCK on app/.env.local without a responder (regression anchor)', () => {
      // This is what actually shipped and hung generation 70db5940. It is still
      // the resolution — what stops it being a deadlock is no longer this file.
      expect(evaluate('read', 'app/.env.local', OPENCODE_DEFAULTS).action).toBe('ask');
    });

    it('ASKS before reading a dotenv file — opencode\'s default, restored by T098', () => {
      // The user config no longer says anything about `read`, so every one of
      // these resolves through opencode's own rule. Who answers depends on the
      // turn: a person on a thread turn (`permission_asked`), the automatic
      // responder on a headless one (`AUTO_ALLOWED_ACTIONS` has `read`).
      expect(evaluate('read', '.env.local', ...build).action).toBe('ask');
      expect(evaluate('read', 'app/.env.local', ...build).action).toBe('ask');
      expect(evaluate('read', '.env', ...build).action).toBe('ask');
      expect(evaluate('read', 'server/.env.production', ...build).action).toBe('ask');
      // The one dotenv file opencode itself considers harmless stays harmless.
      expect(evaluate('read', '.env.example', ...build).action).toBe('allow');
    });

    it('leaves ordinary reads alone and hands the external wall back to opencode', () => {
      expect(evaluate('read', 'app/page.tsx', ...build).action).toBe('allow');
      // Outside /app is stopped BEFORE the read rules are consulted (read.ts
      // asserts external_directory first). That wall is now an ASK rather than
      // our old blanket deny — a user can approve one, and a headless run gets
      // the same refusal it always got, from the responder instead of the rule.
      expect(evaluate('external_directory', '/etc/*', ...build).action).toBe('ask');
      // AND the harness's own whitelist works again, which our deny had killed.
      expect(evaluate('external_directory', '/opt/resources/skills/*', ...build).action).toBe(
        'allow',
      );
    });

    it('enumerates every rule that can ASK, so a new one cannot appear unnoticed', () => {
      // Each of these is now a QUESTION rather than a hang, but the list still
      // has to be closed: every entry needs either a human path
      // (`permissionMode: 'user'`) or a host answer (`permission-responder.ts`),
      // and one that has neither is a turn that waits out its fuse.
      const asks = [OPENCODE_DEFAULTS, fromConfig({ question: 'allow', plan_enter: 'allow' }), user]
        .flat()
        .filter((r) => r.action === 'ask')
        // Keep only rules nothing later overrides for their own pattern.
        .filter((r) => evaluate(r.permission, r.pattern, ...build).action === 'ask')
        .map((r) => `${r.permission}:${r.pattern}`);
      expect([...new Set(asks)].sort()).toEqual([
        'doom_loop:*',
        'external_directory:*',
        'read:*.env',
        'read:*.env.*',
      ]);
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

  it('prices the answer agent as the model its config entry pins', () => {
    expect(modelForAgent(ANSWER_AGENT, refs)).toBe('planner-model');
    expect(modelForAgent(ANSWER_AGENT, { model: 'build-model' })).toBe('build-model');
  });
});

// A thread's question turn used to run as `plan`, whose read-only rules are
// NATIVE ones — and the top-level `edit: 'allow'` in this same config merges
// after native rules and beats them. Only a per-agent block merges later still.
describe('the read-only answer agent', () => {
  const answerOf = (plannerModel?: string): Record<string, unknown> =>
    (
      buildOpencodeConfig({
        model: 'openrouter/deepseek/deepseek-v4-pro',
        smallModel: 'openrouter/deepseek/deepseek-v4-flash',
        plannerModel,
      })['agent'] as Record<string, Record<string, unknown>>
    )[ANSWER_AGENT]!;

  it('denies, at the AGENT level, every tool that can change the workspace', () => {
    expect(answerOf()['permission']).toMatchObject({
      edit: 'deny',
      bash: 'deny',
      // A subagent runs under its own rules: `general` edits, `explore` has bash.
      task: 'deny',
      webfetch: 'deny',
      question: 'deny',
    });
  });

  it('is a hidden primary agent, so build is never offered it as a subagent', () => {
    expect(answerOf()).toMatchObject({ mode: 'primary', hidden: true });
  });

  it('pins its model — the planner when there is one, else the build model', () => {
    expect(answerOf()['model']).toBe('openrouter/deepseek/deepseek-v4-pro');
    expect(answerOf('openrouter/anthropic/claude-sonnet-4')['model']).toBe(
      'openrouter/anthropic/claude-sonnet-4',
    );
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
    expect(provider.openrouter.npm).toBe('@ai-sdk/openai-compatible');
    expect(cfg['model']).toBe('openrouter/deepseek/deepseek-v4-pro');
    // The hard upstream pin stays on this path — it is the only thing making the
    // local price table a true statement about OpenRouter.
    const prefs = provider.openrouter.models['deepseek/deepseek-v4-pro']!.options!.provider!;
    expect(prefs['allow_fallbacks']).toBe(false);
    expect(prefs['order']).toEqual(['siliconflow/fp8', 'deepinfra/fp8']);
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
    expect(provider.deepinfra.npm).toBe('@ai-sdk/openai-compatible');
  });

  // `@ai-sdk/openai-compatible` calls `${baseURL}/chat/completions` and appends
  // nothing else — the `/openai` that `@ai-sdk/deepinfra` used to add is gone
  // with that package. Without it here every turn goes to `/v1/chat/completions`,
  // a failure that only appears after a warm container exists and a user is
  // watching.
  it('pins the base URL WITH /openai, because the generic SDK does not append it', () => {
    expect(provider.deepinfra.api).toBe('https://api.deepinfra.com/v1/openai');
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

// The provider key stays on the host: the container calls the API's LLM gateway
// with a token, so the sealed base URL has to be the gateway's (services/llm-gateway).
describe('llmGatewayBase ⇒ the provider base URL is the host gateway', () => {
  const input = {
    model: 'openrouter/deepseek/deepseek-v4-pro',
    smallModel: 'openrouter/deepseek/deepseek-v4-flash',
  };
  const gateway = 'http://api:3000/internal/agent-llm';
  type Block = { api: string; npm: string; env: string[]; models: unknown };

  it('points OpenRouter at the gateway and changes nothing else', () => {
    const direct = (buildOpencodeConfig(input, {})['provider'] as { openrouter: Block }).openrouter;
    const viaGateway = (buildOpencodeConfig({ ...input, llmGatewayBase: gateway }, {})['provider'] as { openrouter: Block }).openrouter;
    expect(viaGateway.api).toBe('http://api:3000/internal/agent-llm/openrouter');
    expect({ ...viaGateway, api: direct.api }).toEqual(direct);
  });

  it('points DeepInfra at the gateway under its own provider id', () => {
    const provider = buildOpencodeConfig({ ...input, llmGatewayBase: gateway }, { DEEPINFRA_ENABLED: 'true' })['provider'] as { deepinfra: Block };
    expect(provider.deepinfra.api).toBe('http://api:3000/internal/agent-llm/deepinfra');
    expect(provider.deepinfra.env).toEqual(['DEEPINFRA_API_KEY']);
  });

  it('emits the same config as before when no gateway is given', () => {
    expect(buildOpencodeConfigContent({ ...input, llmGatewayBase: undefined }, {})).toBe(buildOpencodeConfigContent(input, {}));
  });
});
