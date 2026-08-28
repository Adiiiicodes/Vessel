/**
 * User types matching the auth service's responses.
 *
 * `username` IS `handle`. The Go auth service (docs/specs/auth.md) returns
 * `{id, email, name, handle, emailVerified, createdAt}` — there is no
 * `username` field on the wire, and `handle` is the one the realtime hub puts
 * on presence, locks, cursors and `file:created`. So `username` is kept as the
 * name every component already reads and `AuthContext.normalizeUser` fills it
 * from `handle`; `handle` and `name` are declared so that mapping is typed
 * rather than a cast.
 */
export interface User {
  /** Backend uses `userId`; aliased as `id` for backward compat */
  id: string;
  userId?: string;
  username: string;
  /** authd's unique display name — what the hub calls a user on the wire. */
  handle?: string;
  /** What the person typed when they registered. Not unique. */
  name?: string;
  email?: string;
  createdAt?: string;
  lastLogin?: string;
}

/** Login request body for POST /api/auth/login */
export interface LoginRequest {
  email: string;
  password: string;
}

/**
 * Registration request body for POST /auth/register.
 *
 * `name` is the required field, not `username`: authd rejects a body without it
 * (`must have required property 'name'`) and DERIVES the handle from the email
 * plus a fragment of the new user id, so a handle sent here is ignored.
 */
export interface RegisterRequest {
  email: string;
  name: string;
  password: string;
}

/** The token pair authd returns. `expiresIn` is the access token's seconds. */
export interface AuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
}

/**
 * Response shape from POST /auth/login and POST /auth/register.
 *
 * The access token is at `tokens.accessToken`. `token` is declared only so the
 * flat pre-auth-service shape still type-checks where it is read as a fallback;
 * nothing on this deployment sends it, and reading it INSTEAD of
 * `tokens.accessToken` was the bug that made every login store `undefined`.
 */
export interface AuthResponse {
  message?: string;
  /** @deprecated the flat form. Prefer `tokens.accessToken`. */
  token?: string;
  tokens?: AuthTokens;
  user: User;
}
