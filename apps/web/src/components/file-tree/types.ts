/**
 * Type definitions for the file tree component.
 * Matches backend file tree structure from /api/files/:projectId/tree
 */

export interface FileTreeNode {
  /** File or folder name */
  name: string;
  /** Type of node */
  type: 'file' | 'directory';
  /** Full path from project root */
  path: string;
  /** Child nodes for directories */
  children?: FileTreeNode[];
  /** File size in bytes (files only) */
  size?: number;
  /** File extension without dot (files only) */
  extension?: string;
}

/**
 * The lock shape is the contract's, not a local copy: `{ path, lockedBy:
 * ActorRef, connectionId, acquiredAt }`. The local version named the path
 * `filename` and made `lockedBy` a bare user id, which is why the tree rendered
 * a uuid where it meant to render a username.
 */
export type { FileLock } from '@vessel/contract';

export interface FileTreeProps {
  /** Connected workspace socket */
  socket: import('@/lib/socket').Socket;
  /** Callback when a file is selected */
  onFileSelect: (filepath: string) => void;
  /**
   * The workspace lock table, KEYED BY PATH. It was a `FileLock[]` and both
   * this component and every tree item scanned it with `.find()` for every
   * node on every render — O(nodes x locks) per keystroke elsewhere in the app.
   */
  activeLocks: Record<string, import('@vessel/contract').FileLock>;
  /** Current user's ID for lock comparison */
  currentUserId: string;
  /** Currently selected file path */
  selectedFile?: string | null;
}

export interface FileTreeItemProps {
  /** Tree node data */
  node: FileTreeNode;
  /** Nesting depth for indentation */
  depth: number;
  /** Whether this item is currently selected */
  isSelected: boolean;
  /** Whether this file is locked by another user */
  isLocked: boolean;
  /** Username of lock holder if locked */
  lockedByUsername: string | null;
  /** Click handler for selection */
  onSelect: () => void;
  /** Context menu handler */
  onContextMenu: (e: React.MouseEvent, node: FileTreeNode) => void;
  /** Set of expanded folder paths */
  expandedFolders: Set<string>;
  /** Toggle folder expansion */
  onToggleFolder: (path: string) => void;
  /** Currently selected file path */
  selectedFile?: string | null;
  /** Handler to select a file (for recursive rendering) */
  onFileSelect: (filepath: string) => void;
  /** The workspace lock table, keyed by path, for child items */
  activeLocks: Record<string, import('@vessel/contract').FileLock>;
  /** Current user ID for lock comparison */
  currentUserId: string;
}

export interface ContextMenuState {
  x: number;
  y: number;
  node: FileTreeNode | null;
}
