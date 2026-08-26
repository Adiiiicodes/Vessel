// Store listing draft + hosted privacy policy.
//
// WHY THE PRIVACY POLICY IS A TEMPLATE, NOT AN LLM PROMPT.
// Research on LLM-drafted privacy policies found they frequently state "no data
// collection" outright, or omit sensitive categories the app actually collects.
// Neither store verifies accuracy at review — Google says its review "is not
// designed to verify the accuracy and completeness of your data safety
// declarations" — so a wrong policy sails through submission and resurfaces later
// as enforcement (blocked updates, removal) against the USER'S OWN account.
//
// So: a fixed skeleton with structured slots filled from facts we can actually
// observe (does the app have a companion backend? does it have accounts?). No
// model is asked to invent a fact about data handling. If a fact is unknown, the
// policy says the conservative thing rather than guessing.
//
// The listing DRAFT is a different matter — it is marketing copy, no legal weight,
// and the user edits it. It is generated deterministically here so a project
// always has something valid; richer AI copy can replace it later without
// changing any caller.

import { PLAY_LIMITS } from '../store-publishing.types.js';

export interface ListingDraftInput {
  title: string | null;
  summary: string | null;
  projectId: string;
}

export interface ListingDraft {
  title: string;
  short_description: string;
  full_description: string;
}

/**
 * A valid, within-limits listing draft.
 *
 * Deliberately derives from the project's own title and summary rather than a
 * fixed house template: Play's Repetitive Content policy and Apple 4.3 both flag
 * near-identical listings across apps, and a boilerplate description reused across
 * every generated app is exactly the pattern that gets a fleet flagged.
 */
export function buildListingDraft(input: ListingDraftInput): ListingDraft {
  const rawTitle = (input.title ?? '').trim() || 'My App';
  const title = truncate(rawTitle, PLAY_LIMITS.title);

  const summary = (input.summary ?? '').trim();
  const shortSource = summary || `${title} — built for you.`;
  const short_description = truncate(collapse(shortSource), PLAY_LIMITS.shortDescription);

  const full_description = truncate(
    summary
      ? `${summary}\n\n${featureParagraph(title)}`
      : `${title}\n\n${featureParagraph(title)}`,
    PLAY_LIMITS.fullDescription,
  );

  return { title, short_description, full_description };
}

function featureParagraph(title: string): string {
  return (
    `What you can do in ${title}:\n` +
    `• Sign in and pick up where you left off on any device.\n` +
    `• Everything you create is saved automatically.\n` +
    `• A clean, fast interface built for phones.\n\n` +
    `We are actively improving ${title}. If something is not working the way you ` +
    `expect, get in touch — feedback goes straight to the people building it.`
  );
}

export interface PrivacyPolicyInput {
  appName: string;
  contactEmail: string | null;
  /** True when the app has a companion backend with accounts. */
  collectsAccountData: boolean;
  /** True when users' own content is stored server-side. */
  storesUserContent: boolean;
  updatedAt: Date;
}

/**
 * Render the hosted privacy policy as a standalone HTML page.
 *
 * HTML, not PDF, and no login wall: Play requires a live, publicly accessible,
 * non-PDF URL, and rejects policies behind auth or a geo-block.
 *
 * The disclosures must MATCH the Data Safety form — Google treats a divergence
 * between the two as a policy violation in its own right — so both are derived
 * from the same booleans.
 */
