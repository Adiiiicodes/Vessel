// Resolve a project's OWN Neon-branch connection string — LOOKUP ONLY.
//
// This mirrors the reuse path of src/services/neon/neon.client.ts (find the
// existing `app-<projectId>` Neon project/branch by name and fetch its
// connection URI) but DELIBERATELY stops short of the create fallback:
//   • provisionForApp() would CREATE a project/branch when none exists.
//   • This resolver returns null instead — the Database tab must NEVER provision
//     a database for a project that has none (that is the caller's / generation
//     pipeline's job, gated on the app actually having a schema).
//
// Two provisioning models are supported, chosen by which credentials are set,
// exactly as neon.client.ts chooses them:
//   • project-per-app (orgId set, prod default): each app is its own Neon PROJECT
//     named `app-<projectId>`.
//   • branch-per-app (legacy, only projectId set): a branch `app-<projectId>`
//     inside one shared project.
//
// Results are cached briefly so the FE's ~3s poll does not hammer the Neon API.

import type { FastifyBaseLogger } from 'fastify';

const NEON_API_BASE = 'https://console.neon.tech/api/v2';
const REQUEST_TIMEOUT_MS = 12_000;
// A resolved DSN is stable for the life of a project; cache generously.
const POSITIVE_TTL_MS = 5 * 60_000;
// "No database yet" can flip to "has one" the moment the pipeline provisions;
// re-check more often so the tab appears without a long delay.
const NEGATIVE_TTL_MS = 20_000;

export interface NeonConfig {
  apiKey: string;
  projectId: string;
  orgId: string;
}

interface NeonProject {
  id?: string;
  name?: string;
}
interface NeonProjectsResponse {
  projects?: NeonProject[];
}
interface NeonBranch {
  id?: string;
  name?: string;
  connection_string?: string;
}
interface NeonBranchesResponse {
  branches?: NeonBranch[];
}
interface NeonDatabasesResponse {
  databases?: Array<{ name?: string; owner_name?: string }>;
}
interface NeonConnectionUriResponse {
  uri?: string;
}

interface CacheEntry {
  dsn: string | null;
  expiresAt: number;
}

export class NeonDsnResolver {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly config: NeonConfig,
    private readonly log?: FastifyBaseLogger,
  ) {}

  private isProjectModel(): boolean {
    return this.config.apiKey.length > 0 && this.config.orgId.length > 0;
  }
  private isBranchModel(): boolean {
    return this.config.apiKey.length > 0 && this.config.projectId.length > 0;
  }

  /**
   * Return the app's existing branch DSN, or null when the project has no
   * database (or Neon is unconfigured, e.g. dev/test). Never creates anything.
   */
  async resolve(appProjectId: string): Promise<string | null> {
    const cached = this.cache.get(appProjectId);
    if (cached && cached.expiresAt > Date.now()) return cached.dsn;

    let dsn: string | null = null;
    try {
      if (this.isProjectModel()) {
        dsn = await this.lookupProjectModel(appProjectId);
      } else if (this.isBranchModel()) {
        dsn = await this.lookupBranchModel(appProjectId);
      } else {
        // Neon unconfigured — behave as "no database" (dev/test parity with the
        // stub path in neon.client.ts).
        dsn = null;
      }
    } catch (err) {
      this.log?.warn({ err, appProjectId }, 'dbviewer_neon_lookup_failed');
      dsn = null;
    }

    this.cache.set(appProjectId, {
      dsn,
      expiresAt: Date.now() + (dsn ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS),
    });
    return dsn;
  }

  /** Drop any cached DSN for a project (e.g. after a DSN rotation). */
  invalidate(appProjectId: string): void {
    this.cache.delete(appProjectId);
  }

  // ── project-per-app ────────────────────────────────────────────────────────
  private async lookupProjectModel(appProjectId: string): Promise<string | null> {
    // neon.client.ts slices the project name to 63 chars on create; match that
    // so the lookup finds the same project.
    const name = `app-${appProjectId}`.slice(0, 63);
    const listResp = await this.fetchJson(
      `${NEON_API_BASE}/projects?org_id=${encodeURIComponent(this.config.orgId)}&limit=400`,
    );
    if (!listResp.ok) return null;
    const data = (await listResp.json()) as NeonProjectsResponse;
    const existing = (data.projects ?? []).find((p) => p.name === name);
    if (!existing?.id) return null;
    return this.connectionUriForProject(existing.id);
  }

  /** Fetch a usable connection URI for an existing Neon project (default db+owner). */
  private async connectionUriForProject(neonProjectId: string): Promise<string | null> {
    let dbName = 'neondb';
    let roleName = 'neondb_owner';
    try {
      const dbsResp = await this.fetchJson(
        `${NEON_API_BASE}/projects/${neonProjectId}/databases`,
      );
      if (dbsResp.ok) {
        const d = (await dbsResp.json()) as NeonDatabasesResponse;
        const first = d.databases?.[0];
        if (first?.name) dbName = first.name;
        if (first?.owner_name) roleName = first.owner_name;
      }
    } catch {
      /* fall back to Neon's conventional neondb/neondb_owner */
    }
    const uriResp = await this.fetchJson(
      `${NEON_API_BASE}/projects/${neonProjectId}/connection_uri` +
        `?database_name=${encodeURIComponent(dbName)}` +
        `&role_name=${encodeURIComponent(roleName)}&pooled=true`,
    );
    if (!uriResp.ok) return null;
    const data = (await uriResp.json()) as NeonConnectionUriResponse;
    return data.uri ?? null;
  }

  // ── branch-per-app (legacy) ────────────────────────────────────────────────
  private async lookupBranchModel(appProjectId: string): Promise<string | null> {
    const branchName = `app-${appProjectId}`;
    const listResp = await this.fetchJson(
      `${NEON_API_BASE}/projects/${this.config.projectId}/branches`,
    );
    if (!listResp.ok) return null;
    const data = (await listResp.json()) as NeonBranchesResponse;
    const existing = (data.branches ?? []).find((b) => b.name === branchName);
    if (!existing) return null;
    if (existing.connection_string) return existing.connection_string;
    if (!existing.id) return null;
    // Some Neon API responses omit connection_string on the branches list —
    // build a pooled URI for the branch's default db/owner instead.
    const uriResp = await this.fetchJson(
      `${NEON_API_BASE}/projects/${this.config.projectId}/connection_uri` +
        `?database_name=neondb&role_name=neondb_owner` +
        `&branch_id=${encodeURIComponent(existing.id)}&pooled=true`,
    );
    if (!uriResp.ok) return null;
    const uri = (await uriResp.json()) as NeonConnectionUriResponse;
    return uri.uri ?? null;
  }

  private async fetchJson(url: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
