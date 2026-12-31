/**
 * The bottom panel: Terminal, Problems, Output.
 *
 * Every tab is MOUNTED and the inactive ones are hidden with CSS rather than
 * unmounted. That is a deliberate cost: the terminal keeps its scroll position,
 * its command history and its input focus across a tab switch, and the Output
 * view keeps the buffer it is reading. Unmounting the terminal to show
 * Problems would throw away the running command's context, which is exactly
 * when someone switches to Problems.
 */

'use client';

import { ChevronDown } from 'lucide-react';

import { PillHighlight } from '@/components/ui/pill-tabs';
import { cn } from '@/lib/utils';
import { useRenderCount } from '@/hooks/use-render-count';
import { useWorkbenchUi, type PanelTab } from '@/stores/workbench-ui';

import { OutputView } from './views/output-view';
import { PlaceholderView } from './views/placeholder-view';
import { TerminalPanel } from './terminal-panel';

const TABS: Array<{ id: PanelTab; label: string }> = [
  { id: 'terminal', label: 'Terminal' },
  { id: 'problems', label: 'Problems' },
  { id: 'output', label: 'Output' },
];

function PanelTabs() {
  const panelTab = useWorkbenchUi((s) => s.panelTab);
  const setPanelTab = useWorkbenchUi((s) => s.setPanelTab);
  const togglePanel = useWorkbenchUi((s) => s.togglePanel);

  return (
    <div className="view-header pl-2 pr-1.5">
      <div role="tablist" aria-label="Panel" className="flex items-center gap-1">
        {TABS.map((tab) => {
          const selected = panelTab === tab.id;
          return (
            <button
              key={tab.id}
              role="tab"
              type="button"
              id={`panel-tab-${tab.id}`}
              data-testid={`panel-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`panel-view-${tab.id}`}
              onClick={() => setPanelTab(tab.id)}
              className={cn(
                'relative h-6 rounded-full px-3 text-xs font-medium transition-colors',
                selected ? 'text-vessel-text' : 'text-vessel-muted hover:text-vessel-text',
              )}
            >
              {selected && <PillHighlight group="panel-tabs" />}
              <span className="relative z-10">{tab.label}</span>
            </button>
          );
        })}
      </div>
      <button
        type="button"
        aria-label="Hide panel"
        title="Hide panel (Ctrl+J)"
        data-testid="panel-hide"
        onClick={togglePanel}
        className="icon-btn"
      >
        <ChevronDown className="size-4" aria-hidden="true" />
      </button>
    </div>
  );
}

export function Panel() {
  useRenderCount('panel');

  const panelTab = useWorkbenchUi((s) => s.panelTab);

  return (
    <section
      aria-label="Panel"
      data-testid="panel"
      className="flex h-full min-h-0 flex-col border-t border-vessel-line bg-vessel-surface"
    >
      <PanelTabs />

      <div className="min-h-0 flex-1">
        <div
          role="tabpanel"
          id="panel-view-terminal"
          aria-labelledby="panel-tab-terminal"
          hidden={panelTab !== 'terminal'}
          className={cn('h-full', panelTab !== 'terminal' && 'hidden')}
        >
          <TerminalPanel />
        </div>

        <div
          role="tabpanel"
          id="panel-view-problems"
          aria-labelledby="panel-tab-problems"
          hidden={panelTab !== 'problems'}
          className={cn('h-full', panelTab !== 'problems' && 'hidden')}
        >
          <PlaceholderView title="Problems">
            Diagnostics come from a language server running beside the files it
            is checking. Monaco’s own TypeScript worker only sees the open
            buffer, so nothing here would be true of the workspace.
          </PlaceholderView>
        </div>

        <div
          role="tabpanel"
          id="panel-view-output"
          aria-labelledby="panel-tab-output"
          hidden={panelTab !== 'output'}
          className={cn('h-full', panelTab !== 'output' && 'hidden')}
        >
          <OutputView />
        </div>
      </div>
    </section>
  );
}
