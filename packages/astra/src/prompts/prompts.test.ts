import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TEXTS, providerSystemPrompt } from './index.js';

const textDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'text');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

describe('prompts', () => {
  it('texts.ts is in sync with the canonical files in text/', () => {
    const files = walk(textDir).map((f) => path.relative(textDir, f).split(path.sep).join('/'));
    expect(files.sort()).toEqual(Object.keys(TEXTS).sort());
    for (const rel of files) {
      const onDisk = readFileSync(path.join(textDir, rel), 'utf8').replace(/\r\n/g, '\n');
      expect(TEXTS[rel as keyof typeof TEXTS], rel).toBe(onDisk);
    }
  });

  it('points the model at no CLI project resources', () => {
    for (const [key, text] of Object.entries(TEXTS)) expect(/anomalyco|Astra\.ai|Astra\.jsonc?|\.Astra\/|\/help|\/bug|customize-astra/.test(text), key).toBe(false);
    expect('skills/customize.md' in TEXTS).toBe(false);
  });

  it('selects the provider prompt like the previous harness', () => {
    expect(providerSystemPrompt('deepseek-v4-pro')).toBe(TEXTS['session/default.txt']);
    expect(providerSystemPrompt('claude-sonnet-5')).toBe(TEXTS['session/anthropic.txt']);
    expect(providerSystemPrompt('gpt-6.1-sol')).toBe(TEXTS['session/gpt.txt']);
    expect(providerSystemPrompt('gpt-5-codex')).toBe(TEXTS['session/codex.txt']);
    expect(providerSystemPrompt('gpt-4o')).toBe(TEXTS['session/beast.txt']);
    expect(providerSystemPrompt('kimi-k2.6')).toBe(TEXTS['session/kimi.txt']);
  });
});
