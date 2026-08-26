// Auth route handlers — type-safe route definitions (practice #14)
// POST /login, POST /register, POST /refresh, POST /logout

import type { FastifyInstance, FastifyReply } from 'fastify';
import { AuthService } from '../auth.service.js';
import { AuthContract } from '../../../contracts/v1/auth.contract.js';
import { config } from '../../../config/index.js';
import { UnauthorizedError } from '@vessel/shared';
import type {
  RegisterBody,
  LoginBody,
  RefreshBody,
  LogoutBody,
  GoogleAuthBody,
  GitHubAuthBody,
  AppleAuthBody,
  TokenPairDto,
  ForgotPasswordBody,
  ResetPasswordBody,
  VerifyEmailBody,
  ResendOtpBody,
} from '../types/auth.dto.js';

// --- Refresh-token cookie (BE-1) ---
// The refresh token is delivered as an HttpOnly cookie so the frontend never
// has to persist it in localStorage (closes the XSS surface in FE-1). The
// access token stays OUT of any cookie — the frontend keeps it in memory.
//
// Path is scoped to /auth so the cookie is only ever attached to the auth
// endpoints (login/refresh/logout), never to data routes. SameSite=Strict is
// safe because the only cross-document navigation that needs it (OAuth) mints
// its tokens via a same-origin POST, not a top-level redirect to /auth/refresh.
const REFRESH_COOKIE_NAME = 'refreshToken';
const REFRESH_COOKIE_PATH = '/auth';

/** Set the refresh token as a hardened HttpOnly cookie. */
function setRefreshCookie(reply: FastifyReply, tokens: TokenPairDto): void {
  const isProd = config.server.env === 'production';
  void reply.setCookie(REFRESH_COOKIE_NAME, tokens.refreshToken, {
    path: REFRESH_COOKIE_PATH,
    httpOnly: true,
    // Secure is required in production (and mandatory for SameSite=None);
    // relaxed in dev/test so the cookie works over plain http on localhost
    // (where Set-Cookie; Secure is dropped).
    secure: isProd,
    // The production frontend (e.g. the Vercel app) is cross-site to the API,
    // so the refresh cookie MUST be SameSite=None — a Strict/Lax cookie is
    // NEVER sent on the cross-site POST /auth/refresh, which silently breaks
    // refresh and logs the user out on every reload. None requires Secure (set
    // above). Dev is same-site (localhost), where Lax works over plain http.
    // The CSRF surface this opens is covered by csrf-guard.ts (only allow-listed
    // origins may send a cookie-bearing cross-site request).
    sameSite: isProd ? 'none' : 'lax',
    maxAge: Math.floor(config.jwt.refreshExpiryMs / 1000),
  });
}

/** Clear the refresh-token cookie (logout). Attributes must match the set above
 *  (path + SameSite/Secure) so the browser reliably overwrites the cross-site
 *  SameSite=None cookie. */
function clearRefreshCookie(reply: FastifyReply): void {
  const isProd = config.server.env === 'production';
  void reply.clearCookie(REFRESH_COOKIE_NAME, {
    path: REFRESH_COOKIE_PATH,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
  });
}

