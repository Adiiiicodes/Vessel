/**
 * One row of the explorer, and the input that edits one.
 *
 * The row is NOT focusable. A tree is one tab stop with an
 * `aria-activedescendant` (see `./index.tsx`), so the focus ring here is drawn
 * rather than owned — `data-focused` and a ring that shows while the TREE holds
 * the focus (`group-focus/tree`), not `:focus` on the row. Making every row a
 * tab stop puts a thousand-file workspace between the explorer and the editor
 * for anyone tabbing through the page.
 *
 * SELECTION AND ACTIVE ARE DIFFERENT THINGS and the row shows both. `active` is
 * the file open in the editor; `selected` is what a Delete or a context menu
 * would act on. They are usually the same row and occasionally are not — a
 * shift-selection of six files while one of them is open in a tab is exactly
 * the case where conflating them deletes the wrong thing. So they are two
 * steps of the same ink: the selection is the full tint of a `.list-row`, and
 * the open file is the lighter one with its name at full strength.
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

import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

import type { TreeRow } from './rows';

/** The extension, from the name. The contract's `FileNode` does not carry one. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** Every icon in the tree is the same muted ink: the SHAPE says what a file is. */
const ICON = 'size-4 shrink-0 text-vessel-muted';

function getFileIcon(name: string) {
  switch (extensionOf(name)) {
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'py':
    case 'html':
      return <FileCode className={ICON} />;
    case 'json':
      return <FileJson className={ICON} />;
    case 'md':
    case 'mdx':
      return <FileText className={ICON} />;
    case 'css':
    case 'scss':
    case 'less':
      return <FileType className={ICON} />;
    default:
      return <File className={ICON} />;
  }
}

/**
 * A row's left padding. The tree is inset 6px from the side bar (`px-1.5` on
 * the container, so a row's tint has a rounded end to sit in), which puts a
 * root-level row's content 12px from the edge — under the view header's title —
 * and every level 12px further in.
 */
const indent = (depth: number) => 6 + depth * 12;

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
        // `aria-selected` is what tints a `.list-row`, so the selection needs
        // no class of its own here.
        'list-row h-7 cursor-pointer select-none gap-1.5',
        active && 'bg-vessel-text/[0.06] font-medium text-vessel-text',
        focused &&
          'group-focus-visible/tree:ring-2 group-focus-visible/tree:ring-inset group-focus-visible/tree:ring-vessel-accent',
      )}
    >
      {isFolder ? (
        <>
          <ChevronRight
            className={cn(
              'size-3.5 shrink-0 text-vessel-muted transition-transform duration-200 ease-spring',
              expanded && 'rotate-90',
            )}
          />
          {expanded ? <FolderOpen className={ICON} /> : <Folder className={ICON} />}
        </>
      ) : (
        <>
          <span className="size-3.5 shrink-0" />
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
          className="chip ml-auto shrink-0 bg-vessel-warn/15 text-vessel-text [&>svg]:text-vessel-warn"
        >
          <Lock className="size-3" aria-hidden="true" />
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
    <div style={{ paddingLeft: indent(depth) }} className="flex h-7 items-center gap-1.5 pr-2">
      <span className="size-3.5 shrink-0" />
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
        className="chrome-input h-7 min-w-0 flex-1 px-2"
      />
    </div>
  );
}

const SKELETON_NAMES = ['w-24', 'w-32', 'w-20', 'w-28', 'w-36', 'w-16', 'w-28', 'w-24'];

/**
 * What the tree shows until the first listing arrives: eight rows with the
 * boxes of a real one (the chevron's gap, an icon, a name) at a real row's
 * height, so nothing moves when the rows replace them.
 */
export function TreeSkeleton() {
  return (
    <div>
      <span className="sr-only">Loading files…</span>
      {SKELETON_NAMES.map((width, i) => (
        <div
          key={i}
          style={{ paddingLeft: indent(0) }}
          className="flex h-7 items-center gap-1.5"
        >
          <span className="size-3.5 shrink-0" />
          <Skeleton className="size-4 shrink-0 rounded" />
          <Skeleton className={cn('h-3', width)} />
        </div>
      ))}
    </div>
  );
}
