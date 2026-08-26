// TASK 1.2 (part 2) — parsing our own dev-server launch command into the raw
// inner command + log file, so the in-container supervisor can run it.

import { describe, it, expect } from 'vitest';
import { parseSupervisableLaunch } from './pipeline.service.js';

describe('parseSupervisableLaunch', () => {
  it('parses the npm-dev launch', () => {
    expect(parseSupervisableLaunch('nohup npm run dev > /app/.dev.log 2>&1 &')).toEqual({
      inner: 'npm run dev',
      logFile: '/app/.dev.log',
    });
  });

  it('parses the static-html launch', () => {
    expect(
      parseSupervisableLaunch('nohup python3 -m http.server 3000 --directory /app/frontend > /app/.dev.log 2>&1 &'),
    ).toEqual({
      inner: 'python3 -m http.server 3000 --directory /app/frontend',
      logFile: '/app/.dev.log',
    });
  });

  it('preserves an env prefix before nohup (expo web)', () => {
    expect(
      parseSupervisableLaunch(
        'CI=1 EXPO_NO_TELEMETRY=1 nohup npx expo start --web --port 3000 > /app/.expo-web.log 2>&1 &',
      ),
    ).toEqual({
      inner: 'CI=1 EXPO_NO_TELEMETRY=1 npx expo start --web --port 3000',
      logFile: '/app/.expo-web.log',
    });
  });

  it('handles a retargeted (non-/app) workdir', () => {
    expect(parseSupervisableLaunch('nohup npm run dev > /app/website/.dev.log 2>&1 &')).toEqual({
      inner: 'npm run dev',
      logFile: '/app/website/.dev.log',
    });
  });

  it('returns null for shapes we did not generate', () => {
    expect(parseSupervisableLaunch('')).toBeNull();
    expect(parseSupervisableLaunch('npm run dev')).toBeNull(); // no nohup wrapper
    expect(parseSupervisableLaunch('rm -rf / # not our launch')).toBeNull();
  });
});
