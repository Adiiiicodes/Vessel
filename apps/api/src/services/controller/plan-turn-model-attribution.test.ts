// Regression: llm_call_events rows for PLAN-agent turns carried the build model.
//
// session.ts labelled and priced every call in a turn as VESSEL_AGENT_MODEL, whatever
// agent answered it. On 2026-08-03 .env.production had
// VESSEL_AGENT_PLANNER_MODEL=openrouter/anthropic/claude-sonnet-4 while VESSEL_AGENT_MODEL was
// DeepSeek: OpenRouter billed those plan turns as Sonnet and the ledger recorded
// every one of them as deepseek-v4-pro. Seven days of rows contained zero Sonnet
// entries despite astra_plan stages running throughout — the discrepancy was
// invisible in-product and surfaced only as an OpenRouter balance the ledger
// could not explain.
//
// The model refs are read from process.env at module scope, so each case
// re-imports session.js under the env it is asserting about.

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { OpencodeClient } from './opencode-client.js';
import type { AstraEvent, AstraRunSpec, AstraRunResult } from './types.js';

const BUILD_MODEL = 'openrouter/deepseek/deepseek-v4-pro';
const PLANNER_MODEL = 'openrouter/anthropic/claude-sonnet-4';

/** One step-finish (⇒ one ledger row) then a clean terminal. */
const SCRIPT: AstraEvent[] = [
  {
    type: 'message.part.updated',
    properties: {
      part: {
        type: 'step-finish',
        tokens: { input: 1000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    },
  },
  { type: 'session.idle', properties: {} },
];

function fakeClient(): OpencodeClient {
  let handler: ((ev: AstraEvent) => void) | undefined;
  return {
    async ping() {
      return true;
    },
    async createSession() {
      return { id: 'ses_test' };
    },
    async subscribeEvents(onEvent: (ev: AstraEvent) => void, signal: AbortSignal) {
      handler = onEvent;
      await new Promise<void>((res) => {
        if (signal.aborted) return res();
        signal.addEventListener('abort', () => res(), { once: true });
      });
    },
    async sendPromptAsync() {
      for (const ev of SCRIPT) handler?.(ev);
      return { status: 204 };
    },
    async listMessages() {
      return [];
    },
    async abort() {},
    async isIdle() {
      return true;
    },
  } as unknown as OpencodeClient;
}

const baseSpec = (over: Partial<AstraRunSpec> = {}): AstraRunSpec => ({
  host: '127.0.0.1',
  port: 8000,
  platform: 'web',
  projectId: 'p1',
  generationId: 'g1',
  userId: 'u1',
  prompt: 'plan this',
  directory: '/app',
  ...over,
});

const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
  vi.resetModules();
});

async function runTurn(
  env: { model: string; planner?: string },
  spec: Partial<AstraRunSpec>,
): Promise<AstraRunResult> {
  vi.resetModules();
  process.env['VESSEL_AGENT_MODEL'] = env.model;
  if (env.planner) process.env['VESSEL_AGENT_PLANNER_MODEL'] = env.planner;
  else delete process.env['VESSEL_AGENT_PLANNER_MODEL'];
  const { runAstraOverHttp } = await import('./session.js');
  return runAstraOverHttp(baseSpec(spec), { makeClient: () => fakeClient() });
}

