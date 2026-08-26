// Unit tests for the B9 internal-http helper.
//
// We cover both modes of `buildAntonDispatcher` and both modes of
// `validateIncomingInternal`, plus the misconfiguration guard rails.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockAgent } from 'undici';
import type { FastifyRequest } from 'fastify';
import {
  buildAntonDispatcher,
  validateIncomingInternal,
  HEADER_XFCC,
  type InternalAuthConfig,
} from '../../../src/utils/internal-http.util.js';
import { HEADER_INTERNAL_TOKEN } from '../../../src/services/sandbox/anton.types.js';

function sharedSecretConfig(): InternalAuthConfig {
  return {
    internalSharedSecret: 'sekret',
    internalMtlsEnabled: false,
    internalMtlsCaPath: '',
    internalMtlsClientCertPath: '',
    internalMtlsClientKeyPath: '',
  };
}

function fakeRequest(headers: Record<string, string | string[] | undefined>): FastifyRequest {
  return { headers } as unknown as FastifyRequest;
}

describe('buildAntonDispatcher — shared-secret mode (V1)', () => {
  it('returns http origin + token header', () => {
    const bundle = buildAntonDispatcher({
      bridgeIp: '172.30.0.5',
      port: 3000,
      config: sharedSecretConfig(),
      dispatcherOverride: new MockAgent(),
    });
    expect(bundle.origin).toBe('http://172.30.0.5:3000');
    expect(bundle.headers[HEADER_INTERNAL_TOKEN]).toBe('sekret');
  });

  it('throws INTERNAL_AUTH_MISCONFIGURED when shared secret is empty and mTLS off', () => {
    const cfg: InternalAuthConfig = { ...sharedSecretConfig(), internalSharedSecret: '' };
    expect(() =>
      buildAntonDispatcher({
        bridgeIp: '172.30.0.5',
        port: 3000,
        config: cfg,
        dispatcherOverride: new MockAgent(),
      }),
    ).toThrow(/INTERNAL_SHARED_SECRET is empty/);
  });
});

describe('buildAntonDispatcher — mTLS mode (V2)', () => {
  let tlsDir: string;
  let cfg: InternalAuthConfig;

  beforeEach(() => {
    // Real PEM-shaped bytes aren't needed for buildAntonDispatcher's contract
    // — undici only consumes the buffers when a real connection happens, and
    // we override the dispatcher.
    tlsDir = mkdtempSync(join(tmpdir(), 'mtls-test-'));
    const ca = join(tlsDir, 'ca.crt');
    const cert = join(tlsDir, 'core-services.crt');
    const key = join(tlsDir, 'core-services.key');
    writeFileSync(ca, 'CA-PEM');
    writeFileSync(cert, 'CERT-PEM');
    writeFileSync(key, 'KEY-PEM');
    cfg = {
      internalSharedSecret: '',
      internalMtlsEnabled: true,
      internalMtlsCaPath: ca,
      internalMtlsClientCertPath: cert,
      internalMtlsClientKeyPath: key,
    };
  });

  afterEach(() => {
    rmSync(tlsDir, { recursive: true, force: true });
  });

  it('returns https origin + no shared-secret header', () => {
    const bundle = buildAntonDispatcher({
      bridgeIp: '172.30.0.5',
      port: 3000,
      config: cfg,
      dispatcherOverride: new MockAgent(),
    });
    expect(bundle.origin).toBe('https://172.30.0.5:3000');
    expect(bundle.headers[HEADER_INTERNAL_TOKEN]).toBeUndefined();
  });

  it('throws INTERNAL_MTLS_CONFIG when a cert file is missing', () => {
    const bad: InternalAuthConfig = { ...cfg, internalMtlsCaPath: '/nope/does/not/exist.crt' };
    expect(() =>
      buildAntonDispatcher({
        bridgeIp: '172.30.0.5',
        port: 3000,
        config: bad,
        dispatcherOverride: new MockAgent(),
      }),
    ).toThrow(/Failed to load mTLS material/);
  });
});

describe('validateIncomingInternal — shared-secret mode', () => {
  const cfg = sharedSecretConfig();

  it('accepts a request with the correct token', () => {
    const res = validateIncomingInternal(
      fakeRequest({ [HEADER_INTERNAL_TOKEN]: 'sekret' }),
      cfg,
    );
    expect(res.ok).toBe(true);
  });

  it('rejects a missing token', () => {
    const res = validateIncomingInternal(fakeRequest({}), cfg);
    expect(res).toEqual({ ok: false, reason: 'missing_token' });
  });

  it('rejects a wrong-length token (catches early before timingSafeEqual)', () => {
    const res = validateIncomingInternal(
      fakeRequest({ [HEADER_INTERNAL_TOKEN]: 'short' }),
      cfg,
    );
    expect(res).toEqual({ ok: false, reason: 'token_length_mismatch' });
  });

  it('rejects a same-length but wrong token', () => {
    const res = validateIncomingInternal(
      fakeRequest({ [HEADER_INTERNAL_TOKEN]: 'wrong!' }),
      cfg,
    );
    expect(res).toEqual({ ok: false, reason: 'token_mismatch' });
  });

  it('rejects when shared secret is unconfigured (silent allow would be a bug)', () => {
    const res = validateIncomingInternal(
      fakeRequest({ [HEADER_INTERNAL_TOKEN]: 'anything' }),
      { ...cfg, internalSharedSecret: '' },
    );
    expect(res).toEqual({ ok: false, reason: 'shared_secret_unconfigured' });
  });
});

describe('validateIncomingInternal — mTLS mode', () => {
  const cfg: InternalAuthConfig = {
    internalSharedSecret: '',
    internalMtlsEnabled: true,
    internalMtlsCaPath: '/etc/ca.crt',
    internalMtlsClientCertPath: '/etc/x.crt',
    internalMtlsClientKeyPath: '/etc/x.key',
  };

  it('accepts a request with a valid XFCC header + parses Subject', () => {
    const xfcc =
      'By=spiffe://core/anton;Hash=abc;Subject="CN=anton,O=microdolphin"';
    const res = validateIncomingInternal(fakeRequest({ [HEADER_XFCC]: xfcc }), cfg);
    expect(res).toEqual({ ok: true, subject: 'CN=anton,O=microdolphin' });
  });

  it('rejects when XFCC header is missing (Envoy did not validate the client cert)', () => {
    const res = validateIncomingInternal(fakeRequest({}), cfg);
    expect(res).toEqual({ ok: false, reason: 'mtls_xfcc_missing' });
  });

  it('rejects when XFCC header has no Subject', () => {
    const res = validateIncomingInternal(
      fakeRequest({ [HEADER_XFCC]: 'By=foo;Hash=xyz' }),
      cfg,
    );
    expect(res).toEqual({ ok: false, reason: 'mtls_xfcc_no_subject' });
  });

  it('ignores the shared-secret header in mTLS mode (XFCC is the source of truth)', () => {
    // Even if a caller sends X-Internal-Token by mistake, mTLS mode must
    // not honor it — otherwise an attacker that breaches Envoy could
    // forge auth by adding the header back.
    const res = validateIncomingInternal(
      fakeRequest({ [HEADER_INTERNAL_TOKEN]: 'anything' }),
      cfg,
    );
    expect(res.ok).toBe(false);
  });
});
