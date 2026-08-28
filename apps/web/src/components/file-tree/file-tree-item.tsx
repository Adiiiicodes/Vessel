/**
 * One row of the explorer, and the input that edits one.
 *
 * The row is NOT focusable. A tree is one tab stop with an
 * `aria-activedescendant` (see `./index.tsx`), so the focus ring here is drawn
 * rather than owned — `data-focused` and a border, not `:focus`. Making every
 * row a tab stop puts a thousand-file workspace between the explorer and the
 * editor for anyone tabbing through the page.
 *
 * SELECTION AND ACTIVE ARE DIFFERENT THINGS and the row shows both. `active` is
 * the file open in the editor; `selected` is what a Delete or a context menu
 * would act on. They are usually the same row and occasionally are not — a
 * shift-selection of six files while one of them is open in a tab is exactly
 * the case where conflating them deletes the wrong thing.
 */

'use client';

import { useEffect, useRef, useState } from 'react';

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

import type { TreeRow } from './rows';

/** The extension, from the name. The contract's `FileNode` does not carry one. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function getFileIcon(name: string) {
  switch (extensionOf(name)) {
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
}

const indent = (depth: number) => 12 + depth * 12;

interface FileTreeItemProps {
  row: TreeRow;
  expanded: boolean;
  /** The file currently open in the editor. */
  active: boolean;
  /** Where the keyboard is. */
  focused: boolean;
  /** Part of the current selection — what Delete would act on. */
  selected: boolean;
  /** Non-null when SOMEONE ELSE holds the lock. */
  lockedByUsername: string | null;
  onClick(row: TreeRow, event: React.MouseEvent): void;
  onContextMenu(event: React.MouseEvent): void;
}

export function FileTreeItem({
  row,
  expanded,
  active,
  focused,
  selected,
  lockedByUsername,
  onClick,
  onContextMenu,
}: FileTreeItemProps) {
  const isFolder = row.node.type === 'directory';

  return (
    <div
      role="treeitem"
      id={`tree-row-${row.node.path}`}
      data-testid={`tree-row-${row.node.path}`}
      data-focused={focused ? 'true' : 'false'}
      data-selected={selected ? 'true' : 'false'}
      aria-level={row.depth + 1}
      aria-selected={selected}
      aria-expanded={isFolder ? expanded : undefined}
      aria-label={
        lockedByUsername
          ? `${row.node.name}, locked by ${lockedByUsername}`
          : row.node.name
      }
      onClick={(event) => onClick(row, event)}
      onContextMenu={onContextMenu}
      style={{ paddingLeft: indent(row.depth) }}
      className={cn(
        'group flex cursor-pointer select-none items-center gap-1.5 py-[5px] pr-2 text-[13px] transition-colors',
        'hover:bg-white/[0.04]',
        selected && 'bg-white/[0.06]',
        active && 'bg-vessel-accent/[0.08] text-vessel-text',
        !active && !selected && 'text-vessel-dim',
        focused && 'ring-1 ring-inset ring-vessel-accent/50',
        active && 'border-r-2 border-vessel-accent',
      )}
    >
      {isFolder ? (
        <>
          <ChevronRight
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
              expanded && 'rotate-90',
            )}
          />
          {expanded ? (
            <FolderOpen className="size-4 shrink-0 text-amber-400" />
          ) : (
            <Folder className="size-4 shrink-0 text-amber-400" />
          )}
        </>
      ) : (
        <>
          <span className="size-3.5" />
          {getFileIcon(row.node.name)}
        </>
      )}

      <span className="truncate">{row.node.name}</span>

      {/*
        The holder's NAME, not a padlock with the name hidden in a tooltip. The
        question a lock badge answers is "who do I go and ask", and a tooltip
        answers it only for someone who already suspected the answer was there.
      */}
      {lockedByUsername && (
        <span
          data-testid={`tree-lock-${row.node.path}`}
          className="ml-auto flex shrink-0 items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300/90"
        >
          <Lock className="size-2.5" aria-hidden="true" />
          {lockedByUsername}
        </span>
      )}
    </div>
  );
}

/**
 * The inline input for a rename or a new file.
 *
 * A DIALOG WAS THE WRONG SHAPE. Renaming used to open an AlertDialog with a
 * text field and Cancel/Rename buttons, which is three interactions and a modal
 * for a thing every file explorer does in place. The selection is preserved on
 * open — the whole name, minus the extension for a file, which is what F2 does
 * everywhere and what makes renaming `page.tsx` to `layout.tsx` one word rather
 * than two.
 */
export function InlineEditor({
  depth,
  initial,
  testid,
  onCommit,
  onCancel,
}: {
  depth: number;
  initial: string;
  testid: string;
  onCommit(name: string): void;
  onCancel(): void;
}) {
  const [value, setValue] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Set once the value has left through Enter, so blur does not send it twice. */
  const done = useRef(false);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    const dot = initial.lastIndexOf('.');
    if (dot > 0) input.setSelectionRange(0, dot);
    else input.select();
  }, [initial]);

  return (
    <div
      style={{ paddingLeft: indent(depth) }}
      className="flex items-center gap-1.5 py-[3px] pr-2"
    >
      <span className="size-3.5" />
      <input
        ref={inputRef}
        data-testid={testid}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          // The tree's own keyboard handler must not see these: ArrowLeft in a
          // text field moves the caret, not the selection.
          event.stopPropagation();
          if (event.key === 'Enter') {
            done.current = true;
            onCommit(value);
          }
          if (event.key === 'Escape') {
            done.current = true;
            onCancel();
          }
        }}
        onBlur={() => {
          if (done.current) return;
          done.current = true;
          // Clicking away COMMITS, the way it does in a file manager. An empty
          // value is the cancel — `onCommit` refuses a blank name.
          onCommit(value);
        }}
        spellCheck={false}
        autoComplete="off"
        className="min-w-0 flex-1 rounded border border-vessel-accent/40 bg-vessel-surface px-1.5 py-0.5 text-[13px] text-vessel-text outline-none"
      />
    </div>
  );
}
