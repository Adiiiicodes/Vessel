/**
 * Settings dialog component for Monaco editor configuration.
 * Features:
 * - Theme selection
 * - Editor preferences
 * - Settings import/export
 */

import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useState,
} from 'react';

import type { Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';

import { Label } from '@/components/ui/label';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';

import { EditorConfig } from './components/editor-config';
import { EditorThemeSettings } from './components/editor-theme';

interface SettingsSheetRef {
  openDialog: () => void;
  closeDialog: () => void;
}

interface SettingsSheetProps {
  monaco: Monaco;
  editor: monaco.editor.IStandaloneCodeEditor;
}

const SettingsSheet = forwardRef<SettingsSheetRef, SettingsSheetProps>(
  ({ monaco, editor }, ref) => {
    const [isOpen, setIsOpen] = useState(false);

    const openDialog = useCallback(() => setIsOpen(true), []);
    const closeDialog = useCallback(() => setIsOpen(false), []);

    useImperativeHandle(ref, () => ({
      openDialog,
      closeDialog,
    }));

    return (
      <Sheet open={isOpen} onOpenChange={setIsOpen}>
        <SheetContent
          role="dialog"
          aria-label="Editor Settings"
          aria-modal="true"
          // Opaque. The sheet slides over the editor, and nothing behind it is
          // meant to show through.
          className="w-[90%] overflow-y-auto bg-vessel-surface sm:min-w-[540px]"
        >
          <SheetHeader>
            <SheetTitle>Settings</SheetTitle>
            <SheetDescription>Configure your editor preferences.</SheetDescription>
          </SheetHeader>
          <div
            className="flex flex-col gap-y-6 pt-6"
            role="group"
            aria-label="Settings Options"
          >
            <div className="space-y-1">
              <Label className="text-sm text-vessel-text" id="editor-section">
                Editor settings
              </Label>
              <p className="text-xs leading-relaxed text-vessel-muted">
                Customize the appearance of the editor and other settings. For
                more information on editor settings, refer to the{' '}
                <a
                  href="https://microsoft.github.io/monaco-editor/typedoc/variables/editor.EditorOptions.html"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-sm text-vessel-accent underline-offset-2 hover:underline"
                >
                  Monaco Editor documentation
                </a>
                .
              </p>
            </div>
            <EditorThemeSettings
              monaco={monaco}
              aria-labelledby="editor-section"
            />
            <div className="space-y-2">
              <Label>Settings</Label>
              <EditorConfig
                monaco={monaco}
                editor={editor}
                aria-labelledby="editor-section"
              />
            </div>
          </div>
        </SheetContent>
      </Sheet>
    );
  },
);

SettingsSheet.displayName = 'SettingsSheet';

export { SettingsSheet, type SettingsSheetRef };
