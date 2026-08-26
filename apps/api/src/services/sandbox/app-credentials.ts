// app-credentials.ts — the user can actually log in to the app they just made.
//
// THE DEFECT. When a generated app needs a sign-in, the `auth-nextjs` skill
// tells the model to write `ADMIN_EMAIL` / `ADMIN_PASSWORD` into `.env.local`.
// Nothing in core-services ever read, set, or displayed those values — grep for
// `ADMIN_PASSWORD` across `src/` and there are no hits. So the model invented
// them, frequently by copying the skill's own example verbatim
// (`owner@example.com` / `change-me-to-a-strong-passphrase`), and the user was
// handed a finished app with a login screen and no way past it. `.env.local` is
// gitignored too, so exporting the project produced an app with no credentials
// at all.
//
// THE FIX, in one sentence: the PLATFORM owns these values, writes them before
// the build, tells the model they already exist, and shows them to the user.
// The model never invents a credential again.
//
// Pure — generation and script/prompt construction only, so the format contract
// is testable without a container.

import { randomInt } from 'node:crypto';

import { buildEnvMergeCommand } from './env-file-write.js';

/**
 * Word list for the generated password.
 *
 * Chosen for one job: a person reading it off a screen and typing or pasting it
 * without a mistake. So — common English, unambiguous spelling, no homophones,
 * nothing that reads as an instruction or a slur, and nothing whose meaning
 * would be alarming to see attached to your own account.
 */
const WORDS: readonly string[] = [
  'Swift', 'Harbor', 'Copper', 'Meadow', 'Falcon', 'Cedar', 'Amber', 'Summit',
  'Willow', 'Bronze', 'Canyon', 'Lantern', 'Marble', 'Orchard', 'Quartz', 'River',
  'Saffron', 'Timber', 'Velvet', 'Anchor', 'Beacon', 'Cobalt', 'Dune', 'Ember',
  'Garnet', 'Hazel', 'Indigo', 'Juniper', 'Kestrel', 'Lagoon', 'Maple', 'Nectar',
];

/**
 * Shape of the generated password: `WordWord####`.
 *
 * Deliberately NOT a random symbol soup, and deliberately not hyphenated:
 *
 *  • The user asked for something simple they can paste. A double-click selects
 *    a single alphanumeric token; a hyphen breaks that selection into pieces, so
 *    `Swift-Harbor-4821` is measurably more annoying to copy than `SwiftHarbor4821`.
 *  • No symbols at all. This value gets written into a shell-quoted `.env.local`
 *    line, and `$`, backtick, quote and backslash are exactly the characters
 *    that turn a working write into a corrupted file or an injected command.
 *  • ~32 x 32 x 10^4 ≈ 10 million combinations, from a CSPRNG. This guards a
 *    single-operator admin page on a preview URL, not a bank; readability is
 *    worth more here than entropy, and the value is regenerable.
 */
export function generateAppPassword(): string {
  const a = WORDS[randomInt(WORDS.length)] as string;
  let b = WORDS[randomInt(WORDS.length)] as string;
  // Never `SwiftSwift1234` — it reads like the generator is broken.
  while (b === a) b = WORDS[randomInt(WORDS.length)] as string;
  const digits = String(randomInt(1000, 10000));
  return `${a}${b}${digits}`;
}

/** A 64-hex-char secret for signing the session cookie. */
export function generateSessionSecret(): string {
  let out = '';
  for (let i = 0; i < 8; i++) out += randomInt(0, 0x100000000).toString(16).padStart(8, '0');
  return out;
}

export interface AppCredentials {
  email: string;
  password: string;
  sessionSecret: string;
}

/**
 * Credentials for one generated app.
 *
 * The email is the USER'S OWN, not a placeholder: they are the operator, it is
 * the address they already know, and it removes one of the two things they would
 * otherwise have to be told. Falls back to a neutral address only when we have
 * no email for them — never to the skill's `owner@example.com`, which is the
 * literal string users have been finding in their apps.
 */
export function buildAppCredentials(userEmail?: string | null): AppCredentials {
  const email = userEmail && userEmail.includes('@') ? userEmail.trim() : 'admin@yourapp.local';
  return { email, password: generateAppPassword(), sessionSecret: generateSessionSecret() };
}

