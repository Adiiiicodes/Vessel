// Secure headers plugin — CSP, HSTS, X-Content-Type-Options (practice #67)
// Implemented with onSend hook so headers are added to every response.

import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';

const isProd = config.server.env === 'production';

async function helmetPlugin(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('onSend', async (request, reply) => {
    // Prevent MIME type sniffing
    void reply.header('X-Content-Type-Options', 'nosniff');

    // Disable legacy XSS auditor (deprecated but harmless no-op on modern browsers)
    void reply.header('X-XSS-Protection', '0');

    // Force HTTPS for 1 year in production
    if (isProd) {
      void reply.header(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains; preload',
      );
    }

    // The preview subdomain serves sandbox iframes embedded in app.microdolphin.com.
    // All responses on that host — including auth errors (401/503) — must allow framing
    // from our app, otherwise the browser blocks the iframe with ERR_BLOCKED_BY_RESPONSE.
    // The API host keeps the strict no-framing policy.
    if (request.hostname === 'preview.microdolphin.com') {
      // Allow framing only from our app — no X-Frame-Options (it conflicts with CSP
      // frame-ancestors; browsers apply the more restrictive of the two).
      void reply.header(
        'Content-Security-Policy',
        "frame-ancestors https://app.microdolphin.com 'self'",
      );
    } else {
      // Block clickjacking on the API host
      void reply.header('X-Frame-Options', 'DENY');
      // Content Security Policy — restrictive default, APIs don't serve HTML so
      // this is belt-and-suspenders protection against reflected content injection.
      void reply.header(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'",
      );
    }

    // Disable referrer leakage
    void reply.header('Referrer-Policy', 'no-referrer');

    // Disable browser feature APIs (GPS, camera, etc.)
    void reply.header(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), interest-cohort=()',
    );

    // Remove the X-Powered-By header (Fastify sets it to 'Fastify' by default)
    void reply.removeHeader('X-Powered-By');
  });

  fastify.log.info('Security headers (helmet) configured');
}

export default fp(helmetPlugin, {
  name: 'helmet',
  dependencies: [],
});
