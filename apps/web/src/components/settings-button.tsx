/**
 * Settings button component that opens editor configuration panel.
 * Features:
 * - Sheet trigger button
 * - Editor settings access
 * - Accessible tooltip
 *
 * 
 */

import { useCallback, useEffect, useRef } from 'react';

import type { Monaco } from '@monaco-editor/react';
import { Settings } from 'lucide-react';
import type * as monaco from 'monaco-editor';

import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  SettingsSheet,
  type SettingsSheetRef,
} from '@/components/settings-sheet';
import { registerSettingsOpener } from '@/components/settings-sheet/controller';
import { registerCommand } from '@/commands/registry';

interface SettingsButtonProps {
  monaco: Monaco;
  editor: monaco.editor.IStandaloneCodeEditor;
}

const SettingsButton = ({ monaco, editor }: SettingsButtonProps) => {
  const settingsSheetRef = useRef<SettingsSheetRef>(null);

  const handleButtonClick = useCallback(() => {
    settingsSheetRef.current?.openDialog();
  }, []);

  // THIS is the application's only settings sheet — the toolbar used to mount a
  // second one. Everything else that opens settings goes through the
  // controller, including the toolbar's Ctrl+, and its File menu.
  useEffect(() => registerSettingsOpener(handleButtonClick), [handleButtonClick]);

  useEffect(
    () =>
      registerCommand({
        id: 'workbench.openSettings',
        title: 'Open Settings',
        category: 'Preferences',
        keybinding: 'Mod+,',
        scope: 'global',
        handler: handleButtonClick,
      }),
    [handleButtonClick],
  );

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label="Open Settings"
            aria-haspopup="dialog"
            aria-expanded="false"
            variant="ghost"
            size="icon"
            className="animate-fade-in-top size-7 rounded-md p-0
              text-vessel-muted transition-all hover:bg-white/[0.06] hover:text-vessel-text"
            onClick={handleButtonClick}
          >
            <Settings className="size-4" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent role="tooltip" sideOffset={8}>
          <p>Settings</p>
        </TooltipContent>
      </Tooltip>
      <SettingsSheet
        ref={settingsSheetRef}
        monaco={monaco}
        editor={editor}
        aria-label="Editor Settings"
      />
    </>
  );
};

export { SettingsButton };
