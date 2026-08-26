import { describe, it, expect } from 'vitest';
import { validateRelPath } from '../../src/utils/safe-path.util.js';

describe('validateRelPath', () => {
  it('accepts a simple relative path', () => {
    expect(validateRelPath('src/index.ts')).toEqual({ valid: true, normalized: 'src/index.ts' });
  });

  it('accepts a single-segment file', () => {
    expect(validateRelPath('package.json')).toEqual({ valid: true, normalized: 'package.json' });
  });

  it('normalizes ./ prefix', () => {
    expect(validateRelPath('./src/index.ts')).toEqual({ valid: true, normalized: 'src/index.ts' });
  });

  it('normalizes redundant slashes', () => {
    expect(validateRelPath('src//pages//index.tsx')).toEqual({ valid: true, normalized: 'src/pages/index.tsx' });
  });

  it('rejects an absolute path', () => {
    expect(validateRelPath('/etc/passwd')).toEqual({ valid: false, reason: 'absolute_path' });
  });

  it('rejects parent traversal', () => {
    expect(validateRelPath('../../etc/passwd')).toEqual({ valid: false, reason: 'parent_traversal' });
  });

  it('rejects parent traversal in the middle', () => {
    expect(validateRelPath('src/../../../etc/passwd')).toEqual({ valid: false, reason: 'parent_traversal' });
  });

  it('rejects null bytes', () => {
    expect(validateRelPath('src/index\0.ts')).toEqual({ valid: false, reason: 'control_char' });
  });

  it('rejects ASCII control chars', () => {
    expect(validateRelPath('src/index\x01.ts')).toEqual({ valid: false, reason: 'control_char' });
  });

  it('rejects empty string', () => {
    expect(validateRelPath('')).toEqual({ valid: false, reason: 'empty' });
  });

  it('rejects paths longer than 1024 chars', () => {
    const long = 'a/'.repeat(600) + 'file.ts';
    expect(validateRelPath(long)).toEqual({ valid: false, reason: 'too_long' });
  });

  it('rejects trailing parent segment', () => {
    expect(validateRelPath('src/foo/..')).toEqual({ valid: false, reason: 'parent_traversal' });
  });

  it('rejects bare ..', () => {
    expect(validateRelPath('..')).toEqual({ valid: false, reason: 'parent_traversal' });
  });

  it('accepts a single dot', () => {
    expect(validateRelPath('.')).toEqual({ valid: true, normalized: '.' });
  });
});
