// The seam that matters most after the harness swap: the sealed config the Vessel API builds (apps/api, OpenRouter) must
// be one this harness accepts AND can run a turn on. Imports the API's real builder, not a copy of its output.
import { afterEach, describe, expect, it } from 'vitest';
import { buildOpencodeConfig } from '../../../apps/api/src/services/controller/opencode-config.js';
import { validateConfig } from '../src/config/index.js';
import { resolveFeatures } from '../src/phase2/features.js';
import { chatSse, makeRig, sseResponse, until, type Rig } from '../src/session/__fixtures__/rig.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const MODEL = 'openrouter/deepseek/deepseek-chat';
const config = (): Record<string, unknown> => buildOpencodeConfig({ model: MODEL, smallModel: MODEL, plannerModel: undefined }, {}) as Record<string, unknown>;

describe("Vessel's sealed config", () => {
  it('validates, and switches on the features Vessel means to run', () => {
    const valid = validateConfig(config(), 'vessel') as { experimental?: { astra?: unknown } };
    const ignored: string[] = [];
    const features = resolveFeatures({ experimental: valid.experimental, envValue: undefined, onIgnored: (key) => ignored.push(key) });
    expect(ignored).toEqual([]); // every flag the API names is one this harness knows
    expect(features.guard).toMatchObject({ stuck: true, verify: true });
    expect(features.cacheStable).toMatchObject({ freezeSystem: true, freezeTools: true, freezeDate: true, persistReminders: true });
    expect(features.sse.replayEvents).toBe(20000);
    expect(features.tools.multiOp).toBe(true);
  });

  it('runs a turn through OpenRouter: the key as a bearer token, the routed model id, the upstream pin in the body', async () => {
    rig = await makeRig({
      config: config(),
      env: { OPENROUTER_API_KEY: 'sk-or-test' },
      provider: () => sseResponse(chatSse({ text: 'hello from the model' })),
    });
    const session = await rig.createSession();
    const res = await rig.prompt(session.id, { parts: [{ type: 'text', text: 'say hello' }], agent: 'build' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.json?.parts)).toContain('hello from the model');
    expect((res.json?.info as { error?: unknown }).error).toBeUndefined();

    await until(() => rig!.requests.some((r) => r.body['tools'] !== undefined), 'the step request');
    const step = rig.requests.find((r) => r.body['tools'] !== undefined)!;
    expect(step.headers['authorization']).toBe('Bearer sk-or-test');
    expect(step.body['model']).toBe('deepseek/deepseek-chat');
    expect(step.body['provider']).toBeDefined(); // OpenRouter upstream pinning reaches the wire
  });
});
