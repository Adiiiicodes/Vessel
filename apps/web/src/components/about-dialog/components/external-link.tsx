/**
 * External link component that renders the links to portfolio, GitHub, etc.
 * Features:
 * - Plain text links
 * - External URL handling
 * - Accessibility support
 *
 *
 */

import {
  CONTACT_URL,
  GITHUB_URL,
  PORTFOLIO_URL,
  REPO_URL,
  SITE_NAME,
} from '@/lib/constants';

const link = 'rounded-sm text-vessel-accent underline-offset-4 hover:underline';

const ExternalLink = () => (
  <>
    <a
      href={PORTFOLIO_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Visit portfolio website (opens in new tab)"
      className={link}
    >
      My portfolio
    </a>
    <a
      href={GITHUB_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Visit GitHub profile (opens in new tab)"
      className={link}
    >
      GitHub profile
    </a>
    <a
      href={REPO_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Visit the ${SITE_NAME} repository on GitHub (opens in new tab)`}
      className={link}
    >
      {SITE_NAME} on GitHub
    </a>
    <a
      href={CONTACT_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Contact me (opens in new tab)"
      className={link}
    >
      Contact me
    </a>
  </>
);

export { ExternalLink };
