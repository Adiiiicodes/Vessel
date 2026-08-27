/**
 * The preview lane's URL grammar — T088.
 *
 * The grammar is not cosmetic: the edge routes `*.live.vessel.localhost` to the
 * preview proxy and the proxy reads the workspace id back out of the Host
 * header, so the port and the id have to share ONE DNS label. A URL built as
 * `3000.<id>.live…` is a different host, an uncovered certificate and a 404.
 */

import { describe, expect, it } from 'vitest';

import { parsePort, previewOrigin, previewPath, previewUrl } from './preview-url';

const WS = 'ws-abc123';

describe('the origin', () => {
  it('puts the port and the workspace id in one label', () => {
    expect(previewOrigin(WS, 3000)).toBe('https://3000-ws-abc123.live.vessel.localhost');
    expect(previewOrigin(WS, 5173)).toBe('https://5173-ws-abc123.live.vessel.localhost');
  });
});

describe('the full url', () => {
  it('carries the token in the query, because the cookie is for another domain', () => {
    // `GET /sandbox/preview-token/:id` sets its cookie for `.microdolphin.com`,
    // hard-coded. That does not cover this deployment's preview host, so the
    // query form is the one that gets through the gate.
    expect(previewUrl(WS, 3000, '/', 'tok.en')).toBe(
      'https://3000-ws-abc123.live.vessel.localhost/?preview_token=tok.en',
    );
  });

  it('omits the token entirely when there is none, rather than sending an empty one', () => {
    expect(previewUrl(WS, 3000, '/', null)).toBe(
      'https://3000-ws-abc123.live.vessel.localhost/',
    );
  });

  it('keeps the path inside the app', () => {
    expect(previewUrl(WS, 3000, '/about', null)).toBe(
      'https://3000-ws-abc123.live.vessel.localhost/about',
    );
    expect(previewUrl(WS, 3000, '/a/b?q=1', null)).toBe(
      'https://3000-ws-abc123.live.vessel.localhost/a/b?q=1',
    );
  });

  it('treats a path without a leading slash as a path, not a host', () => {
    // `new URL('example.com/x', base)` resolves relative to the base, but a
    // user typing `about` means `/about`, not `/about` relative to the last one.
    expect(previewUrl(WS, 3000, 'about', null)).toBe(
      'https://3000-ws-abc123.live.vessel.localhost/about',
    );
  });

  it('preserves an existing query beside the token', () => {
    expect(previewUrl(WS, 3000, '/search?q=hello', 'tok')).toBe(
      'https://3000-ws-abc123.live.vessel.localhost/search?q=hello&preview_token=tok',
    );
  });
});

describe('the address bar', () => {
  it('normalises what a user types', () => {
    expect(previewPath('')).toBe('/');
    expect(previewPath('  ')).toBe('/');
    expect(previewPath('about')).toBe('/about');
    expect(previewPath('/about')).toBe('/about');
  });
});

describe('the port field', () => {
  it('takes a number and keeps the old one for anything else', () => {
    expect(parsePort('5173', 3000)).toBe(5173);
    expect(parsePort('', 3000)).toBe(3000);
    expect(parsePort('abc', 3000)).toBe(3000);
    expect(parsePort('0', 3000)).toBe(3000);
    expect(parsePort('70000', 3000)).toBe(3000);
    expect(parsePort('65535', 3000)).toBe(65535);
  });
});
