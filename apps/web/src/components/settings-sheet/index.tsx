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
          className="w-[calc(100%-10%)] overflow-y-auto border-l border-white/[0.06] bg-vessel-surface/95 backdrop-blur-xl sm:min-w-[540px]"
        >
          <SheetHeader className="text-left">
            <SheetTitle className="font-syne text-vessel-text">Settings</SheetTitle>
            <SheetDescription className="text-vessel-muted">
              Configure your editor preferences.
            </SheetDescription>
          </SheetHeader>
          <div
            className="flex flex-col gap-y-4 py-4"
            role="group"
            aria-label="Settings Options"
          >
            <div>
              <Label className="text-base" id="editor-section">
                Editor Settings
              </Label>
              <div className="text-muted-foreground text-sm">
                Customize the appearance of the editor and other settings. For
                more information on editor settings, refer to the{' '}
                <a
                  href="https://microsoft.github.io/monaco-editor/typedoc/variables/editor.EditorOptions.html"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground hover:text-muted-foreground font-medium underline
                    underline-offset-2 !transition-all"
                >
                  Monaco Editor documentation
                </a>
                .
              </div>
            </div>
            <EditorThemeSettings
              monaco={monaco}
              aria-labelledby="editor-section"
            />
            <div className="top-16 space-y-2">
              <Label className="font-normal">Settings</Label>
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
