// Commit model — represents a Git commit created via the GitHub Data API

export interface CommitAuthor {
  name: string;
  email: string;
  date: string; // ISO 8601
}

export interface CommitTreeEntry {
  path: string;
  mode: '100644' | '100755' | '040000' | '160000' | '120000';
  type: 'blob' | 'tree' | 'commit';
  sha: string;
}

export interface GitCommit {
  sha: string;
  commitUrl: string;
  message: string;
  author: CommitAuthor;
  committer: CommitAuthor;
  filesChanged: number;
  repoFullName: string;
  branch: string;
  createdAt: Date;
}
