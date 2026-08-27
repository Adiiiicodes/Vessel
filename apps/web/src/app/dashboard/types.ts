/**
 * Types matching the backend /api/teams and /api/projects response shapes.
 *
 * These are intentionally co-located with the dashboard feature rather than
 * placed in @/types — they map 1:1 to backend REST responses and may
 * evolve independently of the shared real-time collaboration types used by
 * Track B.
 */

// ── Team ─────────────────────────────────────────────────────────────

export type MemberRole = 'owner' | 'admin' | 'member';

export interface TeamMember {
  userId: string;
  username?: string;
  email?: string;
  role: MemberRole;
  joinedAt: string;
}

export interface Team {
  teamId: string;
  name: string;
  members: TeamMember[];
  projects: string[];
  createdAt: string;
  lastActive: string;
}

// ── Project ──────────────────────────────────────────────────────────

export type ContainerStatus =
  | 'creating'
  | 'running'
  | 'paused'
  | 'stopped'
  | 'error'
  | 'not-assigned';

export type ProjectType =
  | 'python'
  | 'nodejs'
  | 'nextjs'
  | 'c'
  | 'cpp'
  | 'csharp'
  | 'java'
  | 'react'
  | 'angular'
  | 'go'
  | 'ruby'
  | 'php'
  | 'htmlcss'
  | 'kotlin'
  | 'django';

export interface ProjectContainer {
  containerId: string | null;
  containerName: string | null;
  imageName: string | null;
  status: ContainerStatus;
  assignedAt: string | null;
  lastUsed: string | null;
  hostPort: number | null;
  internalPort: number | null;
  error: string | null;
}

export interface Project {
  projectId: string;
  name: string;
  type: ProjectType;
  teamId: string;
  createdBy: string;
  createdAt: string;
  lastAccessed: string;
  container: ProjectContainer;
  activeSessionCount?: number;
  activeTeammateCount?: number;
  canForceStop?: boolean;
}

// ── API response wrappers ────────────────────────────────────────────

export interface TeamsResponse {
  teams: Team[];
}

export interface TeamResponse {
  team: Team;
}

export interface ProjectsResponse {
  projects: Project[];
}

export interface ProjectResponse {
  project: Project;
}

export interface AddMemberResponse {
  message: string;
  member: {
    userId: string;
    username: string;
    email: string;
    role: MemberRole;
  };
}
