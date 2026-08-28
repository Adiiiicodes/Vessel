/**
 * The theme picker.
 *
 * It lists every theme and loads NONE of them until one is chosen. The list is
 * `themelist.json` — a name-to-filename map, a few kilobytes — while the themes
 * themselves are fetched by `selectTheme` on selection. Before this, choosing a
 * theme was cheap only because every theme had already been paid for at editor
 * mount.
 *
 * The component no longer owns any of the "what is a theme" logic it used to:
 * no DEFAULT_THEMES table duplicated from `init-editor-theme.ts`, no `require`,
 * no CSS-variable writing, no second copy of the base-to-mode rule. It picks a
 * key and reports it.
 */

import { useEffect, useState } from 'react';

import type { Monaco } from '@monaco-editor/react';
import { Check, ChevronsUpDown } from 'lucide-react';
import { useTheme } from 'next-themes';

import { registerMonaco } from '@/lib/init-editor-theme';
import { preferredThemeKey, selectTheme, themeChoices } from '@/lib/workbench-theme';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Label } from '@/components/ui/label';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';

interface EditorThemeSettingsProps {
  monaco: Monaco;
}

const CHOICES = themeChoices();

const EditorThemeSettings = ({ monaco }: EditorThemeSettingsProps) => {
  const { setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  // Read once, on the client, after mount — `localStorage` during render is a
  // hydration mismatch waiting to happen.
  const [editorTheme, setEditorTheme] = useState('vs-dark');

  useEffect(() => {
    if (monaco) registerMonaco(monaco);
    setEditorTheme(preferredThemeKey());
  }, [monaco]);

  const handleThemeChange = async (key: string) => {
    setEditorTheme(key);
    setOpen(false);
    setTheme(await selectTheme(key, monaco));
  };

  const label =
    CHOICES.find(([key]) => key === editorTheme)?.[1] ?? 'Dark (Visual Studio)';

  return (
    <div className="flex flex-col gap-y-2">
      <Label className="font-normal">Theme</Label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            role="combobox"
            aria-expanded={open}
            data-testid="theme-picker"
            className="justify-between"
          >
            {label}
            <ChevronsUpDown className="ml-2 size-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="max-h-[--radix-popover-content-available-height]
            w-[--radix-popover-trigger-width] p-0"
        >
          <Command>
            <CommandInput placeholder="Search theme..." />
            <CommandList>
              <CommandEmpty>No theme found.</CommandEmpty>
              <CommandGroup>
                {CHOICES.map(([key, name]) => (
                  <CommandItem
                    key={key}
                    value={key}
                    data-testid={`theme-option-${key}`}
                    onSelect={() => void handleThemeChange(key)}
                  >
                    <Check
                      className={cn(
                        'mr-2 size-4',
                        key === editorTheme ? 'opacity-100' : 'opacity-0',
                      )}
                    />
                    {name}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
};

export { EditorThemeSettings };
