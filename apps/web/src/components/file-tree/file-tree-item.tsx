/**
 * Individual file tree item component with recursive rendering.
 * Features:
 * - File/folder icons based on extension
 * - Lock indicators for files locked by others
 * - Expandable folders with chevron animation
 * - Selection highlighting
 */

'use client';

import { memo } from 'react';

import {
  ChevronRight,
  File,
  FileCode,
  FileJson,
  FileText,
  FileType,
  Folder,
  FolderOpen,
  Lock,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';

import type { FileTreeItemProps, FileTreeNode } from './types';

/** Get the appropriate icon for a file based on extension */
const getFileIcon = (extension?: string) => {
  switch (extension?.toLowerCase()) {
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
      return <FileCode className="size-4 text-blue-400" />;
    case 'py':
      return <FileCode className="size-4 text-yellow-400" />;
    case 'json':
      return <FileJson className="size-4 text-amber-400" />;
    case 'md':
    case 'mdx':
      return <FileText className="size-4 text-gray-400" />;
    case 'css':
    case 'scss':
    case 'less':
      return <FileType className="size-4 text-pink-400" />;
    case 'html':
      return <FileCode className="size-4 text-orange-400" />;
    default:
      return <File className="size-4 text-muted-foreground" />;
  }
};

const FileTreeItem = memo(function FileTreeItem({
  node,
  depth,
  isSelected,
  isLocked,
  lockedByUsername,
  onSelect,
  onContextMenu,
  expandedFolders,
  onToggleFolder,
  selectedFile,
  onFileSelect,
  activeLocks,
  currentUserId,
}: FileTreeItemProps) {
  const isFolder = node.type === 'directory';
  const isExpanded = expandedFolders.has(node.path);

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isFolder) {
      onToggleFolder(node.path);
    } else {
      onSelect();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (isFolder) {
        onToggleFolder(node.path);
      } else {
        onSelect();
      }
    }
  };

  const paddingLeft = 12 + depth * 12;

  return (
    <div role="treeitem" aria-selected={isSelected} aria-expanded={isFolder ? isExpanded : undefined}>
      <div
        className={cn(
          'group flex cursor-pointer items-center gap-1.5 py-[5px] pr-2 text-[13px] transition-all duration-150',
          'hover:bg-white/[0.04]',
          isSelected && 'bg-[#00e5ff]/[0.08] text-[#e6edf3] border-r-2 border-[#00e5ff]',
          !isSelected && 'text-[#b1bac4]',
          isLocked && !isSelected && 'opacity-50',
        )}
        style={{ paddingLeft }}
        onClick={handleClick}
        onContextMenu={(e) => onContextMenu(e, node)}
        onKeyDown={handleKeyDown}
        tabIndex={0}
        role="button"
        aria-label={`${node.name}${isLocked ? `, locked by ${lockedByUsername}` : ''}`}
      >
        {isFolder ? (
          <>
            <ChevronRight
              className={cn(
                'size-3.5 shrink-0 text-muted-foreground transition-transform duration-200',
                isExpanded && 'rotate-90',
              )}
            />
            {isExpanded ? (
              <FolderOpen className="size-4 shrink-0 text-amber-400" />
            ) : (
              <Folder className="size-4 shrink-0 text-amber-400" />
            )}
          </>
        ) : (
          <>
            <span className="size-3.5" /> {/* Spacer for alignment */}
            {getFileIcon(node.extension)}
          </>
        )}

        <span className="truncate">{node.name}</span>

        {isLocked && (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Lock className="ml-auto size-3 shrink-0 text-amber-500" />
              </TooltipTrigger>
              <TooltipContent>
                <p>Locked by {lockedByUsername}</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
      </div>

      {/* Render children for expanded folders */}
      {isFolder && isExpanded && node.children && (
        <div role="group">
          {sortNodes(node.children).map((child) => {
            const childLock = activeLocks.find((l) => l.path === child.path);
            const childIsLocked =
              childLock !== undefined && childLock.lockedBy.userId !== currentUserId;
            const childLockedByUsername = childLock
              ? childLock.lockedBy.username
              : null;

            return (
              <FileTreeItem
                key={child.path}
                node={child}
                depth={depth + 1}
                isSelected={selectedFile === child.path}
                isLocked={childIsLocked}
                lockedByUsername={childLockedByUsername}
                onSelect={() => onFileSelect(child.path)}
                onContextMenu={onContextMenu}
                expandedFolders={expandedFolders}
                onToggleFolder={onToggleFolder}
                selectedFile={selectedFile}
                onFileSelect={onFileSelect}
                activeLocks={activeLocks}
                currentUserId={currentUserId}
              />
            );
          })}
        </div>
      )}
    </div>
  );
});

/** Sort nodes: folders first, then alphabetically */
function sortNodes(nodes: FileTreeNode[]): FileTreeNode[] {
  return [...nodes].sort((a, b) => {
    if (a.type === 'directory' && b.type !== 'directory') return -1;
    if (a.type !== 'directory' && b.type === 'directory') return 1;
    return a.name.localeCompare(b.name);
  });
}

export { FileTreeItem, sortNodes };
