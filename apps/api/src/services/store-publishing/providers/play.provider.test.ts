// Service-account key parsing.
//
// Pasting the wrong Google JSON — an OAuth client secret, a Firebase config, a
// downloaded API key — is the most likely onboarding mistake, and the resulting
// failure is otherwise a cryptic auth error much later. Each rejection here names
// what is actually wrong.

import { describe, it, expect } from 'vitest';

import { parseServiceAccountKey } from './play.provider.js';

const VALID = JSON.stringify({
  type: 'service_account',
  project_id: 'my-project',
  private_key_id: 'abc',
  private_key: '-----BEGIN PRIVATE KEY-----\nxxx\n-----END PRIVATE KEY-----\n',
  client_email: 'publisher@my-project.iam.gserviceaccount.com',
  client_id: '123',
});

describe('parseServiceAccountKey', () => {
  it('accepts a well-formed service-account key', () => {
    const key = parseServiceAccountKey(VALID);
    expect(key.client_email).toBe('publisher@my-project.iam.gserviceaccount.com');
    expect(key.project_id).toBe('my-project');
  });

  it('rejects non-JSON with an instruction, not a parser error', () => {
    expect(() => parseServiceAccountKey('not json at all')).toThrowError(/not valid JSON/i);
  });

  it('rejects a JSON array or scalar', () => {
    expect(() => parseServiceAccountKey('[]')).toThrowError(/service-account key/i);
    expect(() => parseServiceAccountKey('null')).toThrowError(/service-account key/i);
  });

  it('names the wrong credential type — the classic OAuth-client mixup', () => {
    const oauthClient = JSON.stringify({
      type: 'authorized_user',
      client_id: 'x.apps.googleusercontent.com',
      client_secret: 'shh',
    });
    expect(() => parseServiceAccountKey(oauthClient)).toThrowError(/not "service_account"/);
  });

  it('lists exactly which required fields are missing', () => {
    const partial = JSON.stringify({ type: 'service_account', project_id: 'p' });
    expect(() => parseServiceAccountKey(partial)).toThrowError(/client_email/);
    expect(() => parseServiceAccountKey(partial)).toThrowError(/private_key/);
  });

  it('treats an empty required field as missing', () => {
    const empty = JSON.stringify({
      type: 'service_account',
      project_id: 'p',
      client_email: '',
      private_key: 'k',
    });
    expect(() => parseServiceAccountKey(empty)).toThrowError(/client_email/);
  });

  it('surfaces a 400 so the UI shows a form error, not a server failure', () => {
    try {
      parseServiceAccountKey('{}');
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as { statusCode?: number }).statusCode).toBe(400);
      expect((err as { code?: string }).code).toBe('STORE_CREDENTIALS_INVALID');
    }
  });
});
