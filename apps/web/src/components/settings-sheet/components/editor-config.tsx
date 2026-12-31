/**
 * Editor configuration component for Monaco editor settings.
 * Features:
 * - Settings search and filtering
 * - Import/export settings
 * - Settings applied to the editor as they change
 * - Settings persistence
 *
 * 
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Monaco } from '@monaco-editor/react';
import { Download, Folder, Search } from 'lucide-react';
import type * as monaco from 'monaco-editor';

import { EDITOR_SETTINGS_KEY } from '@/lib/constants';
import { cn } from '@/lib/utils';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';

import { SELECT_OPTIONS } from '../constants';
import type { EditorOption } from '../types';
import { exportSettings, formatTitle, importSettings } from '../utils';

/**
 * Every editor option, as `[name, value]`, through Monaco's PUBLIC API.
 *
 * WHAT THIS REPLACES, AND WHY IT WAS WORSE THAN PRIVATE. The old code read
 * `editor.getOptions()._values` — an internal array — and paired it with
 * `Object.keys(monaco.editor.EditorOption)` BY POSITION, on the assumption that
 * the nth non-numeric key of the enum is the nth entry of the private array.
 * Being private was the smaller problem; the positional pairing is a guess that
 * silently mislabels every option after the first divergence, so a settings
 * panel could confidently show "Accessibility Support: 14".
 *
 * `EditorOption` is a numeric enum, so its own entries carry the mapping —
 * name to id — and `editor.getOption(id)` is public and takes exactly that id.
 * Filtering to numeric values drops TypeScript's reverse-mapped `14 -> 'name'`
 * entries and leaves one pair per option, correct by construction rather than
 * by coincidence of ordering.
 */
function readOptions(
  editor: monaco.editor.IStandaloneCodeEditor,
  monacoNs: Monaco,
): Array<[string, unknown]> {
  const pairs: Array<[string, unknown]> = [];
  for (const [name, id] of Object.entries(monacoNs.editor.EditorOption)) {
    if (typeof id !== 'number') continue;
    try {
      pairs.push([name, editor.getOption(id)]);
    } catch {
      // Some ids exist in the enum without a value on every editor build.
    }
  }
  return pairs;
}

interface EditorConfigProps {
  monaco: Monaco;
  editor: monaco.editor.IStandaloneCodeEditor;
  className?: string;
}

