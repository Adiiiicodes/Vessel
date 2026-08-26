// Neon per-app Postgres provisioning (arch-v2 Task 6).
//
// Two provisioning models, chosen by which credentials are set:
//   • PROJECT-per-app (preferred): NEON_ORG_ID set → each generated app gets its
//     OWN Neon PROJECT `app-<projectId>` under the org. Full isolation + clean
//     lifecycle (delete the app ⇒ delete its project).
//   • BRANCH-per-app (legacy): only NEON_PROJECT_ID set → a branch
//     `app-<projectId>` inside one shared project (ported from the earlier Python version).
//
// The resulting connection string (NEON_URL) is the ONLY Neon value the
// generation container ever sees — the admin API key stays infra-side. Both
// paths are idempotent (reuse an existing project/branch by name) and fall back
// to a stub URL when unconfigured so dev/test generations complete without Neon.

import type { FastifyBaseLogger } from 'fastify';

const NEON_API_BASE = 'https://console.neon.tech/api/v2';
const DEFAULT_TIMEOUT_MS = 15000;

interface NeonBranch {
  id?: string;
  name?: string;
  connection_string?: string;
}
interface NeonBranchesResponse {
  branches?: NeonBranch[];
}
interface NeonCreateResponse {
  connection_uris?: Array<{ connection_uri?: string }>;
  branch?: NeonBranch;
  project?: { id?: string; name?: string };
}
interface NeonProject {
  id?: string;
  name?: string;
}
interface NeonProjectsResponse {
  projects?: NeonProject[];
}

export class NeonClient {
  constructor(
    private readonly apiKey: string,
    private readonly projectId: string,
    private readonly orgId = '',
    private readonly log?: FastifyBaseLogger,
  ) {}

  isConfigured(): boolean {
    return this.apiKey.length > 0 && this.projectId.length > 0;
  }

  /** Project-per-app model available (apiKey + orgId). */
  private isProjectModel(): boolean {
    return this.apiKey.length > 0 && this.orgId.length > 0;
  }

  /**
   * Provision this app's dedicated Postgres and return its connection string.
   * Prefers the project-per-app model (NEON_ORG_ID); falls back to the legacy
   * branch model (NEON_PROJECT_ID); returns a stub when neither is configured.
   */
  async provisionForApp(appProjectId: string): Promise<string> {
    if (this.isProjectModel()) return this.projectCreateForApp(appProjectId);
    if (this.isConfigured()) return this.branchCreateForApp(appProjectId);
    this.log?.warn({ appProjectId }, 'neon_not_configured_returning_stub');
    return `postgresql://neon-stub/${appProjectId}`;
  }

