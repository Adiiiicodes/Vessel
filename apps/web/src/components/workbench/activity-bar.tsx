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

import { Bot, Files, GitBranch, Mic, Monitor, Search, StickyNote } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { AgentAskDot } from '@/components/agent/agent-asks';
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
        `relative flex size-12 items-center justify-center text-vessel-muted
         transition-colors hover:text-vessel-text`,
        showing && 'text-vessel-text',
      )}
    >
      {/* The active marker is the left rule, as in the editors this apes. */}
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-y-2 left-0 w-0.5 rounded-r bg-vessel-accent',
          showing ? 'opacity-100' : 'opacity-0',
        )}
      />
      <item.Icon className="size-5" aria-hidden="true" />
      {/* THE AGENT IS WAITING ON A PERSON. An ask parks the tool call until it
          is answered and the fuse on the other end ends the run; this panel is
          unmounted every time somebody clicks Explorer, so the badge is the one
          signal that survives not looking. It renders null the rest of the
          time, and the shell knows nothing about what it means. */}
      {item.view === 'agent' && <AgentAskDot />}
    </button>
  );
}

/**
 * The preview's button, which is not an `ActivityButton`.
 *
 * Every other icon here selects a SIDE-BAR view — 260 pixels of it. The preview
 * is a column of the editor area with its own width, because a web page cannot
 * be looked at in a side bar, so its icon toggles a pane rather than selecting a
 * view and it is not a member of `ActivityView`. It keeps `aria-pressed` for
 * exactly the same reason the others have it: it is a button that toggles a
 * region.
 */
function PreviewButton() {
  const open = useWorkbenchUi((s) => s.previewOpen);
  const togglePreview = useWorkbenchUi((s) => s.togglePreview);

  return (
    <button
      type="button"
      data-testid="activity-preview"
      aria-label="Preview"
      aria-pressed={open}
      title="Preview"
      onClick={togglePreview}
      className={cn(
        `relative flex size-12 items-center justify-center text-vessel-muted
         transition-colors hover:text-vessel-text`,
        open && 'text-vessel-text',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-y-2 left-0 w-0.5 rounded-r bg-vessel-accent',
          open ? 'opacity-100' : 'opacity-0',
        )}
      />
      <Monitor className="size-5" aria-hidden="true" />
    </button>
  );
}

export function ActivityBar() {
  useRenderCount('activity-bar');

  return (
    <nav
      aria-label="Views"
      data-testid="activity-bar"
      className="flex w-12 shrink-0 flex-col justify-between border-r border-white/[0.06] bg-vessel-bg-deep"
    >
      <div className="flex flex-col">
        {PRIMARY.map((item) => (
          <ActivityButton key={item.view} item={item} />
        ))}
      </div>
      <div className="flex flex-col">
        <PreviewButton />
        {SECONDARY.map((item) => (
          <ActivityButton key={item.view} item={item} />
        ))}
      </div>
    </nav>
  );
}
