/**
 * User types matching backend /api/auth responses.
 */
export interface User {
  /** Backend uses `userId`; aliased as `id` for backward compat */
  id: string;
  userId?: string;
  username: string;
  email?: string;
  createdAt?: string;
  lastLogin?: string;
}

/** Login request body for POST /api/auth/login */
export interface LoginRequest {
  email: string;
  password: string;
}

/** Registration request body for POST /api/auth/register */
export interface RegisterRequest {
  email: string;
  username: string;
  password: string;
}

/** Response shape from POST /api/auth/login and /api/auth/register */
export interface AuthResponse {
  message: string;
  token: string;
  user: User;
}
