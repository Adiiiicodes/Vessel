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
import { Button } from '@/components/ui/button';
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
          <Button
            aria-label="Leave project"
            aria-haspopup="dialog"
            aria-expanded="false"
            size="icon"
            variant="ghost"
            className={cn(
              'animate-fade-in-top size-7 rounded-md p-0 text-vessel-muted transition-all hover:bg-red-500/10 hover:text-red-400',
              className,
            )}
            onClick={handleButtonClick}
          >
            <LogOut
              className="size-4"
              strokeWidth={2}
              aria-hidden="true"
            />
          </Button>
        </TooltipTrigger>
        <TooltipContent
          role="tooltip"
          aria-label="Leave Project"
          sideOffset={8}
          className="mr-1"
        >
          <p>Leave Project</p>
        </TooltipContent>
      </Tooltip>
      <LeaveDialog ref={leaveDialogRef} aria-label="Confirm leaving project" />
    </>
  );
};

export { LeaveButton };
