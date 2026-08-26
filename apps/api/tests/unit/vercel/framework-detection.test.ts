// Unit tests for Vercel framework detection logic
// Tests zip path matching in isolation

import { describe, it, expect } from 'vitest';

// Pure helper — extracted logic from VercelService.detectFramework for unit testing
function detectFrameworkFromPaths(entryNames: string[]): 'nextjs' | 'vite' | null {
  if (entryNames.some(p => /^frontend\/next\.config\./i.test(p))) return 'nextjs';
  if (entryNames.some(p => /^frontend\/vite\.config\./i.test(p))) return 'vite';
  return null;
}

describe('detectFrameworkFromPaths', () => {
  it('detects nextjs from next.config.js', () => {
    expect(detectFrameworkFromPaths(['frontend/next.config.js', 'frontend/src/index.tsx'])).toBe('nextjs');
  });

  it('detects nextjs from next.config.ts', () => {
    expect(detectFrameworkFromPaths(['frontend/next.config.ts'])).toBe('nextjs');
  });

  it('detects nextjs from next.config.mjs', () => {
    expect(detectFrameworkFromPaths(['frontend/next.config.mjs'])).toBe('nextjs');
  });

  it('detects vite from vite.config.ts', () => {
    expect(detectFrameworkFromPaths(['frontend/vite.config.ts', 'frontend/src/App.tsx'])).toBe('vite');
  });

  it('detects vite from vite.config.js', () => {
    expect(detectFrameworkFromPaths(['frontend/vite.config.js'])).toBe('vite');
  });

  it('returns null when no known config file found', () => {
    expect(detectFrameworkFromPaths(['frontend/src/index.tsx', 'frontend/package.json'])).toBeNull();
  });

  it('returns null for empty file list', () => {
    expect(detectFrameworkFromPaths([])).toBeNull();
  });

  it('prefers nextjs over vite when both are present (next check runs first)', () => {
    expect(detectFrameworkFromPaths(['frontend/next.config.js', 'frontend/vite.config.ts'])).toBe('nextjs');
  });

  it('does not match config files outside the frontend/ directory', () => {
    expect(detectFrameworkFromPaths(['backend/next.config.js', 'vite.config.ts'])).toBeNull();
  });

  it('is case-insensitive for the config filename', () => {
    expect(detectFrameworkFromPaths(['frontend/Vite.Config.TS'])).toBe('vite');
    expect(detectFrameworkFromPaths(['frontend/Next.Config.JS'])).toBe('nextjs');
  });
});
