/**
 * User list component that displays active room participants.
 * Features:
 * - Avatar stack display
 * - Scrollable interface
 * - Accessible markup
 *
 * 
 */

import type { User } from '@/types/user';

import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area';
import { Avatar } from '@/components/avatar';

interface UserListProps {
  users: User[];
}

const UserList = ({ users }: UserListProps) => {
  const totalUsers = users.length;

  return (
    <div role="region" aria-label="Active users">
      <ScrollArea
        className="max-w-8 min-[375px]:max-w-16 sm:max-w-28 lg:max-w-52"
        aria-label={`${totalUsers} active users in this session`}
      >
        {/* Padded, so the scroll area clips neither an avatar's ring nor its
            focus outline. */}
        <div className="flex -space-x-2 p-1" role="list">
          {users.map((user) => (
            <div key={user.id} role="listitem">
              <Avatar key={user.id} user={user} />
            </div>
          ))}
        </div>
        <ScrollBar
          orientation="horizontal"
          className="h-1.5"
          aria-orientation="horizontal"
          aria-label="Scroll through user avatars"
        />
      </ScrollArea>
    </div>
  );
};

export { UserList };
