import { BRAND_NAME } from './brand';

/**
 * Configuration constants for environment, URLs and application settings.
 * Features:
 * - Environment detection
 * - API endpoint URLs
 * - App metadata
 */

export const IS_DEV_ENV =
  process.env.NEXT_PUBLIC_ENV === 'development' ||
  process.env.NODE_ENV === 'development';

export const BASE_CLIENT_URL =
  process.env.NEXT_PUBLIC_CLIENT_URL || 'http://localhost:3000';

/**
 * The edge origin of the TypeScript API — auth, projects, teams, workspaces.
 *
 * There is no `/api` prefix any more: Caddy routes `api.vessel.localhost` to the
 * API directly, so the paths written at each call site (`/auth/login`,
 * `/projects`, `/teams/:id`, `/workspaces/:id/heartbeat`) are the API's own
 * routes rather than routes-behind-a-prefix. The source platform pointed this
 * at `http://localhost:2000/api`.
 */
export const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL || 'https://api.vessel.localhost';

/**
 * The realtime hub's WebSocket endpoint.
 *
 * Derived from the API origin by default — the hub is reached through the same
 * edge host, at `/ws` — because two variables that must agree are one more
 * thing a deploy can get half right. Set NEXT_PUBLIC_WS_URL to override when the
 * hub is somewhere else.
 */
function deriveWsUrl(apiUrl: string): string {
  try {
    const url = new URL(apiUrl);
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    url.pathname = '/ws';
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return 'wss://api.vessel.localhost/ws';
  }
}

export const WS_URL = process.env.NEXT_PUBLIC_WS_URL || deriveWsUrl(API_BASE_URL);

/**
 * The preview lane's DNS suffix.
 *
 * A workspace's dev server is reached at `https://<port>-<workspaceId>` +
 * this — ONE DNS label carrying both the port and the id, because the edge
 * routes `*.live.vessel.localhost` to the preview proxy and the proxy reads the
 * workspace id back out of the Host header. It is a variable rather than a
 * constant because it is a deployment's own domain: `.live.vessel.localhost`
 * here, something public in production, and the API's own
 * `config.preview.hostSuffix` is the same value on the other side.
 */
export const PREVIEW_HOST_SUFFIX =
  process.env.NEXT_PUBLIC_PREVIEW_HOST_SUFFIX || '.live.vessel.localhost';

export const NAME_MAX_LENGTH = 64;

/**
 * THE NAME, IN ONE PLACE.
 *
 * `SITE_NAME` is the bare product name and not a tagline, because it is what the
 * browser tab shows and what the metadata template appends to every other title.
 * The old value was a nine-word tagline, which every page in the application then
 * carried in its tab. `.agent/logs.md` under T093 has it verbatim.
 */
export const SITE_NAME = BRAND_NAME;
export const SITE_DESCRIPTION =
  'A web IDE with a coding agent in the workspace: a VS Code-style workbench, ' +
  'real terminals, a live preview and your team, all in a browser tab.';
export const INVITED_DESCRIPTION =
  'You have been invited to a workspace. Happy coding!';
export const LATENCY_TEST_TITLE = 'Server Latency Test';
export const LATENCY_TEST_DESCRIPTION =
  `Test your latency to the ${BRAND_NAME} server.`;
export const NAME = BRAND_NAME;
export const PORTFOLIO_URL = 'https://nextechdigital.in';
export const CONTACT_URL = 'https://nextechdigital.in/contact';
/**
 * UNVERIFIED. This checkout has no configured git remote (`git remote -v` is
 * empty), so there is nothing to derive the repository URL from and this is the
 * name the project goes by beside the account that owns it. Correct it the first
 * time a remote is added.
 */
export const REPO_URL = 'https://github.com/Adiiiicodes/vessel';
export const GITHUB_URL = 'https://github.com/Adiiiicodes';

export const EDITOR_SETTINGS_KEY = 'editor-settings';

export const PRE_INSTALLED_LIBS = [
  { name: 'Tailwind CSS', version: '4.x' },
  { name: 'Animate.css', version: '4.x' },
  { name: 'AOS', version: '2.x' },
  { name: 'Swiper', version: '11.x' },
  { name: 'HTMX', version: '2.x' },
  { name: 'Lucide Icons', version: '0.x' },
  { name: 'Alpine.js', version: '3.x' },
  { name: 'GSAP', version: '3.x' },
  { name: 'Popper', version: '2.x' },
  { name: 'Tippy.js', version: '6.x' },
  { name: 'React', version: '18.x' },
  { name: 'React DOM', version: '18.x' },
  { name: 'PropTypes', version: '15.x' },
  { name: 'Recharts', version: '2.x' },
  { name: 'Chart.js', version: '4.x' },
  { name: 'Lodash', version: '4.x' },
  { name: 'Day.js', version: '1.x' },
  { name: 'Sortable.js', version: '1.x' },
];
