// Ingestion types — the file-access abstraction the static analyzer reads
// through (container-backed in production, in-memory in tests), plus re-exports
// of the AnalysisResult contract (canonically defined in partial-gen.types.ts,
// so there is exactly one definition).

export type {
    AnalysisResult,
    StackInfo,
    Workspace,
    WorkspaceKind,
    RouteInfo,
    ClientCall,
    DbTable,
    AuthInfo,
    PresentInventory,
    MissingItem,
    RuntimeInfo,
    RuntimeHealth,
    ProjectType,
    PartialScope,
} from '../generation/types/partial-gen.types.js';

/**
 * Read-only view of a cloned repository's files. Paths are POSIX-relative to the
 * repo root (no leading slash). Implementations are expected to already exclude
 * heavy/uninteresting dirs (.git, node_modules, build outputs) and cap counts.
 */
export interface RepoFileSystem {
    /** All (already filtered/capped) file paths in the repo. */
    listFiles(): Promise<string[]>;
    /** UTF-8 contents of a file, or null if missing / unreadable / binary. */
    readFile(relPath: string): Promise<string | null>;
}
