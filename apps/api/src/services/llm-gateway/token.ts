// Per-container tokens for the agent's LLM gateway (llm-gateway.routes.ts).
//
// token = `<containerId>.<hex HMAC-SHA256(INTERNAL_SHARED_SECRET, "agent-llm:v1:" + containerId)>`
//
// DERIVED, NOT STORED, for the reason the agent password is
// (utils/agent-auth.util.ts): the launcher builds a container's environment
// synchronously and any API process must verify what another minted. Same
// secret, DIFFERENT label, so the agent password and this token are never the
// same string — the hub and every agent client hold the former. The secret is
// safe to key on because no container is given it (T043 took it out of the
// launcher); a container that held it could mint any other container's token.
//
// KEYED ON THE CONTAINER, NOT THE WORKSPACE. A cold-start container, and one
// whose rebind to its workspace failed, serve a workspace without ever having
// been launched with its id (container.service.ts claimContainer), and they
// still need a model. The container id is the one name every launch has, a
// rebind keeps it, and it is what the gateway resolves to a bridge IP.
//
// A token cannot be revoked on its own. It does not need to be: the gateway
// honours it only from its own container's address, while that container runs.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../../config/app.config.js';

const LABEL = 'agent-llm:v1:';
const MAX_ID_LENGTH = 200;

/** Where the route is mounted; a provider id and the SDK's own path follow it. */
export const LLM_GATEWAY_PATH = '/internal/agent-llm';

/** Null when there is no secret to derive one from. */
export function llmGatewayToken(containerId: string, secret: string): string | null {
  if (!secret || !containerId) return null;
  return `${containerId}.${createHmac('sha256', secret).update(LABEL + containerId).digest('hex')}`;
}

/** The container id a token was minted for, or null. Constant-time comparison. */
export function verifyLlmGatewayToken(token: string, secret: string): string | null {
  const dot = token.lastIndexOf('.');
  if (dot < 1 || dot > MAX_ID_LENGTH) return null;
  const containerId = token.slice(0, dot);
  const minted = llmGatewayToken(containerId, secret);
  if (!minted) return null;
  const expected = Buffer.from(minted);
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected) ? containerId : null;
}

type GatewayConfig = {
  agent: Pick<AppConfig['agent'], 'llmGatewayEnabled' | 'llmGatewayUrl'>;
  internal: Pick<AppConfig['internal'], 'sharedSecret'>;
  docker: Pick<AppConfig['docker'], 'publishHostPorts'>;
};

/**
 * The base URL a container is sealed with (`<gateway>/internal/agent-llm`), or
 * null when containers must be given the real key instead: the flag is off,
 * there is no secret to mint a token from, the URL does not parse, or sandboxes
 * publish host ports — there Docker presents its own gateway as the source of
 * every sandbox connection, so the route cannot tell containers apart and
 * refuses them all.
 */
export function llmGatewayBase(config: GatewayConfig): string | null {
  if (!config.agent.llmGatewayEnabled || !config.internal.sharedSecret || config.docker.publishHostPorts) return null;
  const url = (config.agent.llmGatewayUrl ?? '').trim().replace(/\/+$/, '');
  return URL.canParse(url) ? `${url}${LLM_GATEWAY_PATH}` : null;
}
