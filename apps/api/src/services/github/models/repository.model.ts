// Repository model — represents a GitHub repository linked to a CC project

export interface RepositoryVisibility {
  isPrivate: boolean;
  fork: boolean;
  archived: boolean;
}

export interface RepositoryLinks {
  htmlUrl: string;
  cloneUrl: string;
  sshUrl?: string;
}

export interface LinkedRepository {
  id: string; // internal UUID
  githubRepoId: number;
  name: string;
  fullName: string;
  visibility: RepositoryVisibility;
  links: RepositoryLinks;
  defaultBranch: string;
  projectId: string | null;
  createdAt: Date;
}
