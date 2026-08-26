// Auth DTOs — TypeBox schemas for wire data (practice #12, #13)
// LoginDto, RegisterDto, RefreshDto, AuthResponseDto

import { Type, type Static } from '@sinclair/typebox';

// --- Request DTOs ---

export const RegisterBodySchema = Type.Object({
  email: Type.String({ format: 'email', maxLength: 255 }),
  password: Type.String({ minLength: 8, maxLength: 128 }),
  name: Type.String({ minLength: 1, maxLength: 100 }),
});
export type RegisterBody = Static<typeof RegisterBodySchema>;

export const LoginBodySchema = Type.Object({
  email: Type.String({ format: 'email', maxLength: 255 }),
  password: Type.String({ minLength: 1, maxLength: 128 }),
});
export type LoginBody = Static<typeof LoginBodySchema>;

// refreshToken is optional: the refresh token now arrives in the HttpOnly
// cookie (BE-1). The body field is kept (optional) only for the FE-1 migration
// window — remove it once the frontend stops sending the token in the body.
export const RefreshBodySchema = Type.Object({
  refreshToken: Type.Optional(Type.String({ minLength: 1 })),
});
export type RefreshBody = Static<typeof RefreshBodySchema>;

export const LogoutBodySchema = Type.Object({
  refreshToken: Type.Optional(Type.String()),
});
export type LogoutBody = Static<typeof LogoutBodySchema>;

// --- Email OTP verification DTOs (BE-3) ---

export const VerifyEmailBodySchema = Type.Object({
  email: Type.String({ format: 'email', maxLength: 255 }),
  code: Type.String({ minLength: 6, maxLength: 6, pattern: '^[0-9]{6}$' }),
});
export type VerifyEmailBody = Static<typeof VerifyEmailBodySchema>;

export const ResendOtpBodySchema = Type.Object({
  email: Type.String({ format: 'email', maxLength: 255 }),
});
export type ResendOtpBody = Static<typeof ResendOtpBodySchema>;

// --- Password reset DTOs (BE-2) ---

export const ForgotPasswordBodySchema = Type.Object({
  email: Type.String({ format: 'email', maxLength: 255 }),
});
export type ForgotPasswordBody = Static<typeof ForgotPasswordBodySchema>;

export const ResetPasswordBodySchema = Type.Object({
  token: Type.String({ minLength: 1, maxLength: 256 }),
  newPassword: Type.String({ minLength: 8, maxLength: 128 }),
});
export type ResetPasswordBody = Static<typeof ResetPasswordBodySchema>;

// --- Response DTOs ---

export const TokenPairSchema = Type.Object({
  accessToken: Type.String(),
  refreshToken: Type.String(),
  expiresIn: Type.Integer({ description: 'Access token expiry in seconds' }),
});
export type TokenPairDto = Static<typeof TokenPairSchema>;

export const RefreshResponseSchema = Type.Object({
  tokens: TokenPairSchema,
});
export type RefreshResponse = Static<typeof RefreshResponseSchema>;

export const UserProfileSchema = Type.Object({
  id: Type.String({ format: 'uuid' }),
  email: Type.String({ format: 'email' }),
  name: Type.String(),
  handle: Type.String(),
  emailVerified: Type.Boolean(),
  createdAt: Type.String({ format: 'date-time' }),
});
export type UserProfileDto = Static<typeof UserProfileSchema>;

export const AuthResponseSchema = Type.Object({
  user: UserProfileSchema,
  tokens: TokenPairSchema,
});
export type AuthResponse = Static<typeof AuthResponseSchema>;

export const MessageResponseSchema = Type.Object({
  message: Type.String(),
});
export type MessageResponse = Static<typeof MessageResponseSchema>;

export const GoogleAuthBodySchema = Type.Object({
  idToken: Type.String({ minLength: 1, description: 'Google ID token from client-side OAuth' }),
});
export type GoogleAuthBody = Static<typeof GoogleAuthBodySchema>;

// --- GitHub / Apple OAuth login DTOs (BE-5) ---

export const GitHubAuthBodySchema = Type.Object({
  // GitHub does not issue OIDC ID tokens — the client sends the OAuth
  // authorization code, which the backend exchanges for an access token.
  code: Type.String({ minLength: 1, description: 'GitHub OAuth authorization code' }),
  redirectUri: Type.Optional(
    Type.String({ description: 'Redirect URI used in the authorize step (must match if provided)' }),
  ),
});
export type GitHubAuthBody = Static<typeof GitHubAuthBodySchema>;

export const AppleAuthBodySchema = Type.Object({
  // Apple returns an OIDC id_token (JWT) from the Sign in with Apple flow.
  idToken: Type.String({ minLength: 1, description: 'Apple id_token (JWT) from Sign in with Apple' }),
});
export type AppleAuthBody = Static<typeof AppleAuthBodySchema>;
