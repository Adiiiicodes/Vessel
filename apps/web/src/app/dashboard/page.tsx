'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

import { Pencil, Plus, Settings, Square, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { api, isApiError } from '@/lib/api-client';
import { useAuth } from '@/contexts/AuthContext';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

import type {
  AddMemberResponse,
  ContainerStatus,
  Project,
  ProjectResponse,
  ProjectType,
  ProjectsResponse,
  Team,
  TeamMember,
  TeamResponse,
  TeamsResponse,
} from './types';

// ── Constants ────────────────────────────────────────────────────────

const PROJECT_TYPES: { value: ProjectType; label: string }[] = [
  { value: 'nodejs', label: 'Node.js' },
  { value: 'python', label: 'Python' },
  { value: 'nextjs', label: 'Next.js' },
  { value: 'c', label: 'C' },
  { value: 'cpp', label: 'C++' },
  { value: 'csharp', label: 'C# (.NET)' },
  { value: 'java', label: 'Java' },
  { value: 'react', label: 'React' },
  { value: 'angular', label: 'Angular' },
  { value: 'go', label: 'Go' },
  { value: 'ruby', label: 'Ruby' },
  { value: 'php', label: 'PHP' },
  { value: 'htmlcss', label: 'HTML & CSS' },
  { value: 'kotlin', label: 'Kotlin' },
  { value: 'django', label: 'Django' },
];

const STATUS_COLORS: Record<ContainerStatus, string> = {
  running: '#10b981',
  creating: '#f59e0b',
  paused: '#f59e0b',
  stopped: '#ef4444',
  error: '#ef4444',
  'not-assigned': '#6b7280',
};

const TYPE_BADGE_STYLES: Record<ProjectType, { bg: string; text: string }> = {
  nodejs: { bg: 'rgba(16,185,129,0.12)', text: '#10b981' },
  python: { bg: 'rgba(59,130,246,0.12)', text: '#3b82f6' },
  nextjs: { bg: 'rgba(255,255,255,0.08)', text: '#e6edf3' },
  c: { bg: 'rgba(107,114,128,0.15)', text: '#9ca3af' },
  cpp: { bg: 'rgba(59,130,246,0.15)', text: '#60a5fa' },
  csharp: { bg: 'rgba(124,58,237,0.15)', text: '#a855f7' },
  java: { bg: 'rgba(249,115,22,0.15)', text: '#f97316' },
  react: { bg: 'rgba(34,211,238,0.15)', text: '#22d3ee' },
  angular: { bg: 'rgba(248,113,113,0.15)', text: '#f87171' },
  go: { bg: 'rgba(45,212,191,0.15)', text: '#2dd4bf' },
  ruby: { bg: 'rgba(248,113,113,0.18)', text: '#ef4444' },
  php: { bg: 'rgba(99,102,241,0.15)', text: '#818cf8' },
  htmlcss: { bg: 'rgba(107,114,128,0.12)', text: '#e6edf3' },
  kotlin: { bg: 'rgba(249,115,22,0.18)', text: '#fb923c' },
  django: { bg: 'rgba(16,185,129,0.18)', text: '#10b981' },
};

// ── Shared input styles ──────────────────────────────────────────────

const inputClassName =
  'w-full rounded-lg px-3 py-2.5 text-sm text-[#e6edf3] outline-none transition-all placeholder:text-[#7d8590]/50 disabled:opacity-50';
const inputStyle = {
  background: '#161b22',
  border: '1px solid rgba(255,255,255,0.07)',
  fontFamily: 'var(--font-dm-sans)',
};
const labelClassName = 'block text-xs tracking-widest uppercase text-[#7d8590] mb-1.5';
const labelStyle = { fontFamily: 'var(--font-dm-mono)' };

function handleInputFocus(e: React.FocusEvent<HTMLInputElement>) {
  e.currentTarget.style.borderColor = 'rgba(0,229,255,0.4)';
  e.currentTarget.style.boxShadow = '0 0 0 3px rgba(0,229,255,0.08)';
}
function handleInputBlur(e: React.FocusEvent<HTMLInputElement>) {
  e.currentTarget.style.borderColor = 'rgba(255,255,255,0.07)';
  e.currentTarget.style.boxShadow = 'none';
}

// ── Page ─────────────────────────────────────────────────────────────

export default function DashboardPage() {
  const { user } = useAuth();
  const router = useRouter();

  // ─ State ─────────────────────────────────────────────────
  const [teams, setTeams] = useState<Team[]>([]);
  const [selectedTeam, setSelectedTeam] = useState<Team | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [isLoadingTeams, setIsLoadingTeams] = useState(true);
  const [isLoadingProjects, setIsLoadingProjects] = useState(false);

  // Create-team dialog
  const [teamDialogOpen, setTeamDialogOpen] = useState(false);
  const [newTeamName, setNewTeamName] = useState('');
  const [creatingTeam, setCreatingTeam] = useState(false);

  // Create-project dialog
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectType, setNewProjectType] = useState<ProjectType>('nodejs');
  const [creatingProject, setCreatingProject] = useState(false);

  // Team settings dialog
  const [teamSettingsOpen, setTeamSettingsOpen] = useState(false);
  const [editedTeamName, setEditedTeamName] = useState('');
  const [updatingTeam, setUpdatingTeam] = useState(false);

  // ─ Data fetching ─────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;

    async function fetchTeams() {
      try {
        const { teams: data } = await api.get<TeamsResponse>('/teams');
        if (!cancelled) {
          setTeams(data);
          // Auto-select first team
          if (data.length > 0 && !selectedTeam) {
            selectTeam(data[0]);
          }
        }
      } catch (err: unknown) {
        if (!cancelled) {
          toast.error(isApiError(err) ? err.error : 'Failed to load teams');
        }
      } finally {
        if (!cancelled) setIsLoadingTeams(false);
      }
    }

    fetchTeams();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshProjectsForTeam = useCallback(
    async (teamId: string, showErrorToast = true) => {
      try {
        const { projects: allProjects } = await api.get<ProjectsResponse>('/projects');
        setProjects(allProjects.filter((project) => project.teamId === teamId));
      } catch (err: unknown) {
        if (showErrorToast) {
          toast.error(isApiError(err) ? err.error : 'Failed to load projects');
        }
      }
    },
    [],
  );

  const selectTeam = useCallback(async (team: Team) => {
    setSelectedTeam(team);
    setIsLoadingProjects(true);

    try {
      // Fetch full team details (members may need hydration)
      const { team: fullTeam } = await api.get<TeamResponse>(`/teams/${team.teamId}`);
      setSelectedTeam(fullTeam);

      await refreshProjectsForTeam(team.teamId);
    } catch (err: unknown) {
      toast.error(isApiError(err) ? err.error : 'Failed to load team data');
    } finally {
      setIsLoadingProjects(false);
    }
  }, [refreshProjectsForTeam]);

  useEffect(() => {
    if (!selectedTeam?.teamId) return;

    const interval = setInterval(() => {
      void refreshProjectsForTeam(selectedTeam.teamId, false);
    }, 10000);

    return () => clearInterval(interval);
  }, [selectedTeam?.teamId, refreshProjectsForTeam]);

  // ─ Create Team ───────────────────────────────────────────
  const handleCreateTeam = useCallback(async () => {
    const trimmed = newTeamName.trim();
    if (trimmed.length < 3 || trimmed.length > 50) {
      toast.error('Team name must be 3–50 characters');
      return;
    }

    setCreatingTeam(true);
    try {
      const { team } = await api.post<TeamResponse>('/teams', { name: trimmed });
      setTeams((prev) => [...prev, team]);
      selectTeam(team);
      setTeamDialogOpen(false);
      setNewTeamName('');
      toast.success('Team created');
    } catch (err: unknown) {
      toast.error(isApiError(err) ? err.error : 'Failed to create team');
    } finally {
      setCreatingTeam(false);
    }
  }, [newTeamName, selectTeam]);

  // ─ Create Project ────────────────────────────────────────
  const handleCreateProject = useCallback(async () => {
    if (!selectedTeam) return;
    const trimmed = newProjectName.trim();
    if (!trimmed) {
      toast.error('Project name is required');
      return;
    }

    setCreatingProject(true);
    try {
      const { project } = await api.post<ProjectResponse>('/projects', {
        name: trimmed,
        teamId: selectedTeam.teamId,
        type: newProjectType,
      });
      setProjects((prev) =>
        prev.some((p) => p.projectId === project.projectId)
          ? prev
          : [...prev, project],
      );
      setProjectDialogOpen(false);
      setNewProjectName('');
      setNewProjectType('nodejs');

      // The backend creates the project row even when container assignment
      // fails (it returns 201 with container.status === 'error'). Don't claim
      // success in that case — surface the real reason so the user can retry
      // or delete, instead of being dropped into an editor with no container.
      if (project.container?.status === 'error') {
        toast.error(
          project.container.error
            ? `Container setup failed: ${project.container.error}`
            : 'Project created, but container setup failed. Try again or delete it.',
        );
      } else {
        toast.success('Project created — container is being provisioned');
      }
    } catch (err: unknown) {
      toast.error(isApiError(err) ? err.error : 'Failed to create project');
    } finally {
      setCreatingProject(false);
    }
  }, [selectedTeam, newProjectName, newProjectType]);

  // ─ Open Project ──────────────────────────────────────────
  // Refuse to navigate into a project whose container failed to provision —
  // there's nothing to edit/run without a container, so opening it would just
  // drop the user into a broken editor. Keep them on the dashboard and explain
  // how to recover. All other states (creating/running/paused/stopped) open
  // normally; the on-demand backend (re)starts the container when the editor joins.
  const handleOpenProject = useCallback(
    (project: Project) => {
      if (project.container?.status === 'error') {
        toast.error(
          project.container.error
            ? `Can't open — container setup failed: ${project.container.error}`
            : "Can't open — container setup failed. Recreate the project.",
        );
        return;
      }
      router.push(`/project/${project.projectId}`);
    },
    [router],
  );

  // ─ Update Team Name ──────────────────────────────────────
  const handleUpdateTeamName = useCallback(async () => {
    if (!selectedTeam) return;
    const trimmed = editedTeamName.trim();
    if (trimmed.length < 3 || trimmed.length > 50) {
      toast.error('Team name must be 3–50 characters');
      return;
    }
    if (trimmed === selectedTeam.name) {
      setTeamSettingsOpen(false);
      return;
    }

    setUpdatingTeam(true);
    try {
      const { team } = await api.patch<TeamResponse>(`/teams/${selectedTeam.teamId}`, {
        name: trimmed,
      });
      // Update teams list
      setTeams((prev) =>
        prev.map((t) => (t.teamId === team.teamId ? { ...t, name: team.name } : t)),
      );
      // Update selected team
      setSelectedTeam((prev) => (prev ? { ...prev, name: team.name } : prev));
      setTeamSettingsOpen(false);
      toast.success('Team name updated');
    } catch (err: unknown) {
      toast.error(isApiError(err) ? err.error : 'Failed to update team');
    } finally {
      setUpdatingTeam(false);
    }
  }, [selectedTeam, editedTeamName]);

  // Open team settings with current name
  const openTeamSettings = useCallback(() => {
    if (selectedTeam) {
      setEditedTeamName(selectedTeam.name);
      setTeamSettingsOpen(true);
    }
  }, [selectedTeam]);

  // ─ Member callbacks (passed to TeamMembers) ──────────────
  const handleMemberAdded = useCallback(
    (member: AddMemberResponse['member']) => {
      if (!selectedTeam) return;
      const newMember: TeamMember = {
        userId: member.userId,
        username: member.username,
        email: member.email,
        role: member.role,
        joinedAt: new Date().toISOString(),
      };
      setSelectedTeam((prev) =>
        prev ? { ...prev, members: [...prev.members, newMember] } : prev,
      );
    },
    [selectedTeam],
  );

  const handleMemberRemoved = useCallback((userId: string) => {
    setSelectedTeam((prev) =>
      prev
        ? { ...prev, members: prev.members.filter((m) => m.userId !== userId) }
        : prev,
    );
  }, []);

  // ─ Current user role in selected team ────────────────────
  const currentUserRole =
    selectedTeam?.members.find((m) => m.userId === user?.id)?.role ?? 'member';

  // ─ Delete Project ────────────────────────────────────────
  const handleDeleteProject = useCallback(
    async (projectId: string) => {
      try {
        await api.delete(`/projects/${projectId}`);
        setProjects((prev) => prev.filter((p) => p.projectId !== projectId));
        toast.success('Project deleted successfully');
      } catch (err: unknown) {
        toast.error(isApiError(err) ? err.error : 'Failed to delete project');
      }
    },
    [],
  );

  const canDeleteProjects =
    currentUserRole === 'owner' || currentUserRole === 'admin';

  const handleForceStopProject = useCallback(async (projectId: string) => {
    try {
      await api.post(`/projects/${projectId}/container/stop`, { pause: false });
      setProjects((prev) =>
        prev.map((project) =>
          project.projectId === projectId
            ? {
                ...project,
                container: {
                  ...project.container,
                  status: 'stopped',
                },
                canForceStop: false,
              }
            : project,
        ),
      );
      toast.success('Container force-stopped');
    } catch (err: unknown) {
      toast.error(isApiError(err) ? err.error : 'Failed to stop container');
    }
  }, []);

  // ─ Render ────────────────────────────────────────────────
  return (
    <div className="mx-auto flex h-full max-w-7xl flex-col gap-6 p-6 lg:flex-row">
      {/* ── Sidebar: Team list ───────────────────────────────── */}
      <aside className="w-full shrink-0 lg:w-72">
        <div className="mb-4 flex items-center justify-between">
          <h2
            className="text-lg font-bold text-[#e6edf3]"
            style={{ fontFamily: 'var(--font-syne)' }}
          >
            Teams
          </h2>

          {/* Create Team Dialog */}
          <Dialog open={teamDialogOpen} onOpenChange={setTeamDialogOpen}>
            <DialogTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#00e5ff] transition-colors hover:bg-[#161b22]"
                style={{ fontFamily: 'var(--font-dm-sans)' }}
              >
                <Plus className="size-3.5" />
                New
              </button>
            </DialogTrigger>
            <DialogContent
              style={{ background: '#0f1318', borderColor: 'rgba(255,255,255,0.07)' }}
            >
              <DialogHeader>
                <DialogTitle
                  className="text-[#e6edf3]"
                  style={{ fontFamily: 'var(--font-syne)' }}
                >
                  Create Team
                </DialogTitle>
                <DialogDescription className="text-[#7d8590]">
                  Teams let you organize projects and collaborate with others.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <label htmlFor="team-name" className={labelClassName} style={labelStyle}>
                  Team name
                </label>
                <input
                  id="team-name"
                  value={newTeamName}
                  onChange={(e) => setNewTeamName(e.target.value)}
                  placeholder="3–50 characters"
                  className={inputClassName}
                  style={inputStyle}
                  onFocus={handleInputFocus}
                  onBlur={handleInputBlur}
                  disabled={creatingTeam}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleCreateTeam();
                  }}
                />
              </div>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="secondary">Cancel</Button>
                </DialogClose>
                <Button
                  onClick={handleCreateTeam}
                  disabled={creatingTeam || newTeamName.trim().length < 3}
                  className="font-bold"
                  style={{
                    background: '#00e5ff',
                    color: '#090c10',
                    fontFamily: 'var(--font-syne)',
                  }}
                >
                  {creatingTeam ? 'Creating…' : 'Create'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>

        {/* Team list */}
        {isLoadingTeams ? (
          <TeamListSkeleton />
        ) : teams.length === 0 ? (
          <EmptyState
            message="No teams yet"
            hint="Create a team to get started"
          />
        ) : (
          <ul className="space-y-1">
            {teams.map((team) => (
              <li key={team.teamId}>
                <button
                  type="button"
                  onClick={() => selectTeam(team)}
                  className={`w-full rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${
                    selectedTeam?.teamId === team.teamId
                      ? 'bg-[#161b22] text-[#e6edf3]'
                      : 'text-[#7d8590] hover:bg-[#161b22]/60 hover:text-[#e6edf3]'
                  }`}
                  style={{ fontFamily: 'var(--font-dm-sans)' }}
                >
                  <span className="font-medium">{team.name}</span>
                  <span className="ml-2 text-xs text-[#7d8590]">
                    {team.members.length} member{team.members.length !== 1 ? 's' : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      {/* ── Main: Team details & Projects ────────────────────── */}
      <section className="flex-1 space-y-6">
        {selectedTeam ? (
          <>
            {/* Team header + Create Project */}
            <div className="flex items-start justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <h1
                    className="text-2xl font-bold text-[#e6edf3]"
                    style={{ fontFamily: 'var(--font-syne)' }}
                  >
                    {selectedTeam.name}
                  </h1>
                  {/* Team Settings Button - only for admin/owner */}
                  {(currentUserRole === 'owner' || currentUserRole === 'admin') && (
                    <button
                      type="button"
                      onClick={openTeamSettings}
                      className="rounded-md p-1.5 text-[#7d8590] transition-colors hover:bg-[#161b22] hover:text-[#e6edf3]"
                      aria-label="Team settings"
                    >
                      <Settings className="size-4" />
                    </button>
                  )}
                </div>
                <p
                  className="mt-1 text-sm text-[#7d8590]"
                  style={{ fontFamily: 'var(--font-dm-sans)' }}
                >
                  {projects.length} project{projects.length !== 1 ? 's' : ''} ·{' '}
                  {selectedTeam.members.length} member
                  {selectedTeam.members.length !== 1 ? 's' : ''}
                </p>
              </div>

              <div className="flex items-center gap-2">
                {/* Team Settings Dialog */}
                <Dialog open={teamSettingsOpen} onOpenChange={setTeamSettingsOpen}>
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
                        Team Settings
                      </DialogTitle>
                      <DialogDescription className="text-[#7d8590]">
                        Manage your team configuration.
                      </DialogDescription>
                    </DialogHeader>
                    <div className="space-y-4">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="edit-team-name"
                          className={labelClassName}
                          style={labelStyle}
                        >
                          Team name
                        </label>
                        <input
                          id="edit-team-name"
                          value={editedTeamName}
                          onChange={(e) => setEditedTeamName(e.target.value)}
                          placeholder="3–50 characters"
                          className={inputClassName}
                          style={inputStyle}
                          onFocus={handleInputFocus}
                          onBlur={handleInputBlur}
                          disabled={updatingTeam}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleUpdateTeamName();
                          }}
                        />
                      </div>
                    </div>
                    <DialogFooter>
                      <DialogClose asChild>
                        <Button variant="secondary">Cancel</Button>
                      </DialogClose>
                      <Button
                        onClick={handleUpdateTeamName}
                        disabled={updatingTeam || editedTeamName.trim().length < 3}
                        className="font-bold"
                        style={{
                          background: '#00e5ff',
                          color: '#090c10',
                          fontFamily: 'var(--font-syne)',
                        }}
                      >
                        {updatingTeam ? 'Saving…' : 'Save Changes'}
                      </Button>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>

                {/* Create Project Dialog */}
                <Dialog open={projectDialogOpen} onOpenChange={setProjectDialogOpen}>
                  <DialogTrigger asChild>
                    <Button
                      className="font-bold"
                      style={{
                        background: '#00e5ff',
                        color: '#090c10',
                        fontFamily: 'var(--font-syne)',
                        boxShadow: '0 0 20px rgba(0,229,255,0.15)',
                      }}
                  >
                    <Plus className="mr-1.5 size-4" />
                    New Project
                  </Button>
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
                      Create Project
                    </DialogTitle>
                    <DialogDescription className="text-[#7d8590]">
                      A container will be provisioned automatically.
                    </DialogDescription>
                  </DialogHeader>
                  <div className="space-y-4">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="project-name"
                        className={labelClassName}
                        style={labelStyle}
                      >
                        Project name
                      </label>
                      <input
                        id="project-name"
                        value={newProjectName}
                        onChange={(e) => setNewProjectName(e.target.value)}
                        placeholder="my-awesome-project"
                        className={inputClassName}
                        style={inputStyle}
                        onFocus={handleInputFocus}
                        onBlur={handleInputBlur}
                        disabled={creatingProject}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className={labelClassName} style={labelStyle}>
                        Project type
                      </label>
                      <Select
                        value={newProjectType}
                        onValueChange={(val) => setNewProjectType(val as ProjectType)}
                        disabled={creatingProject}
                      >
                        <SelectTrigger
                          className="text-[#e6edf3]"
                          style={{
                            background: '#161b22',
                            borderColor: 'rgba(255,255,255,0.07)',
                            fontFamily: 'var(--font-dm-sans)',
                          }}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent
                          portaled={false}
                          style={{
                            background: '#161b22',
                            borderColor: 'rgba(255,255,255,0.07)',
                          }}
                        >
                          {PROJECT_TYPES.map((pt) => (
                            <SelectItem key={pt.value} value={pt.value}>
                              {pt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="secondary">Cancel</Button>
                    </DialogClose>
                    <Button
                      onClick={handleCreateProject}
                      disabled={creatingProject || !newProjectName.trim()}
                      className="font-bold"
                      style={{
                        background: '#00e5ff',
                        color: '#090c10',
                        fontFamily: 'var(--font-syne)',
                      }}
                    >
                      {creatingProject ? 'Creating…' : 'Create Project'}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </div>
            </div>

            {/* Projects Grid */}
            {isLoadingProjects ? (
              <ProjectGridSkeleton />
            ) : projects.length === 0 ? (
              <EmptyState
                message="No projects in this team"
                hint="Create a project to start coding"
              />
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {projects.map((project) => (
                  <ProjectCard
                    key={project.projectId}
                    project={project}
                    onClick={() => handleOpenProject(project)}
                    canDelete={canDeleteProjects}
                    onDelete={handleDeleteProject}
                    onForceStop={handleForceStopProject}
                  />
                ))}
              </div>
            )}

            {/* Team Members */}
            {user && (
              <TeamMembers
                teamId={selectedTeam.teamId}
                members={selectedTeam.members}
                currentUserId={user.id}
                currentUserRole={currentUserRole}
                onMemberAdded={handleMemberAdded}
                onMemberRemoved={handleMemberRemoved}
              />
            )}
          </>
        ) : (
          !isLoadingTeams && (
            <EmptyState
              message="Select a team or create one"
              hint="Teams let you organize projects and invite collaborators"
            />
          )
        )}
      </section>
    </div>
  );
}

// ── Sub-components (file-local, no prop-drilling) ────────────────────

function ProjectCard({
  project,
  onClick,
  canDelete,
  onDelete,
  onForceStop,
}: {
  project: Project;
  onClick: () => void;
  canDelete?: boolean;
  onDelete?: (projectId: string) => void;
  onForceStop?: (projectId: string) => Promise<void>;
}) {
  const [deleting, setDeleting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const containerStatus = (project.container?.status ?? 'not-assigned') as ContainerStatus;
  const activeTeammateCount = project.activeTeammateCount ?? 0;
  const canForceStop = Boolean(onForceStop) && (project.canForceStop ?? (
    containerStatus === 'running' && activeTeammateCount === 0
  ));
  const typeMeta = TYPE_BADGE_STYLES[project.type] ?? TYPE_BADGE_STYLES.nodejs;

  const handleDelete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!onDelete) return;
    setDeleting(true);
    await onDelete(project.projectId);
    setDeleting(false);
  };

  const handleForceStop = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!onForceStop || !canForceStop) return;

    setStopping(true);
    await onForceStop(project.projectId);
    setStopping(false);
  };

  return (
    <div
      className="group relative w-full rounded-xl border p-4 text-left transition-all hover:-translate-y-0.5"
      style={{
        background: '#0f1318',
        borderColor: 'rgba(255,255,255,0.07)',
        boxShadow: '0 0 30px rgba(0,229,255,0.03)',
      }}
    >
      {/* Delete button */}
      {canDelete && (
        <div className="absolute right-2 top-2 z-10">
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <button
                type="button"
                onClick={(e) => e.stopPropagation()}
                className="rounded-md p-1.5 text-[#7d8590] opacity-0 transition-all hover:bg-red-500/10 hover:text-red-400 group-hover:opacity-100"
                aria-label={`Delete ${project.name}`}
                disabled={deleting}
              >
                <Trash2 className="size-3.5" />
              </button>
            </AlertDialogTrigger>
            <AlertDialogContent
              className="max-w-[34rem] gap-5"
              style={{
                background: '#0f1318',
                borderColor: 'rgba(255,255,255,0.07)',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <AlertDialogHeader>
                <AlertDialogTitle className="text-[#e6edf3]">
                  Delete project &ldquo;{project.name}&rdquo;?
                </AlertDialogTitle>
                <AlertDialogDescription className="text-[#7d8590]">
                  This action is{' '}
                  <strong className="text-red-400">permanent and irreversible</strong>.
                </AlertDialogDescription>
                <div className="space-y-2 text-sm text-[#7d8590]">
                  <p className="text-[#b1bac4]">The following will be deleted:</p>
                  <ul className="list-inside list-disc space-y-1">
                    <li>All project files and data from the server</li>
                    <li>The running container and its contents</li>
                    <li>Command history and resource stats</li>
                    <li>All records in the database</li>
                  </ul>
                </div>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={handleDelete}
                  disabled={deleting}
                  className="bg-red-600 text-white hover:bg-red-700"
                >
                  {deleting ? 'Deleting…' : 'Delete Project'}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}

      <button
        type="button"
        onClick={onClick}
        className="w-full text-left"
      >
        <div className="mb-3 flex items-center justify-between">
          <h3
            className="truncate text-sm font-semibold text-[#e6edf3] group-hover:text-[#00e5ff]"
            style={{ fontFamily: 'var(--font-syne)' }}
          >
            {project.name}
          </h3>
          {/* Container status dot */}
          <span
            className="size-2.5 shrink-0 rounded-full"
            title={containerStatus}
            style={{ background: STATUS_COLORS[containerStatus] }}
          />
        </div>

        <div className="flex items-center gap-2">
          <span
            className="rounded-md px-2 py-0.5 text-xs font-medium"
            style={{
              background: typeMeta.bg,
              color: typeMeta.text,
              fontFamily: 'var(--font-dm-mono)',
            }}
          >
            {project.type}
          </span>
          <span
            className="text-xs text-[#7d8590]"
            style={{ fontFamily: 'var(--font-dm-mono)' }}
          >
            {new Date(project.createdAt).toLocaleDateString()}
          </span>
        </div>
      </button>

      {canForceStop && (
        <div className="mt-3 flex items-center justify-between gap-2">
          <span
            className="text-xs text-[#7d8590]"
            style={{ fontFamily: 'var(--font-dm-mono)' }}
          >
            No active teammates
          </span>
          <button
            type="button"
            onClick={handleForceStop}
            disabled={stopping}
            className="inline-flex items-center gap-1.5 rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-xs font-medium text-red-300 transition-colors hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-60"
            style={{ fontFamily: 'var(--font-dm-sans)' }}
          >
            <Square className="size-3" />
            {stopping ? 'Stopping…' : 'Force Stop'}
          </button>
        </div>
      )}
    </div>
  );
}

function EmptyState({ message, hint }: { message: string; hint: string }) {
  return (
    <div
      className="flex flex-col items-center justify-center rounded-xl border px-6 py-16"
      style={{
        background: '#0f1318',
        borderColor: 'rgba(255,255,255,0.07)',
      }}
    >
      <p
        className="text-sm font-medium text-[#7d8590]"
        style={{ fontFamily: 'var(--font-dm-sans)' }}
      >
        {message}
      </p>
      <p
        className="mt-1 text-xs text-[#7d8590]/60"
        style={{ fontFamily: 'var(--font-dm-mono)' }}
      >
        {hint}
      </p>
    </div>
  );
}

function TeamListSkeleton() {
  return (
    <div className="space-y-2">
      {[1, 2, 3].map((i) => (
        <div
          key={i}
          className="h-11 animate-pulse rounded-lg"
          style={{ background: '#161b22' }}
        />
      ))}
    </div>
  );
}

function ProjectGridSkeleton() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {[1, 2, 3].map((i) => (
        <div
          key={i}
          className="h-24 animate-pulse rounded-xl"
          style={{ background: '#161b22' }}
        />
      ))}
    </div>
  );
}

function TeamMembers({
  teamId,
  members,
  currentUserId,
  currentUserRole,
  onMemberAdded,
  onMemberRemoved,
}: {
  teamId: string;
  members: TeamMember[];
  currentUserId: string;
  currentUserRole: string;
  onMemberAdded: (member: AddMemberResponse['member']) => void;
  onMemberRemoved: (userId: string) => void;
}) {
  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [invitingMember, setInvitingMember] = useState(false);

  const handleInviteMember = useCallback(async () => {
    const trimmed = inviteEmail.trim();
    if (!trimmed) {
      toast.error('Email is required');
      return;
    }

    setInvitingMember(true);
    try {
      const { member } = await api.post<AddMemberResponse>(`/teams/${teamId}/members`, {
        userEmail: trimmed,
      });
      onMemberAdded(member);
      setInviteDialogOpen(false);
      setInviteEmail('');
      toast.success('Member invited');
    } catch (err: unknown) {
      toast.error(isApiError(err) ? err.error : 'Failed to invite member');
    } finally {
      setInvitingMember(false);
    }
  }, [teamId, inviteEmail, onMemberAdded]);

  const handleRemoveMember = useCallback(
    async (userId: string) => {
      try {
        await api.delete(`/teams/${teamId}/members/${userId}`);
        onMemberRemoved(userId);
        toast.success('Member removed');
      } catch (err: unknown) {
        toast.error(isApiError(err) ? err.error : 'Failed to remove member');
      }
    },
    [teamId, onMemberRemoved],
  );

  const isAdmin = currentUserRole === 'owner' || currentUserRole === 'admin';

  return (
    <div className="rounded-xl border p-6" style={{ background: '#0f1318', borderColor: 'rgba(255,255,255,0.07)' }}>
      <div className="mb-4 flex items-center justify-between">
        <h3 className="text-lg font-semibold text-[#e6edf3]" style={{ fontFamily: 'var(--font-syne)' }}>
          Team Members
        </h3>
        {isAdmin && (
          <Dialog open={inviteDialogOpen} onOpenChange={setInviteDialogOpen}>
            <DialogTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[#00e5ff] transition-colors hover:bg-[#161b22]"
                style={{ fontFamily: 'var(--font-dm-sans)' }}
              >
                <Plus className="size-3.5" />
                Invite
              </button>
            </DialogTrigger>
            <DialogContent style={{ background: '#0f1318', borderColor: 'rgba(255,255,255,0.07)' }}>
              <DialogHeader>
                <DialogTitle className="text-[#e6edf3]" style={{ fontFamily: 'var(--font-syne)' }}>
                  Invite Member
                </DialogTitle>
              </DialogHeader>
              <div className="space-y-1.5">
                <label htmlFor="invite-email" className={labelClassName} style={labelStyle}>
                  Email address
                </label>
                <input
                  id="invite-email"
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  placeholder="member@example.com"
                  className={inputClassName}
                  style={inputStyle}
                  onFocus={handleInputFocus}
                  onBlur={handleInputBlur}
                  disabled={invitingMember}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleInviteMember();
                  }}
                />
              </div>
              <DialogFooter>
                <DialogClose asChild>
                  <Button variant="secondary">Cancel</Button>
                </DialogClose>
                <Button
                  onClick={handleInviteMember}
                  disabled={invitingMember || !inviteEmail.trim()}
                  className="font-bold"
                  style={{
                    background: '#00e5ff',
                    color: '#090c10',
                    fontFamily: 'var(--font-syne)',
                  }}
                >
                  {invitingMember ? 'Inviting…' : 'Send Invite'}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </div>
      <div className="space-y-2">
        {members.map((member) => {
          const canRemove =
            isAdmin &&
            member.userId !== currentUserId &&
            member.role !== 'owner';

          return (
            <div
              key={member.userId}
              className="flex items-center justify-between rounded-lg px-3 py-2.5"
              style={{ background: '#161b22' }}
            >
              <div>
                <p className="text-sm font-medium text-[#e6edf3]" style={{ fontFamily: 'var(--font-dm-sans)' }}>
                  {member.username}
                  {member.userId === currentUserId && (
                    <span className="ml-1.5 text-xs text-[#7d8590]">(you)</span>
                  )}
                </p>
                <p className="text-xs text-[#7d8590]" style={{ fontFamily: 'var(--font-dm-mono)' }}>
                  {member.email}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span
                  className="rounded-md px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
                  style={{
                    background:
                      member.role === 'owner'
                        ? 'rgba(0,229,255,0.12)'
                        : member.role === 'admin'
                          ? 'rgba(245,158,11,0.12)'
                          : 'rgba(125,133,144,0.12)',
                    color:
                      member.role === 'owner'
                        ? '#00e5ff'
                        : member.role === 'admin'
                          ? '#f59e0b'
                          : '#7d8590',
                    fontFamily: 'var(--font-dm-mono)',
                  }}
                >
                  {member.role}
                </span>
                {canRemove && (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <button
                        type="button"
                        className="rounded-md p-1.5 text-[#7d8590] transition-colors hover:bg-red-500/10 hover:text-red-400"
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
                          onClick={() => handleRemoveMember(member.userId)}
                          className="bg-red-600 text-white hover:bg-red-700"
                        >
                          Remove
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
