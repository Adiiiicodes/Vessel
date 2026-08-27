'use client';

import { useCallback, useState } from 'react';

import { Trash2, UserPlus } from 'lucide-react';
import { toast } from 'sonner';

import { api, isApiError } from '@/lib/api-client';
import { generateColor } from '@/lib/utils';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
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

import type { AddMemberResponse, MemberRole, TeamMember } from '@/app/dashboard/types';

// ── Props ────────────────────────────────────────────────────────────

interface TeamMembersProps {
  teamId: string;
  members: TeamMember[];
  currentUserId: string;
  currentUserRole: MemberRole | string;
  onMemberAdded: (member: AddMemberResponse['member']) => void;
  onMemberRemoved: (userId: string) => void;
}

// ── Component ────────────────────────────────────────────────────────

export function TeamMembers({
  teamId,
  members,
  currentUserId,
  currentUserRole,
  onMemberAdded,
  onMemberRemoved,
}: TeamMembersProps) {
  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [isInviting, setIsInviting] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const isAdmin = currentUserRole === 'owner' || currentUserRole === 'admin';

  // ─ Invite member ──────────────────────────────────────────
  const handleInvite = useCallback(async () => {
    const email = inviteEmail.trim();
    if (!email) return;

    setIsInviting(true);
    try {
      const data = await api.post<AddMemberResponse>(
        `/teams/${teamId}/members`,
        { userEmail: email },
      );
      onMemberAdded(data.member);
      setInviteDialogOpen(false);
      setInviteEmail('');
      toast.success(`${data.member.username} added to team`);
    } catch (err: unknown) {
      toast.error(isApiError(err) ? err.error : 'Failed to invite member');
    } finally {
      setIsInviting(false);
    }
  }, [inviteEmail, teamId, onMemberAdded]);

  // ─ Remove member ──────────────────────────────────────────
  const handleRemove = useCallback(
    async (userId: string) => {
      setRemovingId(userId);
      try {
        await api.delete(`/teams/${teamId}/members/${userId}`);
        onMemberRemoved(userId);
        toast.success('Member removed');
      } catch (err: unknown) {
        toast.error(isApiError(err) ? err.error : 'Failed to remove member');
      } finally {
        setRemovingId(null);
      }
    },
    [teamId, onMemberRemoved],
  );

  return (
    <div
      className="rounded-xl border p-5"
      style={{
        background: '#0f1318',
        borderColor: 'rgba(255,255,255,0.07)',
      }}
    >
      <div className="mb-4 flex items-center justify-between">
        <h3
          className="text-sm font-bold text-[#e6edf3]"
          style={{ fontFamily: 'var(--font-syne)' }}
        >
          Members
        </h3>

        {isAdmin && (
          <Dialog open={inviteDialogOpen} onOpenChange={setInviteDialogOpen}>
            <DialogTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#00e5ff] transition-colors hover:bg-[#161b22]"
                style={{ fontFamily: 'var(--font-dm-sans)' }}
              >
                <UserPlus className="size-3.5" />
                Invite
              </button>
            </DialogTrigger>
            <DialogContent
              style={{
                background: '#0f1318',
                borderColor: 'rgba(255,255,255,0.07)',
              }}
            >
              <DialogHeader>
                <DialogTitle
                  className="text-[#e6edf3]"
                  style={{ fontFamily: 'var(--font-syne)' }}
                >
                  Invite Member
                </DialogTitle>
                <DialogDescription className="text-[#7d8590]">
                  Enter the email of the user you want to add to this team.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <label
                  htmlFor="invite-email"
                  className="block text-xs tracking-widest uppercase text-[#7d8590]"
                  style={{ fontFamily: 'var(--font-dm-mono)' }}
                >
                  Email address
                </label>
                <input
                  id="invite-email"
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="user@example.com"
                  disabled={isInviting}
                  className="w-full rounded-lg px-3 py-2.5 text-sm text-[#e6edf3] outline-none transition-all placeholder:text-[#7d8590]/50 disabled:opacity-50"
                  style={{
                    background: '#161b22',
                    border: '1px solid rgba(255,255,255,0.07)',
                    fontFamily: 'var(--font-dm-sans)',
                  }}
                  onFocus={(e) => {
                    e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)';
                    e.currentTarget.style.boxShadow = '0 0 0 3px rgba(0,229,255,0.08)';
                  }}
                  onBlur={(e) => {
                    e.currentTarget.style.borderColor = 'rgba(255,255,255,0.07)';
                    e.currentTarget.style.boxShadow = 'none';
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleInvite();
                  }}
                />
              </div>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="secondary">Cancel</Button>
                </DialogClose>
                <Button
                  onClick={handleInvite}
                  disabled={isInviting || !inviteEmail.trim()}
                  className="font-bold"
                  style={{
                    background: '#00e5ff',
                    color: '#090c10',
                    fontFamily: 'var(--font-syne)',
                  }}
                >
                  {isInviting ? 'Inviting…' : 'Add Member'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </div>

      {/* Member list */}
      <ul className="space-y-2">
        {members.map((member) => {
          const colors = generateColor(member.userId);
          const initials = (member.username ?? member.email ?? '?')
            .slice(0, 2)
            .toUpperCase();
          const canRemove =
            isAdmin && member.userId !== currentUserId && member.role !== 'owner';

          return (
            <li
              key={member.userId}
              className="flex items-center gap-3 rounded-lg px-3 py-2 transition-colors hover:bg-[#161b22]/60"
            >
              {/* Avatar */}
              <div
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-bold"
                style={{
                  background: colors.backgroundColor,
                  color: colors.color,
                  fontFamily: 'var(--font-dm-mono)',
                }}
              >
                {initials}
              </div>

              {/* Info */}
              <div className="min-w-0 flex-1">
                <p
                  className="truncate text-sm font-medium text-[#e6edf3]"
                  style={{ fontFamily: 'var(--font-dm-sans)' }}
                >
                  {member.username ?? member.email ?? 'Unknown'}
                  {member.userId === currentUserId && (
                    <span className="ml-1.5 text-xs text-[#7d8590]">(you)</span>
                  )}
                </p>
                {member.email && member.username && (
                  <p
                    className="truncate text-xs text-[#7d8590]"
                    style={{ fontFamily: 'var(--font-dm-mono)' }}
                  >
                    {member.email}
                  </p>
                )}
              </div>

              {/* Role badge */}
              <RoleBadge role={member.role} />

              {/* Remove button */}
              {canRemove && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <button
                      type="button"
                      disabled={removingId === member.userId}
                      className="rounded-md p-1.5 text-[#7d8590] opacity-0 transition-all hover:bg-red-500/10 hover:text-red-400 group-hover:opacity-100 [li:hover>&]:opacity-100"
                      aria-label={`Remove ${member.username ?? 'member'}`}
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </AlertDialogTrigger>
                  <AlertDialogContent
                    style={{
                      background: '#0f1318',
                      borderColor: 'rgba(255,255,255,0.07)',
                    }}
                  >
                    <AlertDialogHeader>
                      <AlertDialogTitle className="text-[#e6edf3]">
                        Remove member?
                      </AlertDialogTitle>
                      <AlertDialogDescription className="text-[#7d8590]">
                        {member.username ?? member.email} will lose access to all
                        projects in this team.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() => handleRemove(member.userId)}
                        className="bg-red-600 text-white hover:bg-red-700"
                      >
                        Remove
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ── Role badge (file-local) ──────────────────────────────────────────

const ROLE_STYLES: Record<string, { bg: string; text: string }> = {
  owner: { bg: 'rgba(0,229,255,0.12)', text: '#00e5ff' },
  admin: { bg: 'rgba(245,158,11,0.12)', text: '#f59e0b' },
  member: { bg: 'rgba(125,133,144,0.12)', text: '#7d8590' },
};

function RoleBadge({ role }: { role: string }) {
  const style = ROLE_STYLES[role] ?? ROLE_STYLES.member;
  return (
    <span
      className="shrink-0 rounded-md px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
      style={{
        background: style.bg,
        color: style.text,
        fontFamily: 'var(--font-dm-mono)',
      }}
    >
      {role}
    </span>
  );
}
