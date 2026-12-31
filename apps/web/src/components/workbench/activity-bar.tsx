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
import { PillHighlight } from '@/components/ui/pill-tabs';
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

/**
 * A 48px target around a 36px tile. The tile is the button's `::before`, so the
 * hover tile, the Preview's pressed tile and the orange one that glides between
 * the views are all the same square in the same place. The focus outline is
 * pulled inside the button because the rail is exactly as wide as the button
 * is, and an outline outside it would be drawn under the side bar.
 */
const ACTIVITY_BUTTON = `group relative flex size-12 items-center justify-center rounded-2xl
  text-vessel-muted -outline-offset-2 transition-colors hover:text-vessel-text
  before:absolute before:inset-1.5 before:rounded-xl before:transition-colors
  hover:before:bg-vessel-text/[0.06]`;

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
      className={ACTIVITY_BUTTON}
    >
      {/* The view you are in is the one orange tile on the rail, and it
          travels to the next icon rather than being switched off and on. */}
      {showing && (
        <PillHighlight
          group="activity-view"
          className="inset-1.5 rounded-xl bg-vessel-accent group-hover:brightness-110"
        />
      )}
      <item.Icon
        className={cn('relative z-10 size-5', showing && 'text-vessel-on-accent')}
        aria-hidden="true"
      />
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
 *
 * Which is also why it is never orange. The orange tile answers "which view is
 * in the side bar", and the preview can be open beside any of them, so when it
 * is on it gets a tile of ink that stays where it is.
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
        ACTIVITY_BUTTON,
        open &&
          'text-vessel-text before:bg-vessel-text/[0.13] hover:before:bg-vessel-text/[0.18]',
      )}
    >
      <Monitor className="relative z-10 size-5" aria-hidden="true" />
    </button>
  );
}

export function ActivityBar() {
  useRenderCount('activity-bar');

  return (
    <nav
      aria-label="Views"
      data-testid="activity-bar"
      className="flex w-12 shrink-0 flex-col justify-between border-r border-vessel-line bg-vessel-bg-deep"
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
