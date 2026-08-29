// The installation-token seam — the one T108 left open, and the question it
// could not answer. (T109.)

import { describe, it, expect, vi } from 'vitest';
import type { AppConfig } from '../../config/index.js';
import { isGitHubAppConfigured, resolveInstallationToken } from './installation-token.js';
import { GitHubNotConfiguredError, GitHubNotConnectedError } from './utils/github-errors.js';

const cfg = (appId: string, privateKey: string): AppConfig =>
  ({ github: { appId, privateKey } }) as unknown as AppConfig;

describe('isGitHubAppConfigured', () => {
  it('needs BOTH halves — neither is sufficient alone', () => {
    // `appId` alone cannot sign the JWT that asks for a token; `privateKey`
    // alone has no `iss` to put in one.
    expect(isGitHubAppConfigured(cfg('123456', '-----BEGIN RSA PRIVATE KEY-----\nx\n'))).toBe(true);
    expect(isGitHubAppConfigured(cfg('123456', ''))).toBe(false);
    expect(isGitHubAppConfigured(cfg('', '-----BEGIN RSA PRIVATE KEY-----\nx\n'))).toBe(false);
    expect(isGitHubAppConfigured(cfg('', ''))).toBe(false);
  });

  it('treats whitespace as absent', () => {
    // `app.config.ts` base64-decodes GITHUB_PRIVATE_KEY and defaults it to '',
    // so an unset variable arrives as an empty string rather than undefined.
    expect(isGitHubAppConfigured(cfg('  ', '  \n '))).toBe(false);
  });

  it('answers without a network call', () => {
    // A precondition endpoint must not have to attempt a push to find out.
    expect(() => isGitHubAppConfigured(cfg('', ''))).not.toThrow();
  });
});

describe('resolveInstallationToken', () => {
  it('refuses BEFORE asking the service when the deployment has no App', async () => {
    const github = { getTokenForUser: vi.fn() };
    await expect(
      resolveInstallationToken({ config: cfg('', ''), github, userId: 'u1' }),
    ).rejects.toBeInstanceOf(GitHubNotConfiguredError);
    // The distinction this seam exists for: a service call here would fail as
    // "you have not connected GitHub", which is a sentence about the user.
    expect(github.getTokenForUser).not.toHaveBeenCalled();
  });

  it('delegates to the token layer when it is configured', async () => {
    const github = { getTokenForUser: vi.fn(async () => 'ghs_FAKEfake0000') };
    const token = await resolveInstallationToken({
      config: cfg('123456', '-----BEGIN RSA PRIVATE KEY-----\nx\n'),
      github,
      userId: 'u1',
    });
    expect(token).toBe('ghs_FAKEfake0000');
    expect(github.getTokenForUser).toHaveBeenCalledWith('u1');
  });

  it('lets the service’s own failures through unchanged', async () => {
    // GitHubService is the thing that knows about installs being removed,
    // suspended or rate-limited; a second vocabulary for its failures would be
    // two places to update when GitHub adds a fifth.
    const github = {
      getTokenForUser: vi.fn(async () => {
        throw new GitHubNotConnectedError();
      }),
    };
    await expect(
      resolveInstallationToken({
        config: cfg('123456', '-----BEGIN RSA PRIVATE KEY-----\nx\n'),
        github,
        userId: 'u1',
      }),
    ).rejects.toBeInstanceOf(GitHubNotConnectedError);
  });
});
