// Headers the proxy is allowed to forward to user container code.
// Everything else is silently dropped. This prevents the user app from
// receiving the caller's Authorization, Cookie, or x-internal-secret.
export const PROXY_FORWARDED_HEADERS = new Set([
  'content-type',
  'content-length',
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'range',
  'if-none-match',
  'if-modified-since',
  'user-agent',
]);

export function buildProxyHeaders(
  incoming: Record<string, string | string[] | undefined>,
  targetHost: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = { host: targetHost };
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined && PROXY_FORWARDED_HEADERS.has(key.toLowerCase())) {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}
