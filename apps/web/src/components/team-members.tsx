'use client';

/**
 * A team's member list, its invitation form, and the one removal rule that is
 * not obvious.
 *
 * THE INVITATION DOES NOT RETURN A MEMBER. `POST /teams/:id/members` answers the
 * same `{message}` whether the address belongs to a registered user, to nobody
 * at all, or to somebody already in the team — anyone can create a team, so a
 * response that varied with the lookup would be a user-enumeration oracle
 * available to every account on the platform. The previous version of this file
 * read `response.member.userId` off that body and pushed the result into the
 * list, which rendered a row of `undefined`s for an invitation that may not have
 * reached anybody. So this one re-reads the team instead, and says plainly that
 * it cannot confirm who joined.
 *
 * WHO MAY REMOVE WHOM (`TeamService.removeMember`): an owner or admin removes
 * anyone; any member removes themselves; NOBODY removes the owner, including the
 * owner. The owner guard runs before the permission check, so an owner's own
 * "leave" is refused rather than half-applied.
 */

import { useCallback, useState } from 'react';

import { Plus, UserMinus } from 'lucide-react';
import { toast } from 'sonner';

import { api, isApiError } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { HoldButton } from '@/components/ui/hold-button';
import { Skeleton } from '@/components/ui/skeleton';

import type {
  InviteResponse,
  InviteRole,
  MessageResponse,
  TeamDetail,
  TeamMember,
} from '@/app/dashboard/types';

interface TeamMembersProps {
  teamId: string;
  /** Null while `GET /teams/:id` is in flight. */
  team: TeamDetail | null;
  currentUserId: string;
  /** Re-read the team — the caller owns the fetch, this component owns the writes. */
  onChanged: () => void;
}

const messageOf = (err: unknown, fallback: string): string =>
  isApiError(err) ? err.error : fallback;

/** A member's row, and the placeholder row that stands in for one. */
const MEMBER_ROW = 'flex min-h-[3.75rem] items-center justify-between gap-3 py-3';

/** Email, handle, name — whichever the join actually produced. */
function labelFor(member: TeamMember): string {
  return member.handle ?? member.name ?? member.email ?? member.userId;
}

export function TeamMembers({
  teamId,
  team,
  currentUserId,
  onChanged,
}: TeamMembersProps) {
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<InviteRole>('member');
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  const canManage = team?.role === 'owner' || team?.role === 'admin';

  const handleInvite = useCallback(async (): Promise<void> => {
    const address = email.trim();
    if (!address) {
      toast.error('An email address is required');
      return;
    }

    setInviting(true);
    try {
      const { message } = await api.post<InviteResponse>(
        `/teams/${teamId}/members`,
        { email: address, role },
      );
      setInviteOpen(false);
      setEmail('');
      setRole('member');
      // The API's own words. It is deliberately non-committal, and paraphrasing
      // it into "Invited!" would be this component inventing a fact the
      // response withheld.
      toast.success(message);
      onChanged();
    } catch (err: unknown) {
      toast.error(messageOf(err, 'Could not send that invitation'));
    } finally {
      setInviting(false);
    }
  }, [teamId, email, role, onChanged]);

  const handleRemove = useCallback(
    async (userId: string): Promise<void> => {
      setRemoving(userId);
      try {
        const { message } = await api.delete<MessageResponse>(
          `/teams/${teamId}/members/${userId}`,
        );
        toast.success(message);
        onChanged();
      } catch (err: unknown) {
        toast.error(messageOf(err, 'Could not remove that member'));
      } finally {
        setRemoving(null);
      }
    },
    [teamId, onChanged],
  );

  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-baseline gap-2.5">
          <h3 className="display text-2xl">Members</h3>
          {team && (
            <span className="text-sm tabular-nums text-vessel-muted">{team.members.length}</span>
          )}
        </div>

        {canManage && (
          <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
            <DialogTrigger asChild>
              <Button variant="ghost" size="sm">
                <Plus className="size-3.5" aria-hidden="true" />
                Invite
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Invite by email</DialogTitle>
                <DialogDescription>
                  The reply is the same whether or not that address has an account
                  here. That is deliberate, so this page cannot be used to find
                  out who is registered.
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-5 py-2">
                <div className="space-y-1.5">
                  <label htmlFor="invite-email" className="field-label">
                    Email address
                  </label>
                  <input
                    id="invite-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="them@example.com"
                    disabled={inviting}
                    className="field"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleInvite();
                    }}
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="invite-role" className="field-label">
                    Role
                  </label>
                  <select
                    id="invite-role"
                    value={role}
                    onChange={(e) => setRole(e.target.value as InviteRole)}
                    disabled={inviting}
                    className="field"
                  >
                    <option value="member">Member, who can open the workspaces</option>
                    <option value="admin">Admin, who can also invite and rename</option>
                  </select>
                  {/* 'owner' is absent on purpose: a team has exactly one owner,
                      recorded on teams.owner_id, and it is the row the removal
                      route refuses to delete. */}
                </div>
              </div>

              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="ghost">Cancel</Button>
                </DialogClose>
                <Button
                  onClick={() => void handleInvite()}
                  busy={inviting}
                  disabled={!email.trim()}
                >
                  {inviting ? 'Sending…' : 'Send invitation'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </div>

      {/* The placeholder rows are the height of a member's row, so the list
          does not move when the team arrives and fades in over them. */}
      {!team ? (
        <ul className="divide-y divide-vessel-line border-y border-vessel-line" aria-hidden="true">
          {[0, 1].map((i) => (
            <li key={i} className={MEMBER_ROW}>
              <Skeleton className="h-4 w-40" />
              <Skeleton className="mr-[6.5rem] h-5 w-16 rounded-full" />
            </li>
          ))}
        </ul>
      ) : (
        <ul className="animate-fade-in divide-y divide-vessel-line border-y border-vessel-line">
          {team.members.map((member) => {
            const isSelf = member.userId === currentUserId;
            const isOwner = member.role === 'owner';
            const removable = !isOwner && (canManage || isSelf);

            return (
              <li key={member.userId} className={MEMBER_ROW}>
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm text-vessel-text">
                    <span className="truncate">{labelFor(member)}</span>
                    {isSelf && <span className="chip capitalize">you</span>}
                  </p>
                  {member.email && member.email !== labelFor(member) && (
                    <p className="truncate text-xs text-vessel-muted">{member.email}</p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <span className="chip capitalize">{member.role}</span>
                  {/* The slot keeps its width when it is empty, so the roles
                      line up down the list.

                      HELD, NOT CLICKED. This deletes a membership and nothing
                      asks twice, so one stray click must not be enough. A press
                      that is let go early says what the button wants. */}
                  <div className="flex w-24 justify-end">
                    {removable && (
                      <HoldButton
                        onConfirm={() => void handleRemove(member.userId)}
                        onReleaseEarly={() =>
                          toast(
                            isSelf
                              ? 'Press and hold to leave this team'
                              : `Press and hold to remove ${labelFor(member)}`,
                          )
                        }
                        disabled={removing === member.userId}
                        aria-label={
                          isSelf
                            ? 'Leave this team'
                            : `Remove ${labelFor(member)} from this team`
                        }
                        title="Hold to confirm"
                        className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-vessel-danger transition-colors hover:bg-vessel-danger/10 disabled:opacity-50 data-[holding=true]:text-vessel-text"
                      >
                        <UserMinus className="size-3.5" aria-hidden="true" />
                        {isSelf ? 'Leave' : 'Remove'}
                      </HoldButton>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
