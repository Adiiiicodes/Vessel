import { describe, it, expect } from 'vitest';
import {
  buildBackendUrl,
  buildPreviewUrl,
  buildMobilePreviewUrl,
  buildAdminPanelUrl,
} from './preview-url.util.js';

describe('buildAdminPanelUrl', () => {
  const adminId = '550e8400-e29b-41d4-a716-446655440000';
  const adminSuffix = '.testing.preview.microdolphin.com';

  it('prefers the stable per-project admin host — no new DNS or cert needed', () => {
    expect(
      buildAdminPanelUrl(
        adminId,
        { hostSuffix: adminSuffix, publicScheme: 'https' },
        'https://admin.example',
      ),
    ).toBe(`https://admin-${adminId}${adminSuffix}`);
  });

  it('is a single DNS label, so it rides the existing wildcard cert', () => {
    const url = buildAdminPanelUrl(adminId, { hostSuffix: adminSuffix, publicScheme: 'https' }, '');
    const label = new URL(url!).hostname.slice(0, -adminSuffix.length);
    expect(label).toBe(`admin-${adminId}`);
    expect(label).not.toContain('.');
  });

  it('falls back to the shared runtime host when no suffix is configured', () => {
    expect(
      buildAdminPanelUrl(adminId, { hostSuffix: '', publicScheme: 'http' }, 'https://admin.example/'),
    ).toBe(`https://admin.example/p/${adminId}`);
  });

  it('returns null when nothing is configured, rather than a URL resolving nowhere', () => {
    expect(buildAdminPanelUrl(adminId, { hostSuffix: '', publicScheme: 'http' }, '')).toBeNull();
  });
});

describe('buildPreviewUrl', () => {
  const id = '550e8400-e29b-41d4-a716-446655440000';

  it('prefers the per-project subdomain when hostSuffix is set', () => {
    expect(
      buildPreviewUrl(id, 8123, {
        hostSuffix: '.testing.preview.microdolphin.com',
        publicScheme: 'https',
        previewBaseUrl: 'https://preview.microdolphin.com/sandbox/proxy',
        previewHost: 'localhost',
      }),
    ).toBe(`https://${id}.testing.preview.microdolphin.com/`);
  });

  it('honors the configured scheme for the subdomain (local http)', () => {
    expect(
      buildPreviewUrl(id, 8123, {
        hostSuffix: '.192.168.0.10.nip.io',
        publicScheme: 'http',
        previewBaseUrl: '',
        previewHost: 'localhost',
      }),
    ).toBe(`http://${id}.192.168.0.10.nip.io/`);
  });

  it('falls back to the legacy path proxy when only previewBaseUrl is set', () => {
    expect(
      buildPreviewUrl(id, 8123, {
        hostSuffix: '',
        publicScheme: 'https',
        previewBaseUrl: 'https://preview.microdolphin.com/sandbox/proxy',
        previewHost: 'localhost',
      }),
    ).toBe(`https://preview.microdolphin.com/sandbox/proxy/${id}`);
  });

  it('strips a trailing slash on the legacy base before appending the id', () => {
    expect(
      buildPreviewUrl(id, 8123, {
        hostSuffix: '',
        publicScheme: 'https',
        previewBaseUrl: 'https://preview.microdolphin.com/sandbox/proxy/',
        previewHost: 'localhost',
      }),
    ).toBe(`https://preview.microdolphin.com/sandbox/proxy/${id}`);
  });

  it('falls back to direct host:port for local dev when neither is set', () => {
    expect(
      buildPreviewUrl(id, 8123, {
        hostSuffix: '',
        publicScheme: 'https',
        previewBaseUrl: '',
        previewHost: 'localhost',
      }),
    ).toBe('http://localhost:8123/');
  });
});

