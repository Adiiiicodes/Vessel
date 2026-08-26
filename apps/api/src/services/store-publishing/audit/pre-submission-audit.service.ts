// Pre-submission audit — the gate that runs before anything is uploaded.
//
// WHY. The top rejection causes on both stores are things a generated app fails at
// and a machine can check: Play's Broken Functionality ("apps that load, but are
// not responsive"), Play's Minimum Functionality ("apps that are static without
// app-specific functionalities"), and Apple 2.1 App Completeness (placeholder
// content, dead buttons, broken links — "over 40% of unresolved issues").
//
// No competitor does content-level pre-flight: FlutterFlow ships a static docs
// checklist plus one icon-alpha check; a0.dev gates on prerequisites being
// connected. Nobody inspects the app. This is both the risk control and the
// clearest differentiator in the feature.
//
// Two halves:
//   • Source scan — a throwaway container over the project volume (scanner script
//     injected at runtime, so rules ship with the backend, not the builder image).
//   • Live checks — reachability of the backend and the privacy policy, listing
//     completeness, and cross-fleet listing uniqueness. These run in-process.
//
// A finding is `blocking` only when a real reviewer would plausibly reject for it.
// Everything advisory is a `warning`, because an audit that cries wolf gets
// clicked past and stops being a control.

import type Dockerode from 'dockerode';
import type { Container } from 'dockerode';
import type { FastifyBaseLogger } from 'fastify';
import { VolumeService } from '../../sandbox/volume.service.js';
import { extractFileFromContainer, withTimeout } from '../utils/container-file.util.js';
import { ensureBuilderImage } from '../utils/builder-image.util.js';
import { SOURCE_SCANNER_SCRIPT, type SourceScanResult } from './source-scanner.script.js';
import {
  PLAY_LIMITS,
  type AuditFinding,
  type AuditReport,
  type StoreListingRow,
} from '../store-publishing.types.js';

const SCAN_TIMEOUT_MS = 180_000;
const URL_CHECK_TIMEOUT_MS = 10_000;
/** Cap on outbound link checks — a generated app can reference a lot of URLs. */
const MAX_URL_CHECKS = 12;

export interface AuditInput {
  projectId: string;
  listing: StoreListingRow | null;
  /** Production backend base URL, when the app has a companion backend. */
  backendUrl: string | null;
  /** Titles/short descriptions of other published apps, for the uniqueness check. */
  otherListings: { title: string | null; short_description: string | null }[];
}

export class PreSubmissionAuditService {
  private readonly volumes: VolumeService;

  constructor(
    private readonly docker: Dockerode,
    private readonly builderImage: string,
    private readonly log: FastifyBaseLogger,
  ) {
    this.volumes = new VolumeService(this.docker, this.log);
  }

  async run(input: AuditInput): Promise<AuditReport> {
    const findings: AuditFinding[] = [];

    const scan = await this.scanSource(input.projectId).catch((err: unknown) => {
      this.log.warn({ err, projectId: input.projectId }, 'store_audit_scan_failed');
      return null;
    });

    if (!scan || scan.error) {
      // Never block on our own scanner failing — that would make a broken audit
      // container an outage for the whole feature.
      findings.push({
        code: 'scan_unavailable',
        severity: 'warning',
        message: 'We could not scan the app source, so content checks were skipped.',
        locations: [],
        remediation:
          'Retry the submission. If this keeps happening the release can still proceed, ' +
          'but review the app manually for placeholder text and dead buttons first.',
      });
    } else {
      findings.push(...this.sourceFindings(scan));
    }

    findings.push(...this.listingFindings(input.listing));
    findings.push(...this.uniquenessFindings(input.listing, input.otherListings));
    findings.push(...(await this.reachabilityFindings(input, scan)));

    return {
      passed: !findings.some((f) => f.severity === 'blocking'),
      ranAt: new Date().toISOString(),
      findings,
    };
  }

  // ─── Source-derived findings ───────────────────────────────────────────────