export function EditorConfig({ monaco, editor, className }: EditorConfigProps) {
  const [search, setSearch] = useState('');
  const [settings, setSettings] = useState<
    monaco.editor.IEditorOptions & monaco.editor.IGlobalEditorOptions
  >(() => {
    try {
      const savedSettings = localStorage.getItem(EDITOR_SETTINGS_KEY);
      return savedSettings ? JSON.parse(savedSettings) : {};
    } catch (error) {
      console.error('Failed to load saved settings:', error);
      return {};
    }
  });
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Load saved settings from localStorage and apply them
    const savedSettings = localStorage.getItem(EDITOR_SETTINGS_KEY);
    let storedSettings = {};

    if (savedSettings) {
      try {
        storedSettings = JSON.parse(savedSettings);
        editor.updateOptions(storedSettings);
      } catch (error) {
        console.error('Failed to load saved settings:', error);
      }
    }

    // Fill in anything the stored settings do not mention, from the editor's
    // own current values — read through the PUBLIC enum. See `readOptions`.
    const mergedSettings = readOptions(editor, monaco).reduce(
      (acc, [key, value]) => {
        if (key in storedSettings) return acc;
        if (value === null || value === undefined) return acc;

        if (typeof value === 'object' && 'enabled' in value) {
          // @ts-expect-error - indexed by an option name Monaco owns
          acc[key] = { enabled: (value as { enabled: unknown }).enabled };
        } else if (typeof value !== 'object') {
          // @ts-expect-error - indexed by an option name Monaco owns
          acc[key] = value;
        }

        return acc;
      },
      { ...storedSettings },
    );

    setSettings(mergedSettings);
  }, [editor, monaco]);

  const editorOptions = useMemo(() => {
    const options: Record<string, EditorOption> = {};

    readOptions(editor, monaco).forEach(([key, value]) => {
        if (value === undefined) return;

        // Handle objects with 'enabled' property (like minimap)
        if (typeof value === 'object' && value !== null && 'enabled' in value) {
          options[`${key}.enabled`] = {
            title: formatTitle(key),
            type: 'boolean',
            currentValue: value.enabled,
          };
          return;
        }

        // Skip other objects or unsupported types
        if (typeof value === 'object' || value === null) return;

        const type = typeof value;
        // if (!['boolean', 'string', 'number'].includes(type)) return;

        options[key] = {
          title: formatTitle(key),
          type:
            type === 'boolean'
              ? 'boolean'
              : type === 'number'
                ? 'number'
                : type === 'string' &&
                    typeof value === 'string' &&
                    ['on', 'off'].includes(value)
                  ? 'select'
                  : SELECT_OPTIONS[key] // Use select for predefined options
                    ? 'select'
                    : 'text',
          currentValue: value,
          options:
            type !== 'boolean' && type !== 'number'
              ? SELECT_OPTIONS[key] || ['on', 'off']
              : undefined,
        };
    });

    return options;
  }, [editor, monaco]);

  const filteredSettings = useMemo(() => {
    const searchLower = search.toLowerCase();
    return Object.entries(editorOptions).filter(
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      ([_, option]) => option.title.toLowerCase().includes(searchLower),
    );
  }, [search, editorOptions]);

  const updateSetting = useCallback(
    (key: string, value: unknown) => {
      // For boolean settings that use .enabled format
      if (key.endsWith('.enabled')) {
        const mainKey = key.replace('.enabled', '');
        const newSettings = {
          ...settings,
          [mainKey]: { enabled: value },
        };

        editor.updateOptions({
          [mainKey]: { enabled: value },
        });

        setSettings(newSettings);
        localStorage.setItem(EDITOR_SETTINGS_KEY, JSON.stringify(newSettings));
        return;
      }

      // For all other settings
      const newSettings = {
        ...settings,
        [key]: value,
      };

      editor.updateOptions({ [key]: value });
      setSettings(newSettings);
      localStorage.setItem(EDITOR_SETTINGS_KEY, JSON.stringify(newSettings));
    },
    [editor, settings],
  );

  const handleImportClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const renderSetting = useCallback(
    ([key, option]: [string, EditorOption]) => {
      const id = `setting-${key}`;

      // Helper to get boolean value regardless of format
      const getBooleanValue = (key: string) => {
        // @ts-expect-error - Monaco editor internal API
        const setting = settings[key.replace('.enabled', '')];
        if (typeof setting === 'object' && setting !== null) {
          return setting.enabled;
        }
        return setting;
      };

      // Get value based on type
      const getValue = () => {
        if (option.type === 'boolean') {
          return getBooleanValue(key);
        }
        // @ts-expect-error - Monaco editor internal API
        return settings[key];
      };

      const value = getValue();

      // One ruled row per setting: its name on the left, its control on the
      // right. Every row is the same height whichever control it carries.
      const row = (control: React.ReactNode) => (
        <div
          className="flex min-h-14 items-center justify-between gap-x-4 py-2"
          key={key}
        >
          <Label htmlFor={id} className="min-w-0 text-sm leading-snug text-vessel-text">
            {option.title}
          </Label>
          {control}
        </div>
      );

      switch (option.type) {
        case 'boolean':
          return row(
            <Switch
              id={id}
              checked={!!value}
              onCheckedChange={(checked) => updateSetting(key, checked)}
              aria-label={option.title}
            />,
          );

        case 'select':
          return row(
            <Select
              value={String(value || '')} // Ensure string value with fallback
              onValueChange={(value) => updateSetting(key, value)}
            >
              <SelectTrigger id={id} className="w-52 shrink-0">
                <SelectValue placeholder={`Select ${option.title}`} />
              </SelectTrigger>
              <SelectContent>
                {option.options?.map((opt) => (
                  <SelectItem key={opt} value={opt}>
                    {opt}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>,
          );

        case 'number':
          return row(
            <input
              id={id}
              type="number"
              value={value ?? ''} // Provide fallback for undefined
              onChange={(e) => updateSetting(key, Number(e.target.value))}
              className="chrome-input w-24 shrink-0 tabular-nums"
              aria-label={option.title}
            />,
          );

        default:
          return row(
            <input
              id={id}
              type="text"
              value={String(value ?? '')} // Convert to string and provide fallback
              onChange={(e) => updateSetting(key, e.target.value)}
              className="chrome-input w-52 shrink-0"
              aria-label={option.title}
            />,
          );
      }
    },
    [settings, updateSetting],
  );

  return (
    <div
      className={cn('space-y-2', className)}
      role="group"
      aria-label="Editor Configuration"
    >
      <div className="flex items-center gap-1">
        <div className="relative mr-1 flex-1">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-vessel-muted"
            aria-hidden="true"
          />
          <input
            type="search"
            placeholder="Search settings"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            // The browser's own clear button is drawn in its own blue.
            className="chrome-input pl-8 [&::-webkit-search-cancel-button]:hidden"
            aria-label="Search editor settings"
          />
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={handleImportClick}
              className="icon-btn size-8"
              aria-label="Import settings"
            >
              <Folder className="size-4" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent>Import settings</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={() => exportSettings(settings)}
              className="icon-btn size-8"
              aria-label="Export settings"
            >
              <Download className="size-4" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent className="mr-1">Export settings</TooltipContent>
        </Tooltip>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          onChange={(e) => importSettings(editor, setSettings, e)}
          className="hidden"
          aria-label="Import settings file"
        />
      </div>

      <div className="divide-y divide-vessel-line">
        {filteredSettings.length > 0 ? (
          filteredSettings.map(renderSetting)
        ) : (
          <div className="py-8" role="status" aria-live="polite">
            <p className="text-sm text-vessel-muted">
              {search
                ? `No setting has “${search}” in its name. Try a shorter word.`
                : 'The editor reported no settings.'}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
