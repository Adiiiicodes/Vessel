import { describe, it, expect } from 'vitest';
import {
  isSecretBearingEnvFile,
  SECRET_ENV_BASENAMES,
  ZIP_ENV_EXCLUDE_ARGS,
} from './env-file.util.js';

describe('isSecretBearingEnvFile', () => {
  it('excludes the files the platform actually writes credentials into', () => {
    // provisionAppDatabase / bootMobileBackendBestEffort / provisionMobileBackend
    expect(isSecretBearingEnvFile('.env.local')).toBe(true);
    expect(isSecretBearingEnvFile('.env')).toBe(true);
    expect(isSecretBearingEnvFile('server/.env')).toBe(true);
  });

  it('matches at any depth and tolerates the ./ prefix zip emits', () => {
    expect(isSecretBearingEnvFile('./.env.local')).toBe(true);
    expect(isSecretBearingEnvFile('./server/.env')).toBe(true);
    expect(isSecretBearingEnvFile('apps/web/.env.production.local')).toBe(true);
  });

  it('covers every framework-loaded variant', () => {
    for (const name of SECRET_ENV_BASENAMES) {
      expect(isSecretBearingEnvFile(name)).toBe(true);
      expect(isSecretBearingEnvFile(`nested/dir/${name}`)).toBe(true);
    }
  });

  it('keeps documentation env files — they hold no secret and users want them', () => {
    expect(isSecretBearingEnvFile('.env.example')).toBe(false);
    expect(isSecretBearingEnvFile('.env.sample')).toBe(false);
    expect(isSecretBearingEnvFile('.env.template')).toBe(false);
    expect(isSecretBearingEnvFile('server/.env.example')).toBe(false);
  });

  it('does not match unrelated files that merely contain "env"', () => {
    expect(isSecretBearingEnvFile('config/staging.env')).toBe(false);
    expect(isSecretBearingEnvFile('.environment')).toBe(false);
    expect(isSecretBearingEnvFile('src/env.ts')).toBe(false);
    expect(isSecretBearingEnvFile('lib/env-file.util.ts')).toBe(false);
    expect(isSecretBearingEnvFile('')).toBe(false);
  });
});

describe('ZIP_ENV_EXCLUDE_ARGS', () => {
  it('emits one leading-wildcard exclude per secret basename', () => {
    for (const name of SECRET_ENV_BASENAMES) {
      expect(ZIP_ENV_EXCLUDE_ARGS).toContain(`--exclude "*${name}"`);
    }
  });

  it('never excludes the documentation variants', () => {
    expect(ZIP_ENV_EXCLUDE_ARGS).not.toContain('.env.example');
    expect(ZIP_ENV_EXCLUDE_ARGS).not.toContain('.env.sample');
  });

  it('stays shell-safe — every pattern is double-quoted', () => {
    const patterns = ZIP_ENV_EXCLUDE_ARGS.split('--exclude ').filter(Boolean);
    for (const p of patterns) {
      expect(p.trim()).toMatch(/^"[^"$`\\]+"$/);
    }
  });
});