/** Env keys this module owns. The model must not write these itself. */
export const CREDENTIAL_KEYS = ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'SESSION_SECRET'] as const;

/**
 * A shell command that writes the credentials into `<workDir>/.env.local`,
 * replacing any existing values for the three keys and preserving everything
 * else in the file.
 *
 * MERGE, NOT OVERWRITE: `.env.local` is also where the Neon `DATABASE_URL` and
 * `AUTH_SECRET` land (see pipeline.service.ts), and clobbering the file would
 * take the app's database with it.
 *
 * Delegated to the shared builder in `env-file-write.ts` rather than spelling
 * the chain out here, and that is not a tidy-up. This writer and the DSN writer
 * used to stage at the SAME path (`.env.local.next`), so an overlap could land a
 * half-built file; and neither could tell whether its write had actually
 * happened. Both properties — a writer-unique temp path, and a marker proving
 * the keys are in the live file — now come from one place, so they cannot drift
 * apart again. Read that file's header for the production incident.
 *
 * Values are shell-escaped by the builder. `generateAppPassword` guarantees an
 * alphanumeric password and the email is validated to contain `@`, so there is
 * nothing to escape today — the escaping exists so a future change to either
 * generator cannot silently become a shell injection.
 */
export function buildCredentialsEnvScript(workDir: string, creds: AppCredentials): string {
  return buildEnvMergeCommand({
    workDir,
    tempTag: 'creds',
    set: [
      ['ADMIN_EMAIL', creds.email],
      ['ADMIN_PASSWORD', creds.password],
      ['SESSION_SECRET', creds.sessionSecret],
    ],
  });
}

/**
 * The prompt block telling the model the credentials already exist.
 *
 * Phrased as a fact about the workspace rather than as an instruction, because
 * the failure being prevented is a model that helpfully "sets up" auth by
 * writing its own values over these — at which point the user is again holding
 * a password that does not work.
 */
export function renderCredentialsPromptBlock(creds: AppCredentials): string {
  return [
    '',
    '## Sign-in credentials — already provisioned, do not invent your own',
    '',
    'If this app has a sign-in, an admin area, or any protected page, the credentials ALREADY EXIST.',
    'They are written in `.env.local` in the app root, and the user has been shown them:',
    '',
    '```',
    `ADMIN_EMAIL=${creds.email}`,
    'ADMIN_PASSWORD=<already set — read it from process.env, it is not shown here>',
    'SESSION_SECRET=<already set — read it from process.env, it is not shown here>',
    '```',
    '',
    // The email is named, the password and secret are not. The address is not a
    // secret and the sign-in page has to match it exactly; the other two would
    // be copied into every prompt log and token ledger for no benefit, since the
    // code reads them from the environment either way.

    '- Read all three with `process.env`. Do NOT hardcode them, do NOT print them into any page, and do NOT write your own values over them — the user has already been given these exact ones, and replacing them locks them out of their own app.',
    '- Do NOT build a public sign-up / registration route unless the request explicitly asks for user accounts. A single operator signing in needs no users table.',
    '- Do NOT add an auth package. Sign the session cookie with the Web Crypto API so it works in middleware, exactly as the `auth-nextjs` skill shows.',
    `- The sign-in page must accept the email as typed, case-insensitively.`,
    '',
  ].join('\n');
}

/**
 * What the user is told, in the chat, after the build.
 *
 * The password is on its own line and unadorned — no backticks around it, no
 * trailing punctuation — because the user is going to select it and paste it,
 * and every stray character adjacent to it is a chance to paste something that
 * does not work.
 */
export function renderCredentialsChatMessage(creds: AppCredentials): string {
  return [
    '**Your app has a sign-in. Here are your credentials:**',
    '',
    `Email: ${creds.email}`,
    `Password: ${creds.password}`,
    '',
    'Only you can sign in — there is no public sign-up. Keep this password somewhere safe; it is stored in your app\'s `.env.local`, which is not included when you push to GitHub or download the project.',
  ].join('\n');
}
