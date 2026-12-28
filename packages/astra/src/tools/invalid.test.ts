import { describe, expect, it } from 'vitest';
import { capEcho, createInvalidTool, invalidTool } from './invalid.js';
import { makeHarness } from './__fixtures__/testkit.js';

describe('invalid tool echo cap (X1)', () => {
  const big = `Invalid input for tool write: JSON parsing failed: Text: {"content":"${'x'.repeat(16_000)}\nError message: JSON Parse error: Unterminated string`;

  it('echoes everything with the cap off (today)', async () => {
    const h = makeHarness();
    const out = await invalidTool.run({ tool: 'write', error: big }, h.ctx);
    expect(out.output).toBe(`The arguments provided to the tool are invalid: ${big}`);
    expect((await createInvalidTool(0).run({ tool: 'write', error: big }, h.ctx)).output).toBe(out.output);
  });

  it('caps the malformed input, keeping head, tail and the omitted length', async () => {
    const h = makeHarness();
    const out = await createInvalidTool(800).run({ tool: 'write', error: big }, h.ctx);
    const echoed = out.output.slice('The arguments provided to the tool are invalid: '.length);
    expect(echoed.length).toBeLessThanOrEqual(800 + 60);
    expect(echoed.startsWith('Invalid input for tool write')).toBe(true);
    expect(echoed).toContain(`[... ${big.length - 800} characters omitted ...]`);
    expect(echoed.endsWith('JSON Parse error: Unterminated string')).toBe(true);
  });

  it('leaves short errors alone', () => {
    expect(capEcho('short', 800)).toBe('short');
    expect(capEcho('x'.repeat(800), 800)).toBe('x'.repeat(800));
    expect(capEcho('x'.repeat(801), 800)).toContain('1 characters omitted');
  });
});
