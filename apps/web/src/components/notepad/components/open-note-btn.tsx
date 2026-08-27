/**
 * Open note button component that handles markdown file loading.
 * Features:
 * - File input handling
 * - Markdown content reading
 * - TODO: Sync with new backend WebSocket
 */

import type { RefObject } from 'react';

import { ButtonWithTooltip, type MDXEditorMethods } from '@mdxeditor/editor';
import { Folder } from 'lucide-react';

interface MarkdownEditorProps {
  markdownEditorRef: RefObject<MDXEditorMethods | null>;
}

const OpenNoteBtn = ({ markdownEditorRef }: MarkdownEditorProps) => {
  return (
    <ButtonWithTooltip
      title="Open note"
      aria-label="Open note"
      onClick={() => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.md,.mdx,text/*';
        input.onchange = (e) => {
          const file = (e.target as HTMLInputElement).files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            const markdown = reader.result as string;
            markdownEditorRef.current?.setMarkdown(markdown);
            // TODO: Sync markdown with new backend WebSocket
            // socket.emit('update-note', markdown);
          };
          reader.readAsText(file);
        };
        input.click();
      }}
      className="!flex !size-7 !items-center !justify-center [&>span]:flex [&>span]:w-fit"
    >
      <Folder className="size-[18px]" />
    </ButtonWithTooltip>
  );
};

export { OpenNoteBtn };