export function renderPrivacyPolicy(input: PrivacyPolicyInput): string {
  const app = escapeHtml(input.appName);
  const updated = input.updatedAt.toISOString().slice(0, 10);
  const contact = input.contactEmail ? escapeHtml(input.contactEmail) : null;

  const collectionSection = input.collectsAccountData
    ? `<h2>What we collect</h2>
       <ul>
         <li><strong>Account information</strong> — the email address and password you
             provide when you create an account. Passwords are stored only as a
             one-way hash and are never readable by anyone.</li>
         ${
           input.storesUserContent
             ? `<li><strong>Content you create</strong> — anything you enter or upload
                  while using ${app}, stored so it is there next time you open the app.</li>`
             : ''
         }
         <li><strong>Basic technical data</strong> — the requests your device makes to
             our servers, including IP address and timestamps, kept briefly to keep
             the service running and secure.</li>
       </ul>`
    : `<h2>What we collect</h2>
       <p>${app} does not collect personal information. It does not require an account,
          and no data you enter is transmitted to us.</p>`;

  const sharingSection = input.collectsAccountData
    ? `<h2>Who else can see it</h2>
       <p>We do not sell your data and we do not share it for advertising. We use a
          small number of infrastructure providers to run ${app}, and they process
          data only on our instructions:</p>
       <ul>
         <li><strong>Neon</strong> — managed PostgreSQL database hosting.</li>
         <li><strong>MicroDolphin</strong> — application hosting for this app's backend.</li>
       </ul>
       <p>We may also disclose information where the law requires it.</p>`
    : `<h2>Who else can see it</h2>
       <p>Because ${app} does not collect personal information, there is nothing to share.</p>`;

  const rightsSection = input.collectsAccountData
    ? `<h2>Your choices</h2>
       <ul>
         <li><strong>Access and correction</strong> — you can view and edit the
             information in your account from inside the app at any time.</li>
         <li><strong>Deletion</strong> — you can delete your account and its data.
             Deletion is permanent and removes your content from our systems.</li>
         <li><strong>Retention</strong> — we keep your data for as long as your account
             exists. Once deleted, it is removed from live systems immediately and from
             backups within 30 days.</li>
       </ul>
       ${
         contact
           ? `<p>To exercise any of these rights, email
              <a href="mailto:${contact}">${contact}</a>.</p>`
           : ''
       }`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy Policy — ${app}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    line-height: 1.65; max-width: 44rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem;
    color: #1a1a1a; background: #fff;
  }
  @media (prefers-color-scheme: dark) { body { color: #e6e6e6; background: #121212; } a { color: #7cb7ff; } }
  h1 { font-size: 1.75rem; margin-bottom: .25rem; }
  h2 { font-size: 1.15rem; margin-top: 2rem; }
  .updated { color: #666; font-size: .9rem; margin-top: 0; }
  @media (prefers-color-scheme: dark) { .updated { color: #999; } }
  ul { padding-left: 1.25rem; }
  li { margin: .4rem 0; }
</style>
</head>
<body>
<h1>Privacy Policy</h1>
<p class="updated">${app} — last updated ${updated}</p>

<p>This policy explains what ${app} does with your information. It is written to be
   read, not to be survived.</p>

${collectionSection}

<h2>Why we collect it</h2>
<p>${
    input.collectsAccountData
      ? `Only to make ${app} work: to sign you in, to store what you create, and to keep the service secure and reliable. We do not use your information for advertising or profiling.`
      : `We do not collect information, so there is no processing purpose to declare.`
  }</p>

${sharingSection}

${rightsSection}

<h2>Children</h2>
<p>${app} is not directed at children under 13, and we do not knowingly collect
   information from them.</p>

<h2>Changes</h2>
<p>If this policy changes, the updated version will be posted at this address with a
   new date at the top.</p>

<h2>Contact</h2>
<p>${
    contact
      ? `Questions about this policy can go to <a href="mailto:${contact}">${contact}</a>.`
      : `A contact address for privacy questions is listed on this app's store page.`
  }</p>
</body>
</html>`;
}

/**
 * Data Safety answers derived from the SAME facts as the policy above.
 *
 * Google requires the form and the privacy policy to agree; deriving both from one
 * source is what makes that structurally true instead of a thing someone has to
 * remember. Shaped for Play Console's Data Safety CSV import.
 */
export function buildDataSafetyAnswers(input: {
  collectsAccountData: boolean;
  storesUserContent: boolean;
}): Record<string, unknown> {
  if (!input.collectsAccountData) {
    return {
      collectsData: false,
      sharesData: false,
      dataTypes: [],
      securityPractices: { encryptedInTransit: true, userCanRequestDeletion: false },
    };
  }
  return {
    collectsData: true,
    sharesData: false,
    dataTypes: [
      {
        category: 'Personal info',
        type: 'Email address',
        collected: true,
        shared: false,
        optional: false,
        purposes: ['App functionality', 'Account management'],
      },
      ...(input.storesUserContent
        ? [
            {
              category: 'App activity',
              type: 'Other user-generated content',
              collected: true,
              shared: false,
              optional: false,
              purposes: ['App functionality'],
            },
          ]
        : []),
    ],
    securityPractices: {
      encryptedInTransit: true,
      userCanRequestDeletion: true,
    },
  };
}

// ─── Small helpers ───────────────────────────────────────────────────────────

/** Truncate on a word boundary where possible; hard-cut only as a fallback. */
export function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const cut = trimmed.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  // Only prefer the word boundary if it does not cost most of the budget.
  if (lastSpace > max * 0.6) return cut.slice(0, lastSpace).trim();
  return cut.trim();
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
