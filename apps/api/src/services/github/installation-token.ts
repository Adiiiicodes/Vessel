// installation-token.ts (T109) — THE SEAM T108 LEFT, closed.
//
// T108's log names it in as many words:
//
//   > **Private repositories.** No GitHub App credential on this host. The seam
//   > is `RepoCloneDeps.getInstallationToken` … `stageImportedRepository` passes
//   > `isPublic: true` unconditionally and rejects the token resolver with a
//   > message that says why.
//
// That seam had one consumer (the clone) and one shape (a `(userId) => token`
// closure built at the call site). A push needs the same token and asks a
// question the closure could not answer: **is this deployment able to mint one
// at all?** A resolver that throws `GitHubNotConnectedError` cannot distinguish
// "you have not connected your GitHub account" from "this platform has no GitHub
// App", and those two need different words in front of different people — the
// first is the user's to fix in thirty seconds, the second is nobody's and is
// the operator's.
//
// So the seam is a MODULE with two functions rather than a closure:
//
//   isGitHubAppConfigured(config)   the DEPLOYMENT's answer, asked without a
//                                   network call and without reading an env file
//   resolveInstallationToken(deps)  the USER's, which may fail four ways
//
// It is deliberately thin. Everything below `getTokenForUser` is
// `GitHubService`'s and is not re-implemented here: the App JWT, the
// `/app/installations/:id/access_tokens` call, the Redis cache and its TTL, the
// 404-means-uninstalled cleanup, and the retry. This module is the QUESTION, not
// the machinery.

import type { AppConfig } from '../../config/index.js';
import type { GitHubService } from './github.service.js';
import { GitHubNotConfiguredError } from './utils/github-errors.js';

/**
 * Can this deployment mint an installation token at all?
 *
 * ASKED OF THE CONFIG OBJECT, never of `process.env` — the same discipline
 * `FigmaService.isConfigured()` follows, and for the same reason: the config is
 * loaded, validated and typed once at boot, and a second reader of the raw
 * environment is a second answer that can disagree with the first.
 *
 * BOTH HALVES ARE REQUIRED and neither is sufficient. `appId` alone cannot sign
 * the JWT that asks for a token; `privateKey` alone has no `iss` to put in it.
 * `app.config.ts` base64-decodes the key and defaults it to `''`, so an unset
 * `GITHUB_PRIVATE_KEY` arrives here as an empty string rather than as undefined
 * — which is why this tests for emptiness rather than for presence.
 */
export function isGitHubAppConfigured(config: AppConfig): boolean {
  const appId = config.github.appId?.trim() ?? '';
  const privateKey = config.github.privateKey?.trim() ?? '';
  return appId !== '' && privateKey !== '';
}

export interface InstallationTokenDeps {
  config: AppConfig;
  github: Pick<GitHubService, 'getTokenForUser'>;
  /** Whose installation to use. The workspace's OWNER, not necessarily the
   *  caller — see `scm.service.ts` for why the two are the same on this edge. */
  userId: string;
}

/**
 * A short-lived installation access token for this user's GitHub App install.
 *
 * FOUR FAILURES, and only the first one is checked here:
 *
 *   GitHubNotConfiguredError  this deployment has no GitHub App. 503; nobody
 *                             can connect, so it is not about the caller.
 *   GitHubNotConnectedError   the platform has one and THIS USER has not
 *                             installed it. 422, and `GET /github/connect`
 *                             is the fix.
 *   GitHubTokenExpiredError   the install was removed or suspended upstream.
 *   anything else             GitHub is down, rate-limited, or the key is wrong.
 *
 * The last three come out of `GitHubService` unchanged, because it is the thing
 * that knows about them and inventing a second vocabulary for its failures would
 * mean two places to update when GitHub adds a fifth.
 *
 * THE TOKEN IS RETURNED AND NEVER LOGGED. Every caller must treat the return
 * value as write-only: into an askpass helper's stdin, and nowhere else.
 */
export async function resolveInstallationToken(deps: InstallationTokenDeps): Promise<string> {
  if (!isGitHubAppConfigured(deps.config)) {
    throw new GitHubNotConfiguredError();
  }
  return deps.github.getTokenForUser(deps.userId);
}
