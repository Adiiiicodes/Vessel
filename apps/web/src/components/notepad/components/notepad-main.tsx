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

import { codeBlockLanguages } from '../constants';
import { OpenNoteBtn } from './open-note-btn';
import { SaveNoteBtn } from './save-note-btn';

import '@mdxeditor/editor/style.css';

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
    // `animate-fade-in`: this replaces `EditorSkeleton` in the same place.
    <div className="flex h-full min-h-0 flex-1 animate-fade-in flex-col overflow-hidden bg-vessel-surface">
      {/*
        The class goes on the editor AND on the container the editor makes for
        its popups, so it carries no layout: `notepad-surface` scopes the rules
        below, and `dark-editor` is what `globals.css` hangs the editor's
        colours on. Those are the palette's variables, which follow the theme,
        so the class is applied in the light theme as well as the dark one.
      */}
      <MDXEditor
        key={key}
        ref={markdownEditorRef}
        className="notepad-surface dark-editor"
        contentEditableClassName="prose h-full max-w-none text-vessel-text"
        onChange={onChange}
        markdown={contentRef.current}
        placeholder="All participants can edit this note..."
        autoFocus={false}
        trim={false}
        plugins={plugins}
      />

      <style jsx global>{`
        /*
         * THE EDITOR'S COLOUR SCALE, IN THE PALETTE'S TERMS. globals.css
         * declares this same scale on .dark-editor, but the editor's own
         * stylesheet is loaded after it and sets every one of these properties
         * with the same weight, so its defaults (a white page, grey panels)
         * were what you got. Two classes outweigh its one. This copy can go
         * when globals.css out-specifies the editor itself.
         */
        .mdxeditor.notepad-surface,
        .mdxeditor-popup-container.notepad-surface {
          --accentBase: var(--vessel-surface);
          --accentBgSubtle: rgb(var(--vessel-accent-rgb) / 0.08);
          --accentBg: rgb(var(--vessel-accent-rgb) / 0.14);
          --accentBgHover: rgb(var(--vessel-accent-rgb) / 0.2);
          --accentBgActive: rgb(var(--vessel-accent-rgb) / 0.26);
          --accentLine: rgb(var(--vessel-accent-rgb) / 0.4);
          --accentBorder: rgb(var(--vessel-accent-rgb) / 0.55);
          --accentBorderHover: rgb(var(--vessel-accent-rgb) / 0.7);
          --accentSolid: var(--vessel-accent);
          --accentSolidHover: var(--vessel-accent);
          --accentText: var(--vessel-accent);
          --accentTextContrast: var(--vessel-text);

          --basePageBg: var(--vessel-surface);
          --baseBase: var(--vessel-surface);
          --baseBgSubtle: var(--vessel-raised);
          --baseBg: var(--vessel-elevated);
          --baseBgHover: rgb(var(--vessel-text-rgb) / 0.1);
          --baseBgActive: rgb(var(--vessel-text-rgb) / 0.14);
          --baseLine: var(--vessel-border);
          --baseBorder: var(--vessel-border-strong);
          --baseBorderHover: rgb(var(--vessel-text-rgb) / 0.32);
          --baseSolid: var(--vessel-text);
          --baseSolidHover: var(--vessel-text);
          --baseText: var(--vessel-dim);
          --baseTextContrast: var(--vessel-text);

          --admonitionTipBg: rgb(var(--vessel-accent-2-rgb) / 0.12);
          --admonitionTipBorder: rgb(var(--vessel-accent-2-rgb) / 0.5);
          --admonitionInfoBg: rgb(var(--vessel-ok-rgb) / 0.12);
          --admonitionInfoBorder: rgb(var(--vessel-ok-rgb) / 0.5);
          --admonitionCautionBg: rgb(var(--vessel-warn-rgb) / 0.12);
          --admonitionCautionBorder: rgb(var(--vessel-warn-rgb) / 0.5);
          --admonitionDangerBg: rgb(var(--vessel-danger-rgb) / 0.12);
          --admonitionDangerBorder: rgb(var(--vessel-danger-rgb) / 0.5);
          --admonitionNoteBg: var(--vessel-raised);
          --admonitionNoteBorder: var(--vessel-border-strong);
        }

        /* The editor names two faces of its own (a system stack each). These
           are the product's: the text face, and whatever --font-mono already
           means outside the editor. */
        .mdxeditor.notepad-surface,
        .mdxeditor-popup-container.notepad-surface {
          --font-body: var(--font-sans), system-ui, sans-serif;
          --font-mono: inherit;
        }

        /* What floats (a select's list, the link dialog) sits a step above. */
        .mdxeditor-popup-container.notepad-surface {
          --basePageBg: var(--vessel-elevated);
        }

        /* The editor draws its tooltip in inverse, and globals.css forces the
           text of every popup to the ink: on the same layer, not on its
           inverse, or the two are one colour. */
        .mdxeditor-popup-container.notepad-surface [class*='tooltipContent'] {
          background: var(--vessel-elevated);
          border: 1px solid var(--vessel-border-strong);
        }
        .mdxeditor-popup-container.notepad-surface [class*='tooltipContent'] svg {
          fill: var(--vessel-elevated);
        }

        .mdxeditor.notepad-surface {
          display: flex;
          flex-direction: column;
          height: 100%;
          min-height: 0;
          background: var(--vessel-surface);
        }

        .notepad-surface [role='toolbar'] {
          position: sticky;
          top: 0;
          z-index: 5;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 2px;
          padding: 4px 8px;
          border-radius: 0;
        }

        /* The editor wraps its toggles in groups that cannot break, which in a
           narrow side bar came to one group per row. Without the wrappers'
           boxes the controls wrap one by one. */
        .notepad-surface [role='toolbar'] [class*='toolbarGroupOfGroups'],
        .notepad-surface [role='toolbar'] [class*='toolbarToggleSingleGroup'] {
          display: contents;
        }

        .mdxeditor.notepad-surface > .mdxeditor-diff-source-wrapper {
          flex: 1 1 auto;
          min-height: 0;
          overflow: auto;
          padding: 4px 4px 20px;
        }

        /* Typography's own greys do not follow the theme; these do. */
        .notepad-surface .prose {
          --tw-prose-counters: var(--vessel-muted);
          --tw-prose-bullets: var(--vessel-muted);
          --tw-prose-hr: var(--vessel-border-strong);
          --tw-prose-quote-borders: var(--vessel-border-strong);
          --tw-prose-th-borders: var(--vessel-border-strong);
          --tw-prose-td-borders: var(--vessel-border);
          --tw-prose-pre-bg: var(--vessel-raised);
        }

        /* Every control in the toolbar is the size and shape of an .icon-btn.
           The editor resets its own buttons with all: unset, so the class
           alone is not enough and the shape is restated here. */
        .notepad-surface [role='toolbar'] button,
        .notepad-surface [role='toolbar'] [role='button'],
        .notepad-surface [role='toolbar'] select {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          height: 28px;
          min-width: 28px;
          margin: 0;
          padding: 0 5px;
          border: 0;
          border-radius: 0.5rem;
          transition:
            background-color 0.15s,
            color 0.15s;
        }

        .notepad-surface [role='toolbar'] svg {
          width: 18px;
          height: 18px;
        }

        /* A control that is on is an ink tint, like every other pressed thing
           in the workbench. globals.css paints it in the accent with
           !important, which is the only reason these say it too. */
        .notepad-surface.dark-editor [role='toolbar'] button[data-state='on'],
        .notepad-surface.dark-editor [role='toolbar'] button[data-state='on'] svg {
          color: var(--vessel-text) !important;
        }
        .notepad-surface.dark-editor [role='toolbar'] button[data-state='on'] {
          background: rgb(var(--vessel-text-rgb) / 0.11) !important;
        }
      `}</style>
    </div>
  );
};

export { MarkdownEditorMain };
