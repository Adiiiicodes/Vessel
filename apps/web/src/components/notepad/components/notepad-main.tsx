/**
 * Collaborative Markdown notepad with a reliable, always-visible toolbar.
 * This keeps styling simple and avoids the brittle hashed class overrides
 * that were hiding the toolbar in some environments.
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  AdmonitionDirectiveDescriptor,
  BlockTypeSelect,
  BoldItalicUnderlineToggles,
  codeBlockPlugin,
  codeMirrorPlugin,
  CodeToggle,
  CreateLink,
  diffSourcePlugin,
  DiffSourceToggleWrapper,
  directivesPlugin,
  headingsPlugin,
  imagePlugin,
  InsertAdmonition,
  InsertCodeBlock,
  InsertImage,
  InsertTable,
  InsertThematicBreak,
  linkDialogPlugin,
  linkPlugin,
  listsPlugin,
  ListsToggle,
  markdownShortcutPlugin,
  MDXEditor,
  quotePlugin,
  Separator,
  StrikeThroughSupSubToggles,
  tablePlugin,
  thematicBreakPlugin,
  toolbarPlugin,
  UndoRedo,
  type MDXEditorMethods,
} from '@mdxeditor/editor';
import { githubDark, githubLight } from '@uiw/codemirror-theme-github';
import { useTheme } from 'next-themes';
import type { Socket } from '@/lib/socket';

import {
  ClientEvents,
  ServerEvents,
  type NotepadUpdateBroadcastPayload,
} from '@vessel/contract';

import { cn } from '@/lib/utils';

import { codeBlockLanguages } from '../constants';
import { OpenNoteBtn } from './open-note-btn';
import { SaveNoteBtn } from './save-note-btn';

import '@mdxeditor/editor/style.css';
import '@radix-ui/colors/mauve-dark.css';

interface MarkdownEditorProps {
  markdown: string;
  socket?: Socket | null;
  workspaceId: string;
  version: number;
  updatedBy: string;
}

const MarkdownEditorMain = ({
  markdown,
  socket,
  workspaceId,
  version,
  updatedBy,
}: MarkdownEditorProps) => {
  const { resolvedTheme } = useTheme();
  const [key, setKey] = useState(0);

  const markdownEditorRef = useRef<MDXEditorMethods>(null);
  const contentRef = useRef(markdown);
  const isRemoteUpdateRef = useRef(false);
  // The version this client believes the note is at. The source platform's
  // `note-update` carried a bare content string in both directions, so two
  // people typing was
  // last-writer-wins and the loser could not tell. The version is what lets an
  // older update be rejected instead of silently applied.
  const versionRef = useRef(version);

  const plugins = useMemo(
    () => [
      listsPlugin(),
      quotePlugin(),
      headingsPlugin(),
      linkPlugin(),
      linkDialogPlugin(),
      tablePlugin(),
      thematicBreakPlugin(),
      codeBlockPlugin({ defaultCodeBlockLanguage: '' }),
      markdownShortcutPlugin(),
      directivesPlugin({
        directiveDescriptors: [AdmonitionDirectiveDescriptor],
      }),
      diffSourcePlugin({
        diffMarkdown: markdown,
        viewMode: 'rich-text',
      }),
      imagePlugin(),
      codeMirrorPlugin({
        codeMirrorExtensions: [
          resolvedTheme === 'dark' ? githubDark : githubLight,
        ],
        codeBlockLanguages,
        autoLoadLanguageSupport: true,
      }),
      toolbarPlugin({
        toolbarContents: () => (
          <DiffSourceToggleWrapper options={['rich-text', 'source']}>
            <OpenNoteBtn markdownEditorRef={markdownEditorRef} />
            <SaveNoteBtn markdownEditorRef={markdownEditorRef} />
            <Separator />
            <UndoRedo />
            <Separator />
            <BoldItalicUnderlineToggles />
            <CodeToggle />
            <Separator />
            <StrikeThroughSupSubToggles />
            <Separator />
            <ListsToggle />
            <Separator />
            <BlockTypeSelect />
            <Separator />
            <CreateLink />
            <InsertImage />
            <Separator />
            <InsertTable />
            <InsertThematicBreak />
            <Separator />
            <InsertCodeBlock />
            <InsertAdmonition />
          </DiffSourceToggleWrapper>
        ),
      }),
    ],
    [resolvedTheme, markdown],
  );

  const handleNoteUpdate = useCallback((data: NotepadUpdateBroadcastPayload) => {
    // Anything not newer than what we already hold is stale — applying it would
    // undo a local edit the sender had not seen yet.
    if (data.version <= versionRef.current) return;

    versionRef.current = data.version;
    isRemoteUpdateRef.current = true;
    contentRef.current = data.content;
    markdownEditorRef.current?.setMarkdown(data.content);
    setTimeout(() => {
      isRemoteUpdateRef.current = false;
    }, 50);
  }, []);

  // Keep remote note edits in sync without echoing our own updates
  useEffect(() => {
    if (!socket) return;
    socket.on(ServerEvents.NotepadUpdate, handleNoteUpdate);
    return () => {
      socket.off(ServerEvents.NotepadUpdate, handleNoteUpdate);
    };
  }, [socket, handleNoteUpdate]);

  // Rerender CodeMirror when theme flips
  useEffect(() => {
    const editor = markdownEditorRef.current;
    if (editor) {
      contentRef.current = editor.getMarkdown();
      setKey((prev) => prev + 1);
    }
  }, [resolvedTheme]);

  const onChange = useCallback(
    (value: string) => {
      contentRef.current = value;
      if (!isRemoteUpdateRef.current && socket?.connected) {
        versionRef.current += 1;
        socket.emit(ClientEvents.NotepadUpdate, {
          workspaceId,
          content: value,
          version: versionRef.current,
          updatedBy,
        });
      }
    },
    [socket, workspaceId, updatedBy],
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-[color:var(--vessel-border)] bg-vessel-surface shadow-[0_10px_40px_rgba(0,0,0,0.35)]">
      <MDXEditor
        key={key}
        ref={markdownEditorRef}
        className={cn('notepad-surface flex h-full flex-col bg-transparent text-white', resolvedTheme === 'dark' && 'dark-editor dark-theme')}
        contentEditableClassName="prose h-full max-w-none prose-invert text-white"
        onChange={onChange}
        markdown={contentRef.current}
        placeholder="All participants can edit this note..."
        autoFocus={false}
        trim={false}
        plugins={plugins}
      />

      <style jsx global>{`
        .notepad-surface [role="toolbar"] {
          position: sticky;
          top: 0;
          z-index: 5;
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          padding: 10px;
          background: rgba(13, 17, 23, 0.9);
          border-bottom: 1px solid var(--vessel-border);
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
        }

        .notepad-surface {
          display: flex;
          flex-direction: column;
          min-height: 0;
        }

        .notepad-surface > div:last-of-type {
          flex: 1 1 auto;
          min-height: 0;
          overflow: auto;
          padding: 18px 18px 22px;
          background: radial-gradient(120% 120% at 10% 10%, rgba(0, 229, 255, 0.06), transparent 45%), var(--vessel-surface);
        }

        /* Force note text to stay bright and visible */
        .notepad-surface [contenteditable="true"],
        .notepad-surface [contenteditable="true"] * {
          color: var(--vessel-text) !important;
        }

        .notepad-surface [data-placeholder]::before {
          color: var(--vessel-muted) !important;
        }

        .notepad-surface [role="toolbar"] button,
        .notepad-surface [role="toolbar"] [role="button"],
        .notepad-surface [role="toolbar"] select {
          color: var(--vessel-text);
          background: var(--vessel-surface);
          border: 1px solid var(--vessel-border);
          border-radius: 6px;
          height: 34px;
          min-width: 34px;
          padding: 6px 10px;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
        }

        .notepad-surface [role="toolbar"] button:hover,
        .notepad-surface [role="toolbar"] [role="button"]:hover,
        .notepad-surface [role="toolbar"] select:hover {
          background: var(--vessel-elevated);
          border-color: rgba(0, 229, 255, 0.35);
        }

        .notepad-surface [role="toolbar"] svg,
        .notepad-surface [role="toolbar"] svg * {
          color: var(--vessel-text);
          fill: currentColor;
          stroke: currentColor;
          opacity: 1;
        }

        .notepad-surface [data-placeholder]::before {
          color: var(--vessel-muted) !important;
        }
      `}</style>
    </div>
  );
};

export { MarkdownEditorMain };
