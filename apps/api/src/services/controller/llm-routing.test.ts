// LLM routing — the toggle that decides which gateway spends real money.
//
// Two properties are worth more than the rest of this file combined:
//
//   1. FLAG OFF ⇒ NOTHING MOVES. Every routing function is an identity, and the
//      emitted opencode config is byte-for-byte what shipped. If that ever stops
//      holding, a routine deploy silently changes provider.
//   2. FLAG ON ⇒ NOTHING GUESSES. An unmapped model is an error at BOOT, never a
//      404 mid-generation. The mapping is a table, not a string transform,
//      because DeepInfra's ids are neither a prefix swap nor a case fold of
//      OpenRouter's.

import { describe, it, expect } from 'vitest';
import {
  DEEPINFRA_ENGINE_BASE_URL,
  DEEPINFRA_PROVIDER_ID,
  DEEPINFRA_SDK_PACKAGE,
  DEEPINFRA_SIDE_CALL_BASE_URL,
  LlmRoutingError,
  deepinfraApiKey,
  deepinfraModelId,
  isDeepinfraRoute,
  llmRoute,
  openrouterModelSlug,
  routeEngineModelRef,
  routeSideCallModel,
  stripGatewayPrefix,
  validateLlmRouting,
} from './llm-routing.js';

const OFF = { DEEPINFRA_ENABLED: 'false' };
const ON = { DEEPINFRA_ENABLED: 'true' };

const PRO = 'openrouter/deepseek/deepseek-v4-pro';
const FLASH = 'openrouter/deepseek/deepseek-v4-flash';
const GEMINI = 'google/gemini-2.5-flash';

describe('llmRoute — only the literal string "true" flips the provider', () => {
  it('defaults to openrouter when the flag is absent', () => {
    expect(llmRoute({})).toBe('openrouter');
  });

  it('routes to deepinfra on exactly "true"', () => {
    expect(llmRoute(ON)).toBe('deepinfra');
    expect(isDeepinfraRoute(ON)).toBe(true);
  });

  // An unreadable value must never silently move money to another provider, so
  // everything that is not the exact string stays on the shipped route.
  it.each(['false', '', 'TRUE', 'True', '1', 'yes', ' true', 'true '])(
    'stays on openrouter for %o',
    (value) => {
      expect(llmRoute({ DEEPINFRA_ENABLED: value })).toBe('openrouter');
    },
  );

  it('reads the key from DEEPINFRA_API_KEY and defaults to empty', () => {
    expect(deepinfraApiKey({ DEEPINFRA_API_KEY: 'di-abc' })).toBe('di-abc');
    expect(deepinfraApiKey({})).toBe('');
  });
});

describe('slug mapping', () => {
  it('maps the DeepSeek pair — vendor AND casing differ, so this cannot be a transform', () => {
    expect(deepinfraModelId('deepseek/deepseek-v4-pro')).toBe('deepseek-ai/DeepSeek-V4-Pro');
    expect(deepinfraModelId('deepseek/deepseek-v4-flash')).toBe('deepseek-ai/DeepSeek-V4-Flash');
  });

  it('accepts the opencode-prefixed form VESSEL_AGENT_MODEL actually carries', () => {
    expect(deepinfraModelId(PRO)).toBe('deepseek-ai/DeepSeek-V4-Pro');
    expect(deepinfraModelId(FLASH)).toBe('deepseek-ai/DeepSeek-V4-Flash');
  });

  it('maps gemini to the identical slug (DeepInfra hosts it under the same id)', () => {
    expect(deepinfraModelId(GEMINI)).toBe(GEMINI);
  });

  // A partially-migrated env — someone puts the DeepInfra id straight into
  // VESSEL_AGENT_MODEL — must not double-map into something that 404s.
  it('is idempotent on an already-mapped id, with or without the prefix', () => {
    expect(deepinfraModelId('deepseek-ai/DeepSeek-V4-Pro')).toBe('deepseek-ai/DeepSeek-V4-Pro');
    expect(deepinfraModelId('deepinfra/deepseek-ai/DeepSeek-V4-Pro')).toBe(
      'deepseek-ai/DeepSeek-V4-Pro',
    );
  });

  it('maps back to the OpenRouter slug', () => {
    expect(openrouterModelSlug('deepinfra/deepseek-ai/DeepSeek-V4-Pro')).toBe(
      'deepseek/deepseek-v4-pro',
    );
    expect(openrouterModelSlug(PRO)).toBe('deepseek/deepseek-v4-pro');
  });

  it('returns undefined for a model DeepInfra does not host', () => {
    expect(deepinfraModelId('openrouter/anthropic/claude-sonnet-4')).toBeUndefined();
    expect(deepinfraModelId('openai/gpt-4o')).toBeUndefined();
  });

  it('strips only the gateway prefixes it knows, leaving vendor segments alone', () => {
    expect(stripGatewayPrefix(PRO)).toBe('deepseek/deepseek-v4-pro');
    expect(stripGatewayPrefix('deepinfra/deepseek-ai/DeepSeek-V4-Pro')).toBe(
      'deepseek-ai/DeepSeek-V4-Pro',
    );
    // `deepseek` is a VENDOR, not a gateway — stripping it would corrupt the key.
    expect(stripGatewayPrefix('deepseek/deepseek-v4-pro')).toBe('deepseek/deepseek-v4-pro');
    expect(stripGatewayPrefix(GEMINI)).toBe(GEMINI);
  });
});

