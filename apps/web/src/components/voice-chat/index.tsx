/**
 * Voice Chat Component
 *
 * Provides audio communication controls for team collaboration.
 * Features:
 * - Auto-join on project entry (optional)
 * - Mute/unmute microphone
 * - Speaker on/off toggle
 * - Participant list with mute indicators
 * - Leave voice chat button
 *
 * UI/UX Design:
 * - Compact floating panel in toolbar area
 * - Clear visual feedback for mute/speaker state
 * - Accessible keyboard navigation
 * - Responsive design for different screen sizes
 */

'use client';

import { memo, useEffect, useState } from 'react';

import {
  Headphones,
  Mic,
  MicOff,
  PhoneOff,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { Socket } from '@/lib/socket';
import { toast } from 'sonner';

import { cn } from '@/lib/utils';
import { useVoiceChat, type VoiceParticipant } from '@/hooks/use-voice-chat';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { Avatar } from '@/components/avatar';

interface VoiceChatProps {
  socket: Socket | null;
  /** The workspace whose voice room this joins. */
  workspaceId: string;
  autoJoin?: boolean;
}

/**
 * Participant indicator showing mute status
 */
const ParticipantIndicator = memo(function ParticipantIndicator({
  participant,
}: {
  participant: VoiceParticipant;
}) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="relative">
            <Avatar
              user={{ id: participant.userId, username: participant.username }}
              className="size-6 border-2 border-background"
            />
            {participant.isMuted && (
              <div
                className="absolute -bottom-0.5 -right-0.5 rounded-full bg-destructive p-0.5"
                aria-label="Muted"
              >
                <MicOff className="size-2 text-destructive-foreground" />
              </div>
            )}
          </div>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <p>
            {participant.username}
            {participant.isMuted ? ' (muted)' : ''}
          </p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
});

/**
 * Voice chat control panel
 */
const VoiceChat = memo(function VoiceChat({
  socket,
  workspaceId,
  autoJoin = false,
}: VoiceChatProps) {
  const {
    isJoined,
    isJoining,
    isMuted,
    isSpeakerOff,
    participants,
    error,
    joinVoiceChat,
    leaveVoiceChat,
    toggleMute,
    toggleSpeaker,
  } = useVoiceChat(socket, workspaceId);

  const [hasAutoJoined, setHasAutoJoined] = useState(false);

  // Auto-join voice chat if enabled
  useEffect(() => {
    if (autoJoin && socket && !isJoined && !isJoining && !hasAutoJoined) {
      setHasAutoJoined(true);
      joinVoiceChat();
    }
  }, [autoJoin, socket, isJoined, isJoining, hasAutoJoined, joinVoiceChat]);

  // Show error toast
  useEffect(() => {
    if (error) {
      toast.error(error);
    }
  }, [error]);

  // Not joined - show join button
  if (!isJoined) {
    return (
      <div className="flex items-center" role="region" aria-label="Voice Chat">
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                onClick={joinVoiceChat}
                disabled={isJoining || !socket}
                className={cn(
                  'flex items-center gap-x-1 rounded-md px-2 text-vessel-muted transition-all hover:bg-white/[0.06] hover:text-vessel-text',
                  isJoining && 'animate-pulse'
                )}
                aria-label="Join voice chat"
              >
                <Headphones className="size-4" />
                <span className="sr-only sm:not-sr-only sm:text-xs">
                  {isJoining ? 'Joining...' : 'Voice'}
                </span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <p>{isJoining ? 'Connecting to voice chat...' : 'Join voice chat'}</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    );
  }

  // Joined - show controls
  return (
    <div
      className="flex items-center gap-x-1 rounded-lg border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5"
      role="region"
      aria-label="Voice Chat Controls"
    >
      {/* Participant avatars */}
      {participants.length > 0 && (
        <div className="mr-1 flex -space-x-1.5" aria-label="Voice participants">
          {participants.slice(0, 4).map((participant) => (
            <ParticipantIndicator key={participant.connectionId} participant={participant} />
          ))}
          {participants.length > 4 && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div
                    className="flex size-6 items-center justify-center rounded-full
                      bg-muted text-[10px] font-medium"
                  >
                    +{participants.length - 4}
                  </div>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  <p>{participants.length - 4} more in voice</p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
        </div>
      )}

      {/* Mute toggle */}
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant={isMuted ? 'destructive' : 'ghost'}
              size="icon"
              onClick={toggleMute}
              className="size-7 rounded-md"
              aria-label={isMuted ? 'Unmute microphone' : 'Mute microphone'}
              aria-pressed={isMuted}
            >
              {isMuted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <p>{isMuted ? 'Unmute' : 'Mute'}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      {/* Speaker toggle */}
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant={isSpeakerOff ? 'secondary' : 'ghost'}
              size="icon"
              onClick={toggleSpeaker}
              className="size-7 rounded-md"
              aria-label={isSpeakerOff ? 'Turn on speaker' : 'Turn off speaker'}
              aria-pressed={isSpeakerOff}
            >
              {isSpeakerOff ? (
                <VolumeX className="size-3.5" />
              ) : (
                <Volume2 className="size-3.5" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <p>{isSpeakerOff ? 'Turn on speaker' : 'Turn off speaker'}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      {/* Leave button */}
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={leaveVoiceChat}
              className="size-7 rounded-md text-red-400/80 hover:bg-red-500/10 hover:text-red-400"
              aria-label="Leave voice chat"
            >
              <PhoneOff className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <p>Leave voice chat</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  );
});

export { VoiceChat };
export type { VoiceChatProps };
