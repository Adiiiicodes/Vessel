// Auth API contract v1 — schema-first (practice #17)
// Defines login, register, refresh, logout endpoints

import {
  RegisterBodySchema,
  LoginBodySchema,
  RefreshBodySchema,
  LogoutBodySchema,
  AuthResponseSchema,
  RefreshResponseSchema,
  MessageResponseSchema,
  GoogleAuthBodySchema,
  GitHubAuthBodySchema,
  AppleAuthBodySchema,
  ForgotPasswordBodySchema,
  ResetPasswordBodySchema,
  VerifyEmailBodySchema,
  ResendOtpBodySchema,
} from '../../services/auth/types/auth.dto.js';
import { ErrorResponseSchema } from '@vessel/shared';

export const AuthContract = {
  register: {
    method: 'POST' as const,
    path: '/auth/register',
    body: RegisterBodySchema,
    response: {
      201: AuthResponseSchema,
      400: ErrorResponseSchema,
      409: ErrorResponseSchema, // Email already exists
    },
    rateLimit: { max: 5, timeWindow: '1m' },
    description: 'Create a new user account',
  },

  login: {
    method: 'POST' as const,
    path: '/auth/login',
    body: LoginBodySchema,
    response: {
      200: AuthResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema, // Invalid credentials
    },
    rateLimit: { max: 10, timeWindow: '1m' },
    description: 'Authenticate with email and password',
  },

  refresh: {
    method: 'POST' as const,
    path: '/auth/refresh',
    body: RefreshBodySchema,
    response: {
      200: RefreshResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema, // Invalid or expired refresh token
    },
    rateLimit: { max: 30, timeWindow: '1m' },
    description: 'Exchange refresh token for new access token',
  },

  logout: {
    method: 'POST' as const,
    path: '/auth/logout',
    body: LogoutBodySchema,
    response: {
      200: MessageResponseSchema,
      401: ErrorResponseSchema,
    },
    requiresAuth: true,
    description: 'Revoke refresh token and invalidate session',
  },

  google: {
    method: 'POST' as const,
    path: '/auth/google',
    body: GoogleAuthBodySchema,
    response: {
      200: AuthResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema, // Invalid Google token
    },
    rateLimit: { max: 10, timeWindow: '1m' },
    description: 'Authenticate with Google OAuth ID token',
  },

  github: {
    method: 'POST' as const,
    path: '/auth/github',
    body: GitHubAuthBodySchema,
    response: {
      200: AuthResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema, // Invalid GitHub code / exchange failure
    },
    rateLimit: { max: 10, timeWindow: '1m' },
    description: 'Authenticate with a GitHub OAuth authorization code',
  },

  apple: {
    method: 'POST' as const,
    path: '/auth/apple',
    body: AppleAuthBodySchema,
    response: {
      200: AuthResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema, // Invalid Apple id_token
      503: ErrorResponseSchema, // Apple Sign-In not configured (missing Service ID / key)
    },
    rateLimit: { max: 10, timeWindow: '1m' },
    description: 'Authenticate with a Sign in with Apple id_token',
  },

  verifyEmail: {
    method: 'POST' as const,
    path: '/auth/verify-email',
    body: VerifyEmailBodySchema,
    response: {
      200: MessageResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema, // Wrong code, expired, or locked out
    },
    // Tight limit: each attempt consumes a guess against the lockout counter.
    rateLimit: { max: 10, timeWindow: '5m' },
    description: 'Submit a 6-digit OTP to verify an email address',
  },

  resendOtp: {
    method: 'POST' as const,
    path: '/auth/resend-otp',
    body: ResendOtpBodySchema,
    response: {
      // Always 200 for unknown / already-verified emails (anti-enumeration).
      200: MessageResponseSchema,
      400: ErrorResponseSchema,
      429: ErrorResponseSchema, // Resend cooldown (30 s) or lockout (30 min) active
    },
    // Coarse limit to block OTP-bomb attempts; finer per-account cooldown in service.
    rateLimit: { max: 5, timeWindow: '10m' },
    description: 'Request a new email verification OTP',
  },

  forgotPassword: {
    method: 'POST' as const,
    path: '/auth/forgot-password',
    body: ForgotPasswordBodySchema,
    response: {
      // Always 200 — never reveals whether the email is registered (anti-enumeration).
      200: MessageResponseSchema,
      400: ErrorResponseSchema,
    },
    rateLimit: { max: 5, timeWindow: '15m' },
    description: 'Request a password-reset link',
  },

  resetPassword: {
    method: 'POST' as const,
    path: '/auth/reset-password',
    body: ResetPasswordBodySchema,
    response: {
      200: MessageResponseSchema,
      400: ErrorResponseSchema,
      401: ErrorResponseSchema, // Invalid or expired reset token
    },
    rateLimit: { max: 10, timeWindow: '15m' },
    description: 'Complete a password reset with a token + new password',
  },
} as const;
