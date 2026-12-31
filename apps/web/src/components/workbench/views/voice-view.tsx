/**
 * The Voice view: who is in the room, as the hub sees it.
 *
 * The join/mute control is NOT duplicated here. `<VoiceChat/>` lives in the
 * title bar (joined on click), and a second mounted copy would open a second
 * `voice:join` and a second set of peer connections for the same person —
 * `voice:participants` is per connection, so the roster would show the user
 * twice and each browser would negotiate with itself.
 */

'use client';

import { Mic } from 'lucide-react';

import { Avatar } from '@/components/avatar';
import { usePresence } from '@/hooks/use-presence';

export function VoiceView() {
  const { participants, selfId } = usePresence();

  return (
    <div className="flex h-full flex-col">
      <header className="view-header">Voice</header>

      <div className="flex-1 overflow-y-auto p-2" data-testid="voice-roster">
        {participants.length === 0 ? (
          <p className="p-1 text-[0.8125rem] leading-relaxed text-vessel-muted">
            Nobody is connected yet. People are listed here as they join the workspace.
          </p>
        ) : (
          <ul className="flex flex-col">
            {participants.map((entry) => (
              <li
                key={entry.connectionId}
                className="flex items-center gap-x-2 px-1 py-1.5 text-[0.8125rem] text-vessel-text"
              >
                <Avatar
                  user={{ id: entry.userId, username: entry.username }}
                  size="sm"
                  showTooltip={false}
                  currentUserId={selfId}
                />
                <span className="truncate">{entry.username}</span>
                {entry.userId === selfId && (
                  <span className="text-[0.6875rem] text-vessel-muted">(you)</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <footer className="flex items-center gap-x-2 border-t border-vessel-line px-3 py-2 text-xs text-vessel-muted">
        <Mic className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Mute and join are on the toolbar, top right.</span>
      </footer>
    </div>
  );
}