describe('llm_call_events model attribution follows the agent', () => {
  it('stamps a plan turn with the configured PLANNER model', async () => {
    const res = await runTurn(
      { model: BUILD_MODEL, planner: PLANNER_MODEL },
      { agent: 'plan' },
    );
    expect(res.calls).toHaveLength(1);
    // splitModelRef strips the leading `openrouter/` provider segment.
    expect(res.calls[0]!.model).toBe('anthropic/claude-sonnet-4');
    expect(res.calls[0]!.provider).toBe('openrouter');
  });

  it('stamps a build turn with the main model', async () => {
    const res = await runTurn({ model: BUILD_MODEL, planner: PLANNER_MODEL }, {});
    expect(res.calls[0]!.model).toBe('deepseek/deepseek-v4-pro');
  });

  it('falls back to the main model when no planner is configured', async () => {
    // buildOpencodeConfig only writes agent.plan.model when a planner is set, so
    // with none configured the plan agent genuinely runs the build model.
    const res = await runTurn({ model: BUILD_MODEL }, { agent: 'plan' });
    expect(res.calls[0]!.model).toBe('deepseek/deepseek-v4-pro');
  });

  it('prices a plan turn at the planner rate, not the build rate', async () => {
    // The cost figure was wrong in the same direction as the label: a Sonnet
    // turn priced at DeepSeek rates under-reports spend, which also makes the
    // VESSEL_AGENT_MAX_SPEND_USD cap meaningless for plan turns. An unpriced model
    // meters fail-closed (deliberately over-estimated), so "different from the
    // DeepSeek figure" is the assertion that holds either way.
    const planned = await runTurn(
      { model: BUILD_MODEL, planner: PLANNER_MODEL },
      { agent: 'plan' },
    );
    const built = await runTurn({ model: BUILD_MODEL, planner: PLANNER_MODEL }, {});
    expect(planned.calls[0]!.costUsd).not.toBe(built.calls[0]!.costUsd);
    expect(planned.spentUsd).toBe(planned.calls[0]!.costUsd);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// DEEPINFRA ROUTE — the same failure mode, one provider along.
//
// .env.production keeps VESSEL_AGENT_MODEL spelled `openrouter/deepseek/deepseek-v4-pro`
// (the engine config translates it), so if the ledger and the watchdog did NOT
// route the ref before pricing it, a DeepInfra run would be metered at
// OpenRouter's $0.435/M input while DeepInfra charged $1.305/M — a 3x
// under-count on the number VESSEL_AGENT_MAX_SPEND_USD enforces, and rows naming a
// gateway the traffic never touched. Exactly the shape of the Sonnet bug above,
// and invisible for exactly as long.
// ─────────────────────────────────────────────────────────────────────────────
describe('DeepInfra route attribution', () => {
  async function runRouted(
    spec: Partial<AstraRunSpec> = {},
    planner?: string,
  ): Promise<AstraRunResult> {
    vi.resetModules();
    process.env['DEEPINFRA_ENABLED'] = 'true';
    process.env['VESSEL_AGENT_MODEL'] = BUILD_MODEL;
    if (planner) process.env['VESSEL_AGENT_PLANNER_MODEL'] = planner;
    else delete process.env['VESSEL_AGENT_PLANNER_MODEL'];
    const { runAstraOverHttp } = await import('./session.js');
    return runAstraOverHttp(baseSpec(spec), { makeClient: () => fakeClient() });
  }

  it('records the DeepInfra provider and model id, not the configured OpenRouter slug', async () => {
    const res = await runRouted();
    expect(res.calls[0]!.provider).toBe('deepinfra');
    expect(res.calls[0]!.model).toBe('deepseek-ai/DeepSeek-V4-Pro');
  });

  it('prices the turn at DeepInfra rates, not the OpenRouter rates', async () => {
    const routed = await runRouted();
    // The flag is process-wide, so it has to come back OFF before the baseline
    // run — otherwise both sides price identically and the test passes on a
    // tautology.
    delete process.env['DEEPINFRA_ENABLED'];
    const openrouter = await runTurn({ model: BUILD_MODEL }, {});
    // 1000 input + 50 output tokens (SCRIPT): DeepInfra 1000×1.305e-6 + 50×2.6e-6,
    // OpenRouter v4-pro 1000×1.3e-6 + 50×2.6e-6. Close, but each from its own key.
    expect(routed.calls[0]!.costUsd).toBeCloseTo(0.001435, 9);
    expect(openrouter.calls[0]!.costUsd).toBeCloseTo(0.00143, 9);
    expect(routed.spentUsd).toBe(routed.calls[0]!.costUsd);
  });

  it('is NOT metering fail-closed — a wrong key would silently cost 10x here', async () => {
    // FAILCLOSED_RATE is $10/M input. If the routed ref ever stops matching a
    // key in the price table this assertion is what catches it, rather than an
    // operator wondering why every generation trips the spend cap.
    const routed = await runRouted();
    expect(routed.calls[0]!.costUsd).toBeLessThan(1000 * 0.00001);
  });

  it('still routes the plan agent to the planner, mapped', async () => {
    const res = await runRouted({ agent: 'plan' }, 'openrouter/deepseek/deepseek-v4-flash');
    expect(res.calls[0]!.model).toBe('deepseek-ai/DeepSeek-V4-Flash');
  });
});