export async function authRoutes(fastify: FastifyInstance): Promise<void> {
  const authService = new AuthService(fastify.db, fastify.redis);

  // --- POST /auth/register ---
  fastify.post<{ Body: RegisterBody }>(
    '/register',
    {
      schema: {
        body: AuthContract.register.body,
        response: {
          201: AuthContract.register.response[201],
          400: AuthContract.register.response[400],
          409: AuthContract.register.response[409],
        },
      },
    },
    async (request, reply) => {
      const result = await authService.register(request.body, {
        userAgent: request.headers['user-agent'] ?? null,
        ipAddress: request.ip,
      }, request.log);

      setRefreshCookie(reply, result.tokens);
      return reply.status(201).send(result);
    },
  );

  // --- POST /auth/login ---
  fastify.post<{ Body: LoginBody }>(
    '/login',
    {
      schema: {
        body: AuthContract.login.body,
        response: {
          200: AuthContract.login.response[200],
          400: AuthContract.login.response[400],
          401: AuthContract.login.response[401],
        },
      },
    },
    async (request, reply) => {
      const result = await authService.login(request.body, {
        userAgent: request.headers['user-agent'] ?? null,
        ipAddress: request.ip,
      });

      setRefreshCookie(reply, result.tokens);
      return reply.send(result);
    },
  );

  // --- POST /auth/refresh ---
  // Reads the refresh token from the HttpOnly cookie (BE-1). The request body
  // is still accepted as a fallback during the FE-1 migration window — remove
  // the body path once the frontend stops sending it.
  fastify.post<{ Body?: RefreshBody }>(
    '/refresh',
    {
      schema: {
        body: AuthContract.refresh.body,
        response: {
          200: AuthContract.refresh.response[200],
          400: AuthContract.refresh.response[400],
          401: AuthContract.refresh.response[401],
        },
      },
    },
    async (request, reply) => {
      const cookieToken = request.cookies?.[REFRESH_COOKIE_NAME];
      const refreshToken = cookieToken ?? request.body?.refreshToken;

      if (!refreshToken) {
        throw new UnauthorizedError('Missing refresh token');
      }

      const result = await authService.refresh(refreshToken);

      // Rotation issued a new refresh token — re-set the cookie so the browser
      // always holds the latest one (reuse-detection revokes the old).
      setRefreshCookie(reply, result);
      return reply.send({ tokens: result });
    },
  );

  // --- POST /auth/logout ---
  // Body is optional — frontend may call without a body or with {refreshToken}
  fastify.post<{ Body?: LogoutBody }>(
    '/logout',
    {
      preHandler: [fastify.authenticate],
      schema: {
        response: {
          200: AuthContract.logout.response[200],
          401: AuthContract.logout.response[401],
        },
      },
    },
    async (request, reply) => {
      // Prefer the cookie-borne refresh token so the active session is revoked
      // even when the frontend no longer sends it in the body.
      const refreshToken = request.cookies?.[REFRESH_COOKIE_NAME] ?? request.body?.refreshToken;

      await authService.logout(
        request.userId!,
        request.jti,
        refreshToken,
      );

      clearRefreshCookie(reply);
      return reply.send({ message: 'Logged out successfully' });
    },
  );

  // --- POST /auth/google ---
  fastify.post<{ Body: GoogleAuthBody }>(
    '/google',
    {
      schema: {
        body: AuthContract.google.body,
        response: {
          200: AuthContract.google.response[200],
          400: AuthContract.google.response[400],
          401: AuthContract.google.response[401],
        },
      },
    },
    async (request, reply) => {
      const result = await authService.googleAuth(request.body.idToken, {
        userAgent: request.headers['user-agent'] ?? null,
        ipAddress: request.ip,
      });

      setRefreshCookie(reply, result.tokens);
      return reply.send(result);
    },
  );

  // --- POST /auth/github (BE-5) ---
  // OAuth login via GitHub authorization code (mirrors /auth/google).
  fastify.post<{ Body: GitHubAuthBody }>(
    '/github',
    {
      schema: {
        body: AuthContract.github.body,
        response: {
          200: AuthContract.github.response[200],
          400: AuthContract.github.response[400],
          401: AuthContract.github.response[401],
        },
      },
    },
    async (request, reply) => {
      const result = await authService.githubAuth(request.body.code, request.body.redirectUri, {
        userAgent: request.headers['user-agent'] ?? null,
        ipAddress: request.ip,
      });

      setRefreshCookie(reply, result.tokens);
      return reply.send(result);
    },
  );

  // --- POST /auth/apple (BE-5) — SCAFFOLD ---
  // Wired but returns 503 until an Apple Service ID + key are provisioned and
  // id_token (JWKS) verification is implemented. See AuthService.appleAuth.
  fastify.post<{ Body: AppleAuthBody }>(
    '/apple',
    {
      schema: {
        body: AuthContract.apple.body,
        response: {
          200: AuthContract.apple.response[200],
          400: AuthContract.apple.response[400],
          401: AuthContract.apple.response[401],
        },
      },
    },
    async (request, reply) => {
      const result = await authService.appleAuth(request.body.idToken, {
        userAgent: request.headers['user-agent'] ?? null,
        ipAddress: request.ip,
      });

      setRefreshCookie(reply, result.tokens);
      return reply.send(result);
    },
  );

  // --- POST /auth/verify-email (BE-3) ---
  fastify.post<{ Body: VerifyEmailBody }>(
    '/verify-email',
    {
      schema: {
        body: AuthContract.verifyEmail.body,
        response: {
          200: AuthContract.verifyEmail.response[200],
          400: AuthContract.verifyEmail.response[400],
          401: AuthContract.verifyEmail.response[401],
        },
      },
    },
    async (request, reply) => {
      await authService.verifyEmail(request.body.email, request.body.code);
      return reply.send({ message: 'Email verified successfully.' });
    },
  );

  // --- POST /auth/resend-otp (BE-3) ---
  // ALWAYS returns 200 for unknown / already-verified emails (anti-enumeration).
  // Returns 429 only when a cooldown or lockout is active for a known account.
  fastify.post<{ Body: ResendOtpBody }>(
    '/resend-otp',
    {
      schema: {
        body: AuthContract.resendOtp.body,
        response: {
          200: AuthContract.resendOtp.response[200],
          400: AuthContract.resendOtp.response[400],
          429: AuthContract.resendOtp.response[429],
        },
      },
    },
    async (request, reply) => {
      await authService.resendOtp(request.body.email, request.log);
      return reply.send({ message: 'If your email is pending verification, a new code has been sent.' });
    },
  );

  // --- POST /auth/forgot-password (BE-2) ---
  // ALWAYS returns 200 regardless of whether the email exists — this is the
  // anti-enumeration contract. The actual work (token mint + email) is a no-op
  // for unknown / OAuth-only accounts.
  fastify.post<{ Body: ForgotPasswordBody }>(
    '/forgot-password',
    {
      schema: {
        body: AuthContract.forgotPassword.body,
        response: {
          200: AuthContract.forgotPassword.response[200],
          400: AuthContract.forgotPassword.response[400],
        },
      },
    },
    async (request, reply) => {
      await authService.forgotPassword(request.body.email, request.log);
      return reply.send({
        message: 'If an account exists for that email, a reset link has been sent.',
      });
    },
  );

  // --- POST /auth/reset-password (BE-2) ---
  fastify.post<{ Body: ResetPasswordBody }>(
    '/reset-password',
    {
      schema: {
        body: AuthContract.resetPassword.body,
        response: {
          200: AuthContract.resetPassword.response[200],
          400: AuthContract.resetPassword.response[400],
          401: AuthContract.resetPassword.response[401],
        },
      },
    },
    async (request, reply) => {
      await authService.resetPassword(request.body.token, request.body.newPassword);
      return reply.send({ message: 'Password has been reset successfully' });
    },
  );
}