  /**
   * Create (or reuse) a dedicated Neon PROJECT `app-<appProjectId>` under the
   * org and return its connection URI. Idempotent: an existing project with the
   * same name is reused (its default db/role connection URI is fetched).
   */
  async projectCreateForApp(appProjectId: string): Promise<string> {
    const name = `app-${appProjectId}`.slice(0, 63);
    if (!this.isProjectModel()) {
      this.log?.warn({ appProjectId }, 'neon_not_configured_returning_stub');
      return `postgresql://neon-stub/${appProjectId}`;
    }

    // Reuse an existing project with this name (idempotent across refines).
    try {
      const listResp = await this.fetchJson(
        `${NEON_API_BASE}/projects?org_id=${encodeURIComponent(this.orgId)}&limit=400`,
        { method: 'GET', headers: this.headers() },
      );
      if (listResp.ok) {
        const data = (await listResp.json()) as NeonProjectsResponse;
        const existing = (data.projects ?? []).find((p) => p.name === name);
        if (existing?.id) {
          const uri = await this.connectionUriForProject(existing.id);
          if (uri) {
            this.log?.info({ name, neonProjectId: existing.id }, 'neon_project_reused');
            return uri;
          }
        }
      }
    } catch (err) {
      this.log?.warn({ err, appProjectId }, 'neon_project_list_failed');
    }

    const resp = await this.fetchJson(`${NEON_API_BASE}/projects`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ project: { name, org_id: this.orgId } }),
    });
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`Neon create project failed: HTTP ${resp.status} ${body.slice(0, 300)}`);
    }
    const data = (await resp.json()) as NeonCreateResponse;
    const uri = data.connection_uris?.[0]?.connection_uri || '';
    if (!uri) {
      throw new Error('Neon API returned no connection_uri for the new project');
    }
    this.log?.info({ name, neonProjectId: data.project?.id }, 'neon_project_created');
    return uri;
  }

  /** Fetch a usable connection URI for an existing project (its default db+owner). */
  private async connectionUriForProject(neonProjectId: string): Promise<string | null> {
    let dbName = 'neondb';
    let roleName = 'neondb_owner';
    try {
      const dbsResp = await this.fetchJson(
        `${NEON_API_BASE}/projects/${neonProjectId}/databases`,
        { method: 'GET', headers: this.headers() },
      );
      if (dbsResp.ok) {
        const d = (await dbsResp.json()) as {
          databases?: Array<{ name?: string; owner_name?: string }>;
        };
        const first = d.databases?.[0];
        if (first?.name) dbName = first.name;
        if (first?.owner_name) roleName = first.owner_name;
      }
    } catch {
      /* fall back to Neon's conventional neondb/neondb_owner */
    }
    try {
      const uriResp = await this.fetchJson(
        `${NEON_API_BASE}/projects/${neonProjectId}/connection_uri` +
          `?database_name=${encodeURIComponent(dbName)}&role_name=${encodeURIComponent(roleName)}&pooled=true`,
        { method: 'GET', headers: this.headers() },
      );
      if (!uriResp.ok) return null;
      const data = (await uriResp.json()) as { uri?: string };
      return data.uri ?? null;
    } catch {
      return null;
    }
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  private async fetchJson(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Create (or reuse) the Neon branch `app-<appProjectId>` and return its
   * connection string. Returns a stub URL when Neon is not configured.
   */
  async branchCreateForApp(appProjectId: string): Promise<string> {
    const branchName = `app-${appProjectId}`;
    if (!this.isConfigured()) {
      this.log?.warn({ appProjectId }, 'neon_not_configured_returning_stub');
      return `postgresql://neon-stub/${appProjectId}`;
    }

    // Reuse an existing branch if one already matches (idempotent).
    try {
      const listResp = await this.fetchJson(
        `${NEON_API_BASE}/projects/${this.projectId}/branches`,
        { method: 'GET', headers: this.headers() },
      );
      if (listResp.ok) {
        const data = (await listResp.json()) as NeonBranchesResponse;
        const existing = (data.branches ?? []).find((b) => b.name === branchName);
        if (existing?.connection_string) {
          this.log?.info({ branchName }, 'neon_branch_reused');
          return existing.connection_string;
        }
      }
    } catch (err) {
      this.log?.warn({ err, appProjectId }, 'neon_branch_list_failed');
    }

    const resp = await this.fetchJson(
      `${NEON_API_BASE}/projects/${this.projectId}/branches`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ branch: { name: branchName } }),
      },
    );
    if (!resp.ok) {
      throw new Error(`Neon create branch failed: HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as NeonCreateResponse;
    const uri =
      data.connection_uris?.[0]?.connection_uri ||
      data.branch?.connection_string ||
      '';
    if (!uri) {
      throw new Error('Neon API returned no connection_uri');
    }
    this.log?.info({ branchName }, 'neon_branch_created');
    return uri;
  }

  /** Delete a Neon branch (cleanup on project deletion). Best-effort. */
  async branchDelete(branchId: string): Promise<void> {
    if (!this.isConfigured()) return;
    try {
      const resp = await this.fetchJson(
        `${NEON_API_BASE}/projects/${this.projectId}/branches/${branchId}`,
        { method: 'DELETE', headers: this.headers() },
      );
      if (!resp.ok) {
        this.log?.warn({ branchId, status: resp.status }, 'neon_branch_delete_failed');
      }
    } catch (err) {
      this.log?.warn({ err, branchId }, 'neon_branch_delete_error');
    }
  }
}
