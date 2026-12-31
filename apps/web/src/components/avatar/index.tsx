/**
 * Avatar component that displays user initials with custom styling.
 * Features:
 * - Responsive sizing options
 * - Tooltip/Popover for user names
 * - Animated scaling
 * - Device-specific interaction
 * 
 * TODO: Integrate with new backend user state management
 */

import { isMobile } from 'react-device-detect';

import type { User } from '@/types/user';

import { cn } from '@/lib/utils';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';

import { getDisplayName, getInitials, getUserColors } from './utils';

interface AvatarProps {
  readonly user: User;
  readonly size?: 'sm' | 'md' | 'lg';
  readonly className?: string;
  readonly showTooltip?: boolean;
  readonly animate?: boolean;
  readonly currentUserId?: string;
}

const sizeClasses = {
  sm: 'size-6',
  md: 'size-7',
  lg: 'size-12 text-lg',
};

const Avatar = ({
  user,
  size = 'md',
  className,
  showTooltip = true,
  animate = true,
  currentUserId = '',
}: AvatarProps) => {
  const initials = getInitials(user.username);
  const colors = getUserColors(user.id);
  const displayName = getDisplayName(user, currentUserId);

  const AvatarContent = (
    <div
      // The ring is the colour of the surface the avatar sits on (the title
      // bar, by default), so a stack reads as overlapping discs. The fill and
      // the ink on it come from the person, through `style`.
      className={cn(
        `flex shrink-0 cursor-default select-none items-center justify-center rounded-full
        text-[0.6875rem] font-semibold ring-2 ring-vessel-bg-deep`,
        animate && 'animate-pop-in',
        sizeClasses[size],
        className,
      )}
      style={colors}
      data-testid="avatar"
      role="img"
      aria-label={displayName}
      tabIndex={0}
    >
      <span aria-hidden="true">{initials}</span>
    </div>
  );

  if (!showTooltip) {
    return AvatarContent;
  }

  // Use Popover for mobile devices and Tooltip for desktop
  if (isMobile) {
    return (
      <Popover>
        <PopoverTrigger asChild aria-label={`${displayName}'s avatar`}>
          {AvatarContent}
        </PopoverTrigger>
        <PopoverContent
          className="w-auto p-2 text-sm"
          side="top"
          sideOffset={8}
          role="tooltip"
        >
          {displayName}
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <Tooltip delayDuration={0}>
      <TooltipTrigger asChild aria-label={`${displayName}'s avatar`}>
        {AvatarContent}
      </TooltipTrigger>
      <TooltipContent role="tooltip" sideOffset={8}>
        {displayName}
      </TooltipContent>
    </Tooltip>
  );
};

export { Avatar };