  private sourceFindings(scan: SourceScanResult): AuditFinding[] {
    const findings: AuditFinding[] = [];

    if (scan.placeholders.length > 0) {
      findings.push({
        code: 'placeholder_text',
        severity: 'blocking',
        message: `${scan.placeholders.length} file(s) still contain placeholder content.`,
        locations: scan.placeholders.slice(0, 10).map((p) => `${p.file} — ${p.label}`),
        remediation:
          'Replace the placeholder text with real content. Both stores reject apps with ' +
          'lorem ipsum, "coming soon", or unreplaced template strings (Apple 2.1, Play ' +
          'Minimum Functionality).',
      });
    }

    if (scan.deadHandlers.length > 0) {
      findings.push({
        code: 'dead_handlers',
        severity: 'blocking',
        message: `${scan.deadHandlers.length} button(s) do nothing when tapped.`,
        locations: scan.deadHandlers.slice(0, 10).map((h) => `${h.file} — ${h.label}`),
        remediation:
          'Wire up or remove the empty handlers. A visible control that does nothing is ' +
          'the textbook Apple 2.1 / Play Broken Functionality rejection.',
      });
    }

    if (scan.localUrls.length > 0) {
      findings.push({
        code: 'localhost_url',
        severity: 'blocking',
        message: 'The app points at a localhost or private-network address.',
        locations: scan.localUrls.slice(0, 10),
        remediation:
          'A published app runs on a real phone, where localhost is the phone itself. ' +
          'Point the app at its production backend URL before releasing.',
      });
    }

    if (scan.sensitivePermissions.length > 0) {
      findings.push({
        code: 'sensitive_permissions',
        severity: 'blocking',
        message: `The app declares sensitive permission(s): ${scan.sensitivePermissions.join(', ')}.`,
        locations: scan.sensitivePermissions,
        remediation:
          'Each of these needs a Permissions Declaration Form in Play Console with a ' +
          'justification and (for background location and all-files access) a demo video. ' +
          'Review can take weeks. Remove the permission unless the app genuinely needs it.',
      });
    }

    if (scan.appJson) {
      if (!scan.appJson.icon) {
        findings.push({
          code: 'missing_app_icon',
          severity: 'blocking',
          message: 'The app has no icon configured — it would ship with the Expo default.',
          locations: ['app.json → expo.icon'],
          remediation: 'Generate the app assets before submitting.',
        });
      }
      if (!scan.appJson.androidPackage) {
        findings.push({
          code: 'missing_package_name',
          severity: 'warning',
          message: 'app.json has no android.package; the build will inject one.',
          locations: ['app.json → expo.android.package'],
          remediation:
            'Normally fine — the build injects the package name reserved at setup. ' +
            'Worth checking it matches the app you created in Play Console.',
        });
      }
      if (!scan.appJson.adaptiveIcon) {
        findings.push({
          code: 'no_adaptive_icon',
          severity: 'warning',
          message: 'No Android adaptive icon is configured.',
          locations: ['app.json → expo.android.adaptiveIcon'],
          remediation:
            'The app will still pass review, but its icon will look dated next to ' +
            'adaptive-icon apps on modern Android launchers.',
        });
      }
    } else {
      findings.push({
        code: 'app_json_unreadable',
        severity: 'warning',
        message: 'Could not read app.json (the project may use a dynamic app.config).',
        locations: [],
        remediation: 'Verify the app name, icon, and package name are set before releasing.',
      });
    }

    // Play does not mandate in-app account deletion the way Apple 5.1.1(v) does,
    // so this is a warning here — but it becomes blocking on the Apple lane.
    if (scan.hasAuth && !scan.hasAccountDeletion) {
      findings.push({
        code: 'no_account_deletion',
        severity: 'warning',
        message: 'The app has accounts but no in-app account deletion.',
        locations: [],
        remediation:
          'Add a "Delete my account" flow that really deletes the data. Google expects it, ' +
          'and Apple makes it mandatory (Guideline 5.1.1(v)) — adding it now avoids a ' +
          'rejection if you later publish to the App Store.',
      });
    }

    return findings;
  }

  // ─── Listing findings ──────────────────────────────────────────────────────

