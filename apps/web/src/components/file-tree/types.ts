/**
 * The explorer's prop and UI-state types.
 *
 * `FileTreeNode` is gone. It was a local copy of the contract's `FileNode` with
 * an extra `extension` field and a docblock claiming it matched
 * `/api/files/:projectId/tree` — a REST route that no longer exists. The tree
 * lives in the store now, typed by the contract, and the extension is derived
 * from the name where it is needed (one call site, in the row's icon).
 */

import type { FileLock } from '@vessel/contract';

export type { FileLock };

export interface FileTreeProps {
  /** Connected workspace socket. Used only to SEND — every reply is handled in
   *  `useWorkspaceSocket` and lands in the store. */
  socket: import('@/lib/socket').Socket;
  /** Open a file in the editor. */
  onFileSelect: (filepath: string) => void;
  /**
   * The workspace lock table, KEYED BY PATH. It was a `FileLock[]` and both
   * this component and every tree item scanned it with `.find()` for every
   * node on every render — O(nodes x locks) per keystroke elsewhere in the app.
   */
  activeLocks: Record<string, FileLock>;
  /** Current user's id, so our OWN lock is not drawn as somebody else's. */
  currentUserId: string;
  /** The file open in the editor, which is not the same as the selection. */
  selectedFile?: string | null;
}

export interface ContextMenuState {
  x: number;
  y: number;
  /** null when the menu was opened on empty space — "new file at the root". */
  path: string | null;
}

/** The one inline input the tree can have open at a time. */
export type EditorState =
  | { mode: 'rename'; path: string; initial: string }
  | {
      mode: 'create';
      /** The directory it will be created in. `''` is the workspace root. */
      parent: string;
      type: 'file' | 'directory';
      initial: string;
    };
