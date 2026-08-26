// Figma file model — identifies a specific frame within a Figma file and
// carries lightweight fetch metadata. The (fileKey, nodeId, fileVersion)
// triple is the cache key for distilled node fetches.

export interface FigmaFileRef {
  fileKey: string;
  /** Canonical colon form, e.g. "1:23". */
  nodeId: string;
}

export interface FigmaFileMeta extends FigmaFileRef {
  /** File name as reported by the Figma API. */
  fileName: string;
  /** Name of the targeted frame node. */
  frameName: string;
  /** Figma file version — bumps on every edit; drives cache invalidation. */
  fileVersion: string;
  /** ISO timestamp of the last successful fetch. */
  fetchedAt: string;
}

/** Redis cache key for a distilled node fetch (TTL ~10 min). */
export function figmaNodeCacheKey(fileKey: string, nodeIds: string, depth: number | undefined, fileVersion?: string): string {
  return `figma:nodes:${fileKey}:${nodeIds}:${depth ?? 'full'}:${fileVersion ?? 'latest'}`;
}