  private listingFindings(listing: StoreListingRow | null): AuditFinding[] {
    if (!listing) {
      return [
        {
          code: 'listing_missing',
          severity: 'blocking',
          message: 'No store listing has been generated for this app.',
          locations: [],
          remediation: 'Generate the store listing and assets before submitting.',
        },
      ];
    }

    const findings: AuditFinding[] = [];
    const missing: string[] = [];
    if (!listing.title) missing.push('title');
    if (!listing.short_description) missing.push('short description');
    if (!listing.full_description) missing.push('full description');
    if (!listing.icon_key) missing.push('app icon');
    // Play Console literally blocks publishing without a feature graphic.
    if (!listing.feature_graphic_key) missing.push('feature graphic');

    const screenshots = Array.isArray(listing.screenshot_keys) ? listing.screenshot_keys : [];
    if (screenshots.length < PLAY_LIMITS.minPhoneScreenshots) {
      missing.push(
        `at least ${PLAY_LIMITS.minPhoneScreenshots} phone screenshots (have ${screenshots.length})`,
      );
    }

    if (missing.length > 0) {
      findings.push({
        code: 'listing_incomplete',
        severity: 'blocking',
        message: `The store listing is missing: ${missing.join(', ')}.`,
        locations: missing,
        remediation: 'Generate or upload the missing listing assets.',
      });
    }

    const overLimit: string[] = [];
    if (listing.title && listing.title.length > PLAY_LIMITS.title) {
      overLimit.push(`title is ${listing.title.length}/${PLAY_LIMITS.title} characters`);
    }
    if (
      listing.short_description &&
      listing.short_description.length > PLAY_LIMITS.shortDescription
    ) {
      overLimit.push(
        `short description is ${listing.short_description.length}/${PLAY_LIMITS.shortDescription}`,
      );
    }
    if (listing.full_description && listing.full_description.length > PLAY_LIMITS.fullDescription) {
      overLimit.push(
        `full description is ${listing.full_description.length}/${PLAY_LIMITS.fullDescription}`,
      );
    }
    if (overLimit.length > 0) {
      findings.push({
        code: 'listing_over_limit',
        severity: 'blocking',
        message: `Listing text exceeds Play's limits: ${overLimit.join('; ')}.`,
        locations: overLimit,
        remediation: 'Shorten the text. Play rejects the upload outright, not at review.',
      });
    }

    if (!listing.privacy_policy_url) {
      findings.push({
        code: 'no_privacy_policy',
        severity: 'blocking',
        message: 'No privacy policy URL is set.',
        locations: [],
        remediation:
          'Every Play app needs a privacy policy — even one that collects no data, which ' +
          'must still say so explicitly. Generate one before submitting.',
      });
    }

    if (!listing.contact_email) {
      findings.push({
        code: 'no_contact_email',
        severity: 'blocking',
        message: 'No contact email is set for the listing.',
        locations: [],
        remediation: 'Play requires a contact email on every store listing.',
      });
    }

    return findings;
  }

  // ─── Uniqueness (the §0.3 control) ─────────────────────────────────────────

  /**
   * Compare this listing against the rest of our published fleet.
   *
   * Play's Repetitive Content policy and Apple 4.3 both compare against every app
   * on the store, not just one developer's catalogue — so publishing under separate
   * end-user accounts does NOT insulate us. We are the only party who can run this
   * check, because we are the only one who can see the whole fleet.
   */
  private uniquenessFindings(
    listing: StoreListingRow | null,
    others: { title: string | null; short_description: string | null }[],
  ): AuditFinding[] {
    if (!listing?.title && !listing?.short_description) return [];

    const collisions: string[] = [];
    for (const other of others) {
      if (listing.title && other.title && normalize(listing.title) === normalize(other.title)) {
        collisions.push(`title matches another published app ("${other.title}")`);
      }
      if (
        listing.short_description &&
        other.short_description &&
        normalize(listing.short_description) === normalize(other.short_description)
      ) {
        collisions.push('short description is identical to another published app');
      }
      if (collisions.length >= 3) break;
    }

    if (collisions.length === 0) return [];
    return [
      {
        code: 'listing_not_unique',
        severity: 'blocking',
        message: 'This listing is identical to another app we have already published.',
        locations: collisions,
        remediation:
          "Regenerate the listing text. Google's Repetitive Content policy and Apple 4.3 " +
          'compare against every app on the store — near-identical listings across generated ' +
          'apps are the documented way this gets flagged as spam.',
      },
    ];
  }

  // ─── Reachability ──────────────────────────────────────────────────────────