describe('buildBackendUrl', () => {
  const id = '550e8400-e29b-41d4-a716-446655440000';

  it('builds the open api- subdomain (single DNS label) when hostSuffix is set', () => {
    const url = buildBackendUrl(id, 9123, {
      hostSuffix: '.testing.preview.microdolphin.com',
      publicScheme: 'https',
      previewBaseUrl: 'https://preview.microdolphin.com/sandbox/proxy',
      previewHost: 'localhost',
    });
    expect(url).toBe(`https://api-${id}.testing.preview.microdolphin.com`);
    // The label before the suffix must be a single DNS label (no dot) so it
    // matches the existing wildcard cert + nginx server_name.
    expect(url.replace('https://', '').replace('.testing.preview.microdolphin.com', '')).not.toContain('.');
  });

  it('honors the configured scheme for the subdomain', () => {
    expect(
      buildBackendUrl(id, 9123, {
        hostSuffix: '.192.168.0.10.nip.io',
        publicScheme: 'http',
        previewBaseUrl: '',
        previewHost: 'localhost',
      }),
    ).toBe(`http://api-${id}.192.168.0.10.nip.io`);
  });

  it('falls back to the host-published backend port for local dev (no suffix)', () => {
    expect(
      buildBackendUrl(id, 9123, {
        hostSuffix: '',
        publicScheme: 'https',
        previewBaseUrl: '',
        previewHost: 'localhost',
      }),
    ).toBe('http://localhost:9123');
  });
});

describe('buildMobilePreviewUrl', () => {
  const id = '550e8400-e29b-41d4-a716-446655440000';
  const suffix = '.testing.preview.microdolphin.com';

  it('builds the mobile- subdomain (single DNS label) when hostSuffix is set', () => {
    const url = buildMobilePreviewUrl(id, 51234, {
      hostSuffix: suffix,
      publicScheme: 'https',
      previewBaseUrl: 'https://preview.microdolphin.com/sandbox/proxy',
      previewHost: 'localhost',
    });
    expect(url).toBe(`https://mobile-${id}${suffix}/`);
    // Single DNS label — this is what lets the EXISTING wildcard cert + nginx
    // `server_name ~^[^.]+\.…$` match it with no new cert and no new DNS record.
    expect(url.replace('https://', '').replace(`${suffix}/`, '')).not.toContain('.');
  });

  it('is a DIFFERENT origin from the web preview of the same project', () => {
    const cfg = {
      hostSuffix: suffix,
      publicScheme: 'https',
      previewBaseUrl: '',
      previewHost: 'localhost',
    };
    // Two origins is the whole point: each dev server gets its own root, so
    // root-relative assets and HMR sockets resolve per-app.
    expect(buildMobilePreviewUrl(id, 51234, cfg)).not.toBe(buildPreviewUrl(id, 8123, cfg));
  });

  it('never collides with the api- backend lane', () => {
    const cfg = {
      hostSuffix: suffix,
      publicScheme: 'https',
      previewBaseUrl: '',
      previewHost: 'localhost',
    };
    expect(buildMobilePreviewUrl(id, 51234, cfg)).not.toBe(buildBackendUrl(id, 9123, cfg));
  });

  it('honors the configured scheme for the subdomain', () => {
    expect(
      buildMobilePreviewUrl(id, 51234, {
        hostSuffix: '.192.168.0.10.nip.io',
        publicScheme: 'http',
        previewBaseUrl: '',
        previewHost: 'localhost',
      }),
    ).toBe(`http://mobile-${id}.192.168.0.10.nip.io/`);
  });

  it('falls back to the host-published mobile port for local dev (no suffix)', () => {
    // Local dev has no wildcard subdomain, so the two dev servers are reached on
    // their two published ports directly.
    expect(
      buildMobilePreviewUrl(id, 51234, {
        hostSuffix: '',
        publicScheme: 'https',
        previewBaseUrl: 'https://preview.microdolphin.com/sandbox/proxy',
        previewHost: 'localhost',
      }),
    ).toBe('http://localhost:51234/');
  });
});
