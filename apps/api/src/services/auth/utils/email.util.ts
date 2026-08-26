// Transactional email — password reset (BE-2) + OTP verification (BE-3)

import { Resend } from 'resend';
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../../config/index.js';

// Lazily initialised so tests / dev environments that never set RESEND_API_KEY
// don't instantiate a client that would immediately fail.
let _resend: Resend | null = null;
function getResend(): Resend {
  if (!_resend) _resend = new Resend(config.email.resendApiKey);
  return _resend;
}

/**
 * Send a password-reset email containing a single-use, expiring link.
 *
 * Falls back to log-only mode when RESEND_API_KEY is empty so the flow
 * remains testable end-to-end in dev without leaking the token to the API
 * response. The reset link is never logged in production (key is set).
 *
 * @param email      Recipient address.
 * @param resetToken Raw (un-hashed) single-use token to embed in the link.
 * @param log        Request/instance logger.
 */
export async function sendPasswordResetEmail(
  email: string,
  resetToken: string,
  log: FastifyBaseLogger,
): Promise<void> {
  const base = config.github.frontendUrl.replace(/\/$/, '');
  const resetUrl = `${base}/reset-password?token=${encodeURIComponent(resetToken)}`;

  if (!config.email.resendApiKey) {
    // Dev/test stub: log the link so the flow is testable without a mailer.
    // NEVER log this in production — it contains a live reset token.
    log.warn(
      { email, resetUrl, stub: true },
      'password_reset_email_stub — RESEND_API_KEY not set; link logged instead of sent',
    );
    return;
  }

  const { error } = await getResend().emails.send({
    from: config.email.fromEmail,
    to: email,
    subject: 'Reset your Microdolphin password',
    html: `
      <p>We received a request to reset the password for your Microdolphin account.</p>
      <p>
        <a href="${resetUrl}" style="display:inline-block;padding:12px 24px;background:#0070f3;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">
          Reset password
        </a>
      </p>
      <p>This link expires in <strong>30 minutes</strong> and can only be used once.</p>
      <p>If you didn't request a password reset, you can safely ignore this email — your password won't change.</p>
    `,
  });

  if (error) {
    log.error({ error, email }, 'password_reset_email_failed');
    // Rethrow so the caller can decide whether to surface this. The route
    // handler in auth.service.ts catches it to preserve the always-200 contract.
    throw new Error(`Failed to send password reset email: ${error.message}`);
  }

  log.info({ email }, 'password_reset_email_sent');
}

/**
 * Send a 6-digit OTP for email address verification (BE-3).
 *
 * Falls back to log-only mode when RESEND_API_KEY is unset (dev/test).
 *
 * @param email Recipient address.
 * @param code  Raw 6-digit OTP to embed in the email body.
 * @param log   Request/instance logger.
 */
export async function sendOtpEmail(
  email: string,
  code: string,
  log: FastifyBaseLogger,
): Promise<void> {
  if (!config.email.resendApiKey) {
    log.warn(
      { email, code, stub: true },
      'otp_email_stub — RESEND_API_KEY not set; code logged instead of sent',
    );
    return;
  }

  const { error } = await getResend().emails.send({
    from: config.email.fromEmail,
    to: email,
    subject: `${code} is your Microdolphin verification code`,
    html: `
      <p>Enter the following code to verify your email address. It expires in <strong>10 minutes</strong>.</p>
      <p style="font-size:32px;font-weight:700;letter-spacing:6px;text-align:center">${code}</p>
      <p>If you didn't create a Microdolphin account, you can ignore this email.</p>
    `,
  });

  if (error) {
    log.error({ error, email }, 'otp_email_failed');
    throw new Error(`Failed to send OTP email: ${error.message}`);
  }

  log.info({ email }, 'otp_email_sent');
}
