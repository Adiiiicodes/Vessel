export class VercelNotConnectedError extends Error {
  constructor(message = 'Vercel account not connected') {
    super(message);
    this.name = 'VercelNotConnectedError';
  }
}

export class VercelApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = 'VercelApiError';
  }
}

export class VercelNoGitHubRepoError extends Error {
  constructor(message = 'No GitHub repo linked to this project. Push to GitHub first.') {
    super(message);
    this.name = 'VercelNoGitHubRepoError';
  }
}