describe('routing is an identity when the flag is off', () => {
  it.each([PRO, FLASH, 'openrouter/anthropic/claude-sonnet-4', GEMINI])(
    'leaves the engine ref %s untouched',
    (ref) => {
      expect(routeEngineModelRef(ref, OFF)).toBe(ref);
      expect(routeEngineModelRef(ref, {})).toBe(ref);
    },
  );

  it('leaves side-call models untouched, including ones DeepInfra cannot serve', () => {
    expect(routeSideCallModel(GEMINI, OFF)).toBe(GEMINI);
    expect(routeSideCallModel('anthropic/claude-sonnet-4', OFF)).toBe('anthropic/claude-sonnet-4');
  });
});

describe('routing when the flag is on', () => {
  it('rewrites the engine ref to the deepinfra gateway + DeepInfra id', () => {
    expect(routeEngineModelRef(PRO, ON)).toBe('deepinfra/deepseek-ai/DeepSeek-V4-Pro');
    expect(routeEngineModelRef(FLASH, ON)).toBe('deepinfra/deepseek-ai/DeepSeek-V4-Flash');
  });

  it('rewrites a side-call model WITHOUT a gateway prefix (it goes straight in the body)', () => {
    expect(routeSideCallModel('deepseek/deepseek-v4-pro', ON)).toBe('deepseek-ai/DeepSeek-V4-Pro');
    expect(routeSideCallModel(GEMINI, ON)).toBe(GEMINI);
  });

  it('THROWS on an unmapped model rather than letting a 404 reach a generation', () => {
    expect(() => routeEngineModelRef('openrouter/anthropic/claude-sonnet-4', ON)).toThrow(
      LlmRoutingError,
    );
    expect(() => routeSideCallModel('openai/gpt-4o', ON)).toThrow(LlmRoutingError);
  });

  it('names the offending model and the known ones in the error', () => {
    let message = '';
    try {
      routeEngineModelRef('openrouter/anthropic/claude-sonnet-4', ON);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('openrouter/anthropic/claude-sonnet-4');
    expect(message).toContain('deepseek/deepseek-v4-pro');
  });
});

describe('validateLlmRouting — the boot gate', () => {
  const CONFIGURED = {
    VESSEL_AGENT_MODEL: PRO,
    VESSEL_AGENT_SMALL_MODEL: FLASH,
    VESSEL_AGENT_PLANNER_MODEL: PRO,
    OPENROUTER_MODEL: GEMINI,
    OPENROUTER_VISION_MODEL: GEMINI,
    // Unset optional model — must not be treated as a misconfiguration.
    VESSEL_AGENT_SAFETY_CLASSIFIER_MODEL: '',
  };

  it('passes everything through unchanged on the openrouter route', () => {
    const summary = validateLlmRouting(CONFIGURED, {
      ...OFF,
      OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
      OPENROUTER_API_KEY: 'sk-or-x',
    });
    expect(summary.route).toBe('openrouter');
    expect(summary.models['VESSEL_AGENT_MODEL']).toBe(PRO);
    expect(summary.sideCallBaseUrl).toBe('https://openrouter.ai/api/v1');
    expect(summary.apiKeyPresent).toBe(true);
  });

  it('reports the MAPPED ids on the deepinfra route — what reaches the wire, not what is configured', () => {
    const summary = validateLlmRouting(CONFIGURED, { ...ON, DEEPINFRA_API_KEY: 'di-x' });
    expect(summary.route).toBe('deepinfra');
    expect(summary.models['VESSEL_AGENT_MODEL']).toBe('deepseek-ai/DeepSeek-V4-Pro');
    expect(summary.models['VESSEL_AGENT_SMALL_MODEL']).toBe('deepseek-ai/DeepSeek-V4-Flash');
    expect(summary.models['OPENROUTER_VISION_MODEL']).toBe(GEMINI);
    expect(summary.models).not.toHaveProperty('VESSEL_AGENT_SAFETY_CLASSIFIER_MODEL');
    expect(summary.apiKeyPresent).toBe(true);
  });

  it('reports ONE DeepInfra root, /openai included, for the engine and the side calls alike', () => {
    const summary = validateLlmRouting(CONFIGURED, { ...ON, DEEPINFRA_API_KEY: 'di-x' });
    // Both consumers append only `/chat/completions`: the side-call client by
    // hand, the engine through `@ai-sdk/openai-compatible` (which, unlike the
    // `@ai-sdk/deepinfra` it replaced, adds no `/openai` of its own). Dropping
    // the suffix sends every engine turn to `/v1/chat/completions`.
    expect(summary.engineBaseUrl).toBe('https://api.deepinfra.com/v1/openai');
    expect(summary.sideCallBaseUrl).toBe('https://api.deepinfra.com/v1/openai');
    expect(DEEPINFRA_ENGINE_BASE_URL).toBe(DEEPINFRA_SIDE_CALL_BASE_URL);
  });

  it('THROWS at boot, listing EVERY unmapped model, not just the first', () => {
    let message = '';
    expect(() => {
      try {
        validateLlmRouting(
          {
            VESSEL_AGENT_MODEL: PRO,
            VESSEL_AGENT_PLANNER_MODEL: 'openrouter/anthropic/claude-sonnet-4',
            OPENROUTER_MODEL: 'openai/gpt-4o',
          },
          ON,
        );
      } catch (err) {
        message = (err as Error).message;
        throw err;
      }
    }).toThrow(LlmRoutingError);
    // Fixing these one boot-crash at a time is a wasted deploy each.
    expect(message).toContain('VESSEL_AGENT_PLANNER_MODEL=openrouter/anthropic/claude-sonnet-4');
    expect(message).toContain('OPENROUTER_MODEL=openai/gpt-4o');
    expect(message).not.toContain('VESSEL_AGENT_MODEL=openrouter/deepseek/deepseek-v4-pro');
  });

  it('does NOT throw for the same unmappable models when the route is openrouter', () => {
    expect(() =>
      validateLlmRouting({ VESSEL_AGENT_PLANNER_MODEL: 'openrouter/anthropic/claude-sonnet-4' }, OFF),
    ).not.toThrow();
  });

  it('reports a missing key without throwing (same posture as every optional integration)', () => {
    const summary = validateLlmRouting({ VESSEL_AGENT_MODEL: PRO }, ON);
    expect(summary.apiKeyPresent).toBe(false);
  });
});

describe('the constants the container depends on', () => {
  // `@ai-sdk/deepinfra` is a dependency of Astra/packages/core and is in
  // opencode's provider loader map. A package NOT in that map is a boot failure
  // INSIDE the container, which is invisible from here — hence pinning the exact
  // string this build was verified against.
  it('names the SDK package opencode can actually load', () => {
    expect(DEEPINFRA_SDK_PACKAGE).toBe('@ai-sdk/deepinfra');
  });

  it('uses `deepinfra` as the opencode provider id', () => {
    expect(DEEPINFRA_PROVIDER_ID).toBe('deepinfra');
  });
});
