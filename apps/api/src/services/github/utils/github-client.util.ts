// GitHub OAuth URL builder and client utilities

const OAUTH_BASE = 'https://github.com/login/oauth';

/**
 * Builds the GitHub OAuth authorisation URL with the given parameters.
 * @param clientId GitHub App Client ID
 * @param state CSRF state token
 * @param callbackUrl Full backend callback URL (from config.github.callbackUrl)
 */
export function buildOAuthUrl(clientId: string, state: string, callbackUrl: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callbackUrl,
    state,
    allow_signup: 'false',
  });
  return `${OAUTH_BASE}/authorize?${params.toString()}`;
}

/**
 * Builds the GitHub OAuth token exchange URL.
 */
export function getTokenExchangeUrl(): string {
  return `${OAUTH_BASE}/access_token`;
}
