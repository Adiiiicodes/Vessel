/**
 * About button component that opens the application info dialog.
 * Features:
 * - Info icon button
 * - Dialog trigger
 * - Accessibility support
 *
 * 
 */

'use client';

import { useRef } from 'react';

import { Info } from 'lucide-react';

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { AboutDialog, type AboutDialogRef } from '@/components/about-dialog';

const AboutButton = () => {
  const aboutDialogRef = useRef<AboutDialogRef>(null);

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            className="icon-btn"
            aria-label="About"
            type="button"
            aria-haspopup="dialog"
            onClick={() => aboutDialogRef.current?.openDialog()}
          >
            <Info className="size-4" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="mr-1">
          About
        </TooltipContent>
      </Tooltip>
      <AboutDialog ref={aboutDialogRef} />
    </>
  );
};

export { AboutButton };
