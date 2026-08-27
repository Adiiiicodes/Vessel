/**
 * The activity bar: one icon per side-bar destination.
 *
 * Each button is a TOGGLE for its own view, not a radio option — clicking the
 * icon you are already on collapses the side bar, which is the behaviour every
 * editor with this control has and the reason `selectView` is not `setState`.
 *
 * `aria-pressed` rather than `aria-selected`: these are buttons that toggle a
 * region, not tabs in a tablist, and a screen reader announcing "tab 1 of 6"
 * for a thing that collapses would be a lie.
 */

'use client';

import { Bot, Files, GitBranch, Mic, Search, StickyNote } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useRenderCount } from '@/hooks/use-render-count';
import { useWorkbenchUi, type ActivityView } from '@/stores/workbench-ui';

interface ActivityItem {
  view: ActivityView;
  label: string;
  Icon: LucideIcon;
}

const PRIMARY: ActivityItem[] = [
  { view: 'explorer', label: 'Explorer', Icon: Files },
  { view: 'search', label: 'Search', Icon: Search },
  { view: 'scm', label: 'Source Control', Icon: GitBranch },
  { view: 'agent', label: 'Agent', Icon: Bot },
  { view: 'voice', label: 'Voice', Icon: Mic },
];

const SECONDARY: ActivityItem[] = [
  { view: 'notes', label: 'Notes', Icon: StickyNote },
];

function ActivityButton({ item }: { item: ActivityItem }) {
  const activeView = useWorkbenchUi((s) => s.activeView);
  const collapsed = useWorkbenchUi((s) => s.sideBarCollapsed);
  const selectView = useWorkbenchUi((s) => s.selectView);

  const showing = activeView === item.view && !collapsed;

  return (
    <button
      type="button"
      data-testid={`activity-${item.view}`}
      aria-label={item.label}
      aria-pressed={showing}
      title={item.label}
      onClick={() => selectView(item.view)}
      className={cn(
        `relative flex size-12 items-center justify-center text-[#7d8590]
         transition-colors hover:text-[#e6edf3]`,
        showing && 'text-[#e6edf3]',
      )}
    >
      {/* The active marker is the left rule, as in the editors this apes. */}
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-y-2 left-0 w-0.5 rounded-r bg-[#00e5ff]',
          showing ? 'opacity-100' : 'opacity-0',
        )}
      />
      <item.Icon className="size-5" aria-hidden="true" />
    </button>
  );
}

export function ActivityBar() {
  useRenderCount('activity-bar');

  return (
    <nav
      aria-label="Views"
      data-testid="activity-bar"
      className="flex w-12 shrink-0 flex-col justify-between border-r border-white/[0.06] bg-[#0a0d12]"
    >
      <div className="flex flex-col">
        {PRIMARY.map((item) => (
          <ActivityButton key={item.view} item={item} />
        ))}
      </div>
      <div className="flex flex-col">
        {SECONDARY.map((item) => (
          <ActivityButton key={item.view} item={item} />
        ))}
      </div>
    </nav>
  );
}
