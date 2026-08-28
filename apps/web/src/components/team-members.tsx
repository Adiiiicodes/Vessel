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

import { Loader2, Plus, UserMinus } from 'lucide-react';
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
    <section className="rounded-xl border border-border bg-card p-5">
      <div className="mb-4 flex items-center justify-between">
        <h3 className="font-syne text-base font-semibold text-foreground">
          Members
          {team && (
            <span className="ml-2 font-dm-mono text-xs font-normal text-muted-foreground">
              {team.members.length}
            </span>
          )}
        </h3>

        {canManage && (
          <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
            <DialogTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 rounded-lg px-2 py-1 font-dm-sans text-xs font-medium text-primary transition-colors hover:bg-secondary"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                Invite
              </button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle className="font-syne">Invite by email</DialogTitle>
                <DialogDescription>
                  The reply is the same whether or not that address has an account
                  here — that is deliberate, so this page cannot be used to find
                  out who is registered.
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="invite-email"
                    className="block font-dm-mono text-xs uppercase tracking-widest text-muted-foreground"
                  >
                    Email address
                  </label>
                  <input
                    id="invite-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="them@example.com"
                    disabled={inviting}
                    className="w-full rounded-lg border border-border bg-secondary px-3 py-2.5 font-dm-sans text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-primary/50 disabled:opacity-50"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleInvite();
                    }}
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="invite-role"
                    className="block font-dm-mono text-xs uppercase tracking-widest text-muted-foreground"
                  >
                    Role
                  </label>
                  <select
                    id="invite-role"
                    value={role}
                    onChange={(e) => setRole(e.target.value as InviteRole)}
                    disabled={inviting}
                    className="w-full rounded-lg border border-border bg-secondary px-3 py-2.5 font-dm-sans text-sm text-foreground outline-none transition-colors focus:border-primary/50 disabled:opacity-50"
                  >
                    <option value="member">Member — can open the workspaces</option>
                    <option value="admin">Admin — can also invite and rename</option>
                  </select>
                  {/* 'owner' is absent on purpose: a team has exactly one owner,
                      recorded on teams.owner_id, and it is the row the removal
                      route refuses to delete. */}
                </div>
              </div>

              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="secondary">Cancel</Button>
                </DialogClose>
                <Button
                  onClick={() => void handleInvite()}
                  disabled={inviting || !email.trim()}
                  className="font-syne font-bold"
                >
                  {inviting ? 'Sending…' : 'Send invitation'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </div>

      {!team ? (
        <div className="space-y-2" aria-hidden="true">
          {[0, 1].map((i) => (
            <div key={i} className="h-10 animate-pulse rounded-lg bg-secondary" />
          ))}
        </div>
      ) : (
        <ul className="divide-y divide-border">
          {team.members.map((member) => {
            const isSelf = member.userId === currentUserId;
            const isOwner = member.role === 'owner';
            const removable = !isOwner && (canManage || isSelf);

            return (
              <li
                key={member.userId}
                className="flex items-center justify-between gap-3 py-2.5"
              >
                <div className="min-w-0">
                  <p className="truncate font-dm-sans text-sm text-foreground">
                    {labelFor(member)}
                    {isSelf && (
                      <span className="ml-2 font-dm-mono text-xs text-muted-foreground">
                        you
                      </span>
                    )}
                  </p>
                  {member.email && member.email !== labelFor(member) && (
                    <p className="truncate font-dm-mono text-xs text-muted-foreground">
                      {member.email}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <span className="rounded-md bg-secondary px-2 py-0.5 font-dm-mono text-xs text-muted-foreground">
                    {member.role}
                  </span>
                  {removable && (
                    <button
                      type="button"
                      onClick={() => void handleRemove(member.userId)}
                      disabled={removing === member.userId}
                      aria-label={
                        isSelf
                          ? 'Leave this team'
                          : `Remove ${labelFor(member)} from this team`
                      }
                      className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                    >
                      {removing === member.userId ? (
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <UserMinus className="size-3.5" aria-hidden="true" />
                      )}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
