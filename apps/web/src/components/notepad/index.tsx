/**
 * Main notepad component that provides collaborative Markdown editing.
 * Features:
 * - Collaborative editing: every change is sent to the workspace as it is made
 * - Rich text formatting tools
 * - Markdown syntax support
 * - Image and table insertion
 */

'use client';

import { Suspense } from 'react';
import dynamic from 'next/dynamic';

import type { Socket } from '@/lib/socket';

import { EditorSkeleton } from './components/editor-skeleton';

const DynamicNotepadMain = dynamic(
  () =>
    import('./components/notepad-main').then((mod) => mod.MarkdownEditorMain),
  {
    ssr: false,
    loading: () => <EditorSkeleton />,
  },
);

interface NotepadProps {
  markdown: string;
  socket?: Socket | null;
  /** The workspace the note belongs to — `notepad:update` names it explicitly. */
  workspaceId: string;
  /** The version this note was last known to be at. */
  version: number;
  /** Display name stamped on updates we send. */
  updatedBy: string;
}

const Notepad = ({
  markdown,
  socket,
  workspaceId,
  version,
  updatedBy,
}: NotepadProps) => (
  <Suspense fallback={null}>
    <DynamicNotepadMain
      markdown={markdown}
      socket={socket}
      workspaceId={workspaceId}
      version={version}
      updatedBy={updatedBy}
    />
  </Suspense>
);

export { Notepad };
