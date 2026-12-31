/**
 * Navigation button component that handles project leaving confirmation.
 * Features:
 * - Dialog trigger
 * - Accessible controls
 * - Styling customization
 */

import { FocusEvent, useRef } from 'react';

import { LogOut } from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { LeaveDialog, type LeaveDialogRef } from '@/components/leave-dialog';

interface LeaveButtonProps {
  readonly className?: string;
}

const LeaveButton = ({ className }: LeaveButtonProps) => {
  const leaveDialogRef = useRef<LeaveDialogRef>(null);

  const handleButtonClick = () => {
    leaveDialogRef.current?.openDialog();
  };

  const handleTooltipFocus = (e: FocusEvent) => {
    e.preventDefault();
  };

  return (
    <>
      <Tooltip>
        <TooltipTrigger onFocus={handleTooltipFocus} asChild>
          <button
            type="button"
            aria-label="Leave project"
            aria-haspopup="dialog"
            aria-expanded="false"
            className={cn('icon-btn', className)}
            onClick={handleButtonClick}
          >
            <LogOut
              className="size-4"
              strokeWidth={2}
              aria-hidden="true"
            />
          </button>
        </TooltipTrigger>
        <TooltipContent
          role="tooltip"
          aria-label="Leave Project"
          sideOffset={8}
          className="mr-1"
        >
          <p>Leave project</p>
        </TooltipContent>
      </Tooltip>
      <LeaveDialog ref={leaveDialogRef} aria-label="Confirm leaving project" />
    </>
  );
};

export { LeaveButton };
