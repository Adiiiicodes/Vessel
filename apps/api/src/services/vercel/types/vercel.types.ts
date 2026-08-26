export interface VercelInstallation {
  id: string;
  userId: string;
  vercelUserId: string;
  vercelUsername: string;
  vercelEmail: string | null;
  teamId: string | null;
  accessTokenEncrypted: string;
  status: 'active' | 'disconnected';
  connectedAt: Date;
  updatedAt: Date;
}

export interface VercelProject {
  id: string;
  userId: string;
  projectId: string;           // internal
  vercelProjectId: string;     // prj_xxx
  vercelProjectName: string;
  githubRepoFullName: string;
  framework: string | null;
  rootDirectory: string;
  createdAt: Date;
}

export interface VercelDeployment {
  id: string;
  userId: string;
  projectId: string;
  vercelProjectId: string;
  vercelDeploymentId: string;
  deploymentUrl: string | null;
  gitCommitSha: string | null;
  gitBranch: string | null;
  status: 'QUEUED' | 'BUILDING' | 'READY' | 'ERROR' | 'CANCELED';
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// Vercel API response shapes
export interface VercelUserProfile {
  uid: string;
  username: string;
  email: string;
}

export interface VercelOAuthTokenResponse {
  access_token: string;
  token_type: string;
  installation_id?: string;
  user_id: string;
  team_id?: string;
}

export interface VercelProjectResponse {
  id: string;            // "prj_xxx"
  name: string;
  framework: string | null;
  link?: {
    type: string;
    repo: string;
    repoId: number;
    org: string;
    gitCredentialId: string;
  };
}

export interface VercelDeploymentResponse {
  uid: string;           // "dpl_xxx"
  url: string;
  state: 'QUEUED' | 'BUILDING' | 'READY' | 'ERROR' | 'CANCELED';
  meta?: {
    githubCommitSha?: string;
    githubCommitRef?: string;
  };
  errorMessage?: string;
}

export type VercelFramework = 'vite' | 'nextjs' | 'create-react-app' | null;

export interface StatusResult {
  connected: boolean;
  username?: string;
  email?: string;
  teamId?: string | null;
  connectedAt?: Date;
}

export interface DeployResult {
  vercelProjectId: string;
  vercelDeploymentId: string;
  deploymentUrl: string;
  status: VercelDeploymentResponse['state'];
}
