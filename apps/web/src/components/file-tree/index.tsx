/**
 * File tree component for project file navigation.
 * Features:
 * - Real-time file tree updates via WebSocket
 * - Context menu for file operations (create, rename, delete)
 * - Lock indicators for files being edited by others
 * - Expandable folder navigation
 */

'use client';

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  FilePlus,
  FolderPlus,
  Pencil,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';

import { ClientEvents, ServerEvents } from '@vessel/contract';

import { cn } from '@/lib/utils';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';

import { FileTreeItem, sortNodes } from './file-tree-item';
import type {
  ContextMenuState,
  FileLock,
  FileTreeNode,
  FileTreeProps,
} from './types';

const FileTree = memo(function FileTree({
  socket,
  onFileSelect,
  activeLocks,
  currentUserId,
  selectedFile,
}: FileTreeProps) {
  const [tree, setTree] = useState<FileTreeNode[]>([]);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(true);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [inputDialog, setInputDialog] = useState<{
    type: 'file' | 'folder' | 'rename';
    parentPath: string;
    currentName?: string;
  } | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [deleteDialog, setDeleteDialog] = useState<FileTreeNode | null>(null);

  const treeContainerRef = useRef<HTMLDivElement>(null);

  // Request file tree on mount and set up listeners
  useEffect(() => {
    if (!socket) return;

    // Request the initial tree. No project id in the frame: the connection is
    // already scoped to one workspace, and an omitted path means its root.
    socket.emit(ClientEvents.FileTree, {});

    // Handle file tree response
    const handleFileTree = (data: { nodes: FileTreeNode[] }) => {
      setTree(data.nodes || []);
      setIsLoading(false);
    };

    // Handle file created. `file:created` is ONE event now — codex emitted the
    // room broadcast and a private `create-file-success` with a different
    // payload, and the actor is in the room, so it received both.
    const handleFileCreated = (data: {
      path: string;
      type: 'file' | 'directory';
      createdBy: { username: string };
    }) => {
      toast.success(`${data.type === 'file' ? 'File' : 'Folder'} created: ${data.path}`);
      // Request fresh tree
      socket.emit(ClientEvents.FileTree, {});
    };

    // Handle file deleted
    const handleFileDeleted = (data: { path: string }) => {
      toast.success(`Deleted: ${data.path}`);
      socket.emit(ClientEvents.FileTree, {});
    };

    // Handle file renamed
    const handleFileRenamed = (data: { from: string; to: string }) => {
      toast.success(`Renamed: ${data.from} → ${data.to}`);
      socket.emit(ClientEvents.FileTree, {});
    };

    // Handle errors
    const handleFileError = (data: {
      operation: string;
      path: string | null;
      code: string;
      message: string;
    }) => {
      toast.error(`${data.operation} failed: ${data.message}`);
    };

    socket.on(ServerEvents.FileTree, handleFileTree);
    socket.on(ServerEvents.FileCreated, handleFileCreated);
    socket.on(ServerEvents.FileDeleted, handleFileDeleted);
    socket.on(ServerEvents.FileRenamed, handleFileRenamed);
    socket.on(ServerEvents.FileError, handleFileError);

    return () => {
      socket.off(ServerEvents.FileTree, handleFileTree);
      socket.off(ServerEvents.FileCreated, handleFileCreated);
      socket.off(ServerEvents.FileDeleted, handleFileDeleted);
      socket.off(ServerEvents.FileRenamed, handleFileRenamed);
      socket.off(ServerEvents.FileError, handleFileError);
    };
  }, [socket]);

  // Toggle folder expansion
  const handleToggleFolder = useCallback((path: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  // Handle context menu
  const handleContextMenu = useCallback(
    (e: React.MouseEvent, node: FileTreeNode) => {
      e.preventDefault();
      e.stopPropagation();
      setContextMenu({ x: e.clientX, y: e.clientY, node });
    },
    [],
  );

  // Close context menu
  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  // Handle create file/folder
  const handleCreate = useCallback(
    (type: 'file' | 'folder') => {
      // If no node, create at root
      if (!contextMenu?.node) {
        setInputDialog({ type, parentPath: '' });
        setInputValue('');
        closeContextMenu();
        return;
      }

      const parentPath =
        contextMenu.node.type === 'directory'
          ? contextMenu.node.path
          : contextMenu.node.path.substring(
              0,
              contextMenu.node.path.lastIndexOf('/'),
            ) || '';

      setInputDialog({ type, parentPath });
      setInputValue('');
      closeContextMenu();
    },
    [contextMenu, closeContextMenu],
  );

  // Handle rename
  const handleRename = useCallback(() => {
    if (!contextMenu?.node) return;

    const parentPath = contextMenu.node.path.substring(
      0,
      contextMenu.node.path.lastIndexOf('/'),
    );

    setInputDialog({
      type: 'rename',
      parentPath,
      currentName: contextMenu.node.name,
    });
    setInputValue(contextMenu.node.name);
    closeContextMenu();
  }, [contextMenu, closeContextMenu]);

  // Handle delete
  const handleDelete = useCallback(() => {
    if (!contextMenu?.node) return;
    setDeleteDialog(contextMenu.node);
    closeContextMenu();
  }, [contextMenu, closeContextMenu]);

  // Submit file/folder creation or rename
  const handleInputSubmit = useCallback(() => {
    if (!inputDialog || !inputValue.trim() || !socket) return;

    const trimmedValue = inputValue.trim();

    if (inputDialog.type === 'rename') {
      const oldPath = `${inputDialog.parentPath}/${inputDialog.currentName}`.replace(
        /^\/+/,
        '',
      );
      const newPath = `${inputDialog.parentPath}/${trimmedValue}`.replace(
        /^\/+/,
        '',
      );
      socket.emit(ClientEvents.FileRename, { from: oldPath, to: newPath });
    } else {
      const path = `${inputDialog.parentPath}/${trimmedValue}`.replace(
        /^\/+/,
        '',
      );
      const type = inputDialog.type === 'file' ? 'file' : 'directory';
      socket.emit(ClientEvents.FileCreate, { path, type });
    }

    setInputDialog(null);
    setInputValue('');
  }, [inputDialog, inputValue, socket]);

  // Confirm delete. `recursive` is required to delete a non-empty directory,
  // and the dialog already knows which kind of node it is asking about.
  const handleDeleteConfirm = useCallback(() => {
    if (!deleteDialog || !socket) return;
    socket.emit(ClientEvents.FileDelete, {
      path: deleteDialog.path,
      recursive: deleteDialog.type === 'directory',
    });
    setDeleteDialog(null);
  }, [deleteDialog, socket]);

  // Refresh file tree
  const handleRefresh = useCallback(() => {
    if (!socket) return;
    setIsLoading(true);
    socket.emit(ClientEvents.FileTree, {});
  }, [socket]);

  // Sort tree nodes
  const sortedTree = useMemo(() => sortNodes(tree), [tree]);

  // Close context menu when clicking outside
  useEffect(() => {
    const handleClickOutside = () => closeContextMenu();
    if (contextMenu) {
      document.addEventListener('click', handleClickOutside);
      return () => document.removeEventListener('click', handleClickOutside);
    }
  }, [contextMenu, closeContextMenu]);

  // Handle create file/folder at root level
  const handleCreateAtRoot = useCallback(
    (type: 'file' | 'folder') => {
      setInputDialog({ type, parentPath: '' });
      setInputValue('');
    },
    [],
  );

  return (
    <div className="flex h-full flex-col bg-[#0d1117]">
      {/* Header */}
      <div className="ide-panel-header flex items-center justify-between px-3 py-2.5">
        <span className="flex items-center gap-x-1.5 text-[11px] font-semibold uppercase tracking-widest text-[#7d8590]">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-[#00e5ff]/70">
            <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>
          </svg>
          Explorer
        </span>
        <div className="flex items-center gap-0.5">
          <button
            onClick={() => handleCreateAtRoot('file')}
            className="rounded-md p-1.5 text-[#7d8590] transition-all hover:bg-white/[0.06] hover:text-[#e6edf3]"
            aria-label="New file"
            title="New File"
          >
            <FilePlus className="size-3.5" />
          </button>
          <button
            onClick={() => handleCreateAtRoot('folder')}
            className="rounded-md p-1.5 text-[#7d8590] transition-all hover:bg-white/[0.06] hover:text-[#e6edf3]"
            aria-label="New folder"
            title="New Folder"
          >
            <FolderPlus className="size-3.5" />
          </button>
          <button
            onClick={handleRefresh}
            className="rounded-md p-1.5 text-[#7d8590] transition-all hover:bg-white/[0.06] hover:text-[#e6edf3]"
            aria-label="Refresh file tree"
            title="Refresh"
          >
            <RefreshCw
              className={cn('size-3.5', isLoading && 'animate-spin')}
            />
          </button>
        </div>
      </div>

      {/* Tree */}
      <ScrollArea className="flex-1">
        <div
          ref={treeContainerRef}
          className="py-1 min-h-[200px]"
          role="tree"
          aria-label="File explorer"
          onContextMenu={(e) => {
            // Allow context menu on empty space to create at root
            if ((e.target as HTMLElement).closest('[role="treeitem"]') === null) {
              e.preventDefault();
              setContextMenu({ x: e.clientX, y: e.clientY, node: null });
            }
          }}
        >
          {isLoading ? (
            <div className="px-3 py-4 text-xs text-[#7d8590]/60">
              <div className="flex items-center gap-2">
                <div className="size-3 animate-spin rounded-full border border-[#00e5ff]/30 border-t-[#00e5ff]"/>
                Loading files...
              </div>
            </div>
          ) : sortedTree.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-3 py-8 text-center">
              <div className="mb-3 rounded-xl bg-white/[0.03] p-3">
                <FilePlus className="size-6 text-[#7d8590]/40" />
              </div>
              <p className="text-xs font-medium text-[#7d8590]/80 mb-1">No files yet</p>
              <p className="text-[11px] text-[#7d8590]/50 mb-4">
                Create a file to get started
              </p>
              <div className="flex gap-2">
                <button
                  onClick={() => handleCreateAtRoot('file')}
                  className="flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-[11px] text-[#e6edf3] transition-all hover:border-[#00e5ff]/20 hover:bg-[#00e5ff]/10 hover:text-[#00e5ff]"
                >
                  <FilePlus className="size-3" />
                  New File
                </button>
                <button
                  onClick={() => handleCreateAtRoot('folder')}
                  className="flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.04] px-3 py-1.5 text-[11px] text-[#e6edf3] transition-all hover:border-[#00e5ff]/20 hover:bg-[#00e5ff]/10 hover:text-[#00e5ff]"
                >
                  <FolderPlus className="size-3" />
                  New Folder
                </button>
              </div>
            </div>
          ) : (
            sortedTree.map((node) => {
              const lock = activeLocks.find((l) => l.path === node.path);
              const isLocked =
                lock !== undefined && lock.lockedBy.userId !== currentUserId;
              const lockedByUsername = lock ? lock.lockedBy.username : null;

              return (
                <FileTreeItem
                  key={node.path}
                  node={node}
                  depth={0}
                isSelected={selectedFile === node.path}
                isLocked={isLocked}
                lockedByUsername={lockedByUsername}
                onSelect={() => onFileSelect(node.path)}
                onContextMenu={handleContextMenu}
                expandedFolders={expandedFolders}
                onToggleFolder={handleToggleFolder}
                selectedFile={selectedFile}
                  onFileSelect={onFileSelect}
                  activeLocks={activeLocks}
                  currentUserId={currentUserId}
                />
              );
            })
          )}
        </div>
      </ScrollArea>

      {/* Context Menu (using DropdownMenu for positioning) */}
      {contextMenu && (
        <div
          className="fixed z-50"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <DropdownMenu open onOpenChange={(open) => !open && closeContextMenu()}>
            <DropdownMenuTrigger className="sr-only">Menu</DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-40">
              <DropdownMenuItem onClick={() => handleCreate('file')}>
                <FilePlus className="mr-2 size-4" />
                New File
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => handleCreate('folder')}>
                <FolderPlus className="mr-2 size-4" />
                New Folder
              </DropdownMenuItem>
              {contextMenu.node && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={handleRename}>
                    <Pencil className="mr-2 size-4" />
                    Rename
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleDelete}
                    className="text-destructive focus:text-destructive"
                  >
                    <Trash2 className="mr-2 size-4" />
                    Delete
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}

      {/* Input Dialog for new file/folder/rename */}
      <AlertDialog
        open={inputDialog !== null}
        onOpenChange={(open) => !open && setInputDialog(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {inputDialog?.type === 'rename'
                ? 'Rename'
                : inputDialog?.type === 'file'
                  ? 'New File'
                  : 'New Folder'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {inputDialog?.type === 'rename'
                ? 'Enter the new name'
                : `Enter the name for the new ${inputDialog?.type}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            placeholder={inputDialog?.type === 'folder' ? 'folder-name' : 'filename.ext'}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleInputSubmit();
              if (e.key === 'Escape') setInputDialog(null);
            }}
            autoFocus
          />
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleInputSubmit}>
              {inputDialog?.type === 'rename' ? 'Rename' : 'Create'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Confirmation Dialog */}
      <AlertDialog
        open={deleteDialog !== null}
        onOpenChange={(open) => !open && setDeleteDialog(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleteDialog?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This action cannot be undone. This will permanently delete{' '}
              {deleteDialog?.type === 'directory'
                ? 'this folder and all its contents'
                : 'this file'}
              .
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteConfirm}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
});

export { FileTree };
export type { FileLock, FileTreeNode, FileTreeProps };