  private async reachabilityFindings(
    input: AuditInput,
    scan: SourceScanResult | null,
  ): Promise<AuditFinding[]> {
    const findings: AuditFinding[] = [];

    // The backend must be up. A published app with a dead backend violates Play's
    // Broken Functionality policy, and the strike lands on the USER'S OWN
    // developer account — they are the developer of record under BYO.
    if (input.backendUrl) {
      const ok = await this.isReachable(input.backendUrl);
      if (!ok) {
        findings.push({
          code: 'backend_unreachable',
          severity: 'blocking',
          message: "This app's backend is not responding.",
          locations: [input.backendUrl],
          remediation:
            'Publishing an app whose backend is down gets it removed under Play\'s Broken ' +
            'Functionality policy — against your own developer account. Make sure app ' +
            'maintenance is active, then retry.',
        });
      }
    }

    if (input.listing?.privacy_policy_url) {
      const ok = await this.isReachable(input.listing.privacy_policy_url);
      if (!ok) {
        findings.push({
          code: 'privacy_policy_unreachable',
          severity: 'blocking',
          message: 'The privacy policy URL does not load.',
          locations: [input.listing.privacy_policy_url],
          remediation:
            'Play requires a live, publicly accessible privacy policy URL — no login wall, ' +
            'no geo-block, not a PDF.',
        });
      }
    }

    // Broken outbound links are an Apple 2.1 reject and a bad look on Play.
    const urls = (scan?.externalUrls ?? [])
      .filter((u) => !u.includes('example.com'))
      .slice(0, MAX_URL_CHECKS);
    const dead: string[] = [];
    await Promise.all(
      urls.map(async (url) => {
        if (!(await this.isReachable(url))) dead.push(url);
      }),
    );
    if (dead.length > 0) {
      findings.push({
        code: 'dead_links',
        severity: 'warning',
        message: `${dead.length} link(s) in the app did not load.`,
        locations: dead.slice(0, 10),
        remediation:
          'Fix or remove them. Some may be false positives (rate-limited or bot-blocked ' +
          'hosts), so check before changing anything.',
      });
    }

    return findings;
  }

  /** HEAD, falling back to GET — many hosts 405 a HEAD but serve a GET fine. */
  private async isReachable(url: string): Promise<boolean> {
    for (const method of ['HEAD', 'GET'] as const) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), URL_CHECK_TIMEOUT_MS);
      try {
        const res = await fetch(url, { method, signal: controller.signal, redirect: 'follow' });
        if (res.ok || (res.status >= 200 && res.status < 400)) return true;
        if (method === 'HEAD' && (res.status === 405 || res.status === 501)) continue;
        return false;
      } catch {
        if (method === 'GET') return false;
      } finally {
        clearTimeout(timer);
      }
    }
    return false;
  }

  // ─── Container scan ────────────────────────────────────────────────────────

  /**
   * Run the scanner over the project volume in a throwaway, network-less
   * container. The script is base64'd into the Cmd so audit rules ship with this
   * service rather than with the builder image.
   */
  private async scanSource(projectId: string): Promise<SourceScanResult | null> {
    await ensureBuilderImage(this.docker, this.builderImage, this.log);
    const sourceVolume = await this.volumes.ensureProjectVolume(projectId);
    const encoded = Buffer.from(SOURCE_SCANNER_SCRIPT, 'utf-8').toString('base64');

    let container: Container | null = null;
    try {
      container = await this.docker.createContainer({
        Image: this.builderImage,
        Entrypoint: ['/bin/sh', '-c'],
        Cmd: [
          `mkdir -p /out && echo '${encoded}' | base64 -d > /tmp/audit.mjs && node /tmp/audit.mjs`,
        ],
        Tty: false,
        Labels: { 'microdolphin.kind': 'store-audit', 'microdolphin.project_id': projectId },
        HostConfig: {
          Binds: [`${sourceVolume}:/src:ro`],
          // No egress: the scanner only reads the mounted source. URL checks are
          // done from the API process, which already has controlled egress.
          NetworkMode: 'none',
          Memory: 1024 * 1024 * 1024,
          AutoRemove: false,
          RestartPolicy: { Name: 'no' },
        },
      });

      await container.start();
      await withTimeout(container.wait(), SCAN_TIMEOUT_MS, 'store-audit-scan');

      const raw = await extractFileFromContainer(container, '/out/audit.json', 30_000);
      return JSON.parse(raw.toString('utf-8')) as SourceScanResult;
    } finally {
      if (container) await container.remove({ force: true }).catch(() => undefined);
    }
  }
}

/** Compare listing text ignoring case, punctuation, and whitespace shape. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
