// The seam that matters most after the harness swap: the sealed config the Vessel API builds (apps/api, OpenRouter) must
// be one this harness accepts AND can run a turn on. Imports the API's real builder, not a copy of its output.
import { afterEach, describe, expect, it } from 'vitest';
import { ANSWER_AGENT, buildOpencodeConfig } from '../../../apps/api/src/services/controller/opencode-config.js';
import { AgentTable, type AgentConfigSource } from '../src/agents/table.js';
import { evaluate } from '../src/permission/index.js';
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

  // A thread's question turn must not be able to change files. The rules are resolved here, by the harness's own table, because
  // that is where the API's top-level `edit: allow` is merged AFTER an agent's native rules: `plan` looks read-only and is not.
  describe('the read-only answer agent', () => {
    const table = (): AgentTable =>
      new AgentTable({
        config: validateConfig(config(), 'vessel') as AgentConfigSource,
        paths: { dataDir: '/data', tmpDir: '/tmp/astra', toolOutputDir: '/data/tool-output', worktree: '/app' },
        skillDirs: [],
      });
    const action = (agent: string, permission: string, pattern: string): string => evaluate(permission, pattern, table().get(agent)!.permission).action;

    it('resolves edit, bash and task to deny, and still reads', () => {
      expect(action(ANSWER_AGENT, 'edit', 'app/page.tsx')).toBe('deny');
      expect(action(ANSWER_AGENT, 'bash', 'rm -rf /app')).toBe('deny');
      expect(action(ANSWER_AGENT, 'bash', 'ls')).toBe('deny');
      expect(action(ANSWER_AGENT, 'task', 'general')).toBe('deny'); // a subagent would run under its own, writable, rules
      expect(action(ANSWER_AGENT, 'webfetch', 'https://example.com')).toBe('deny');
      expect(action(ANSWER_AGENT, 'read', 'app/page.tsx')).toBe('allow');
      expect(action(ANSWER_AGENT, 'grep', 'footer')).toBe('allow');
      // why it is not `plan`: the sealed config's top-level allow beats plan's native deny
      expect(action('plan', 'edit', 'app/page.tsx')).toBe('allow');
      expect(table().get(ANSWER_AGENT)).toMatchObject({ mode: 'primary', hidden: true });
    });

    // The API asks this before a question turn (thread-turn.ts `agentDeclared`): a container created before the sealed config
    // named the agent keeps its old env across a stop/start, and the prompt would fail closed as "Agent not found".
    it('is named by GET /config, which is how the API tells a container that has it from one that predates it', async () => {
      rig = await makeRig({ config: config(), env: { OPENROUTER_API_KEY: 'sk-or-test' }, provider: () => sseResponse(chatSse({ text: '' })) });
      const res = await rig.get(`/config?directory=${encodeURIComponent(rig.dir)}`);
      expect(res.status).toBe(200);
      expect((res.json as { agent?: Record<string, unknown> }).agent?.[ANSWER_AGENT]).toBeDefined();
      expect((res.json as { agent?: Record<string, unknown> }).agent?.['answer-from-before']).toBeUndefined();
    });

    it('runs a turn that is never offered a tool that writes', async () => {
      rig = await makeRig({
        config: config(),
        env: { OPENROUTER_API_KEY: 'sk-or-test' },
        provider: () => sseResponse(chatSse({ text: 'it is a todo app' })),
      });
      const session = await rig.createSession();
      const res = await rig.prompt(session.id, { parts: [{ type: 'text', text: 'what is this project?' }], agent: ANSWER_AGENT });
      expect(res.status).toBe(200);
      expect((res.json?.info as { error?: unknown }).error).toBeUndefined();

      await until(() => rig!.requests.some((r) => r.body['tools'] !== undefined), 'the step request');
      const tools = (rig.requests.find((r) => r.body['tools'] !== undefined)!.body['tools'] as { function: { name: string } }[]).map((t) => t.function.name);
      expect(tools).toContain('read');
      for (const writer of ['bash', 'edit', 'write', 'write_files', 'multiedit', 'task', 'question', 'webfetch']) expect(tools).not.toContain(writer);
    });
  });
});
