/**
 * Project page component that provides collaborative coding environment.
 * Features:
 * - Real-time code synchronization via WebSocket
 * - Multi-cursor support for collaboration
 * - Resizable panels for editor, terminal, preview
 * - File tree navigation with lock indicators
 * - Container status monitoring
 */

'use client';

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useParams, useRouter } from 'next/navigation';

import type { Monaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';
import type { Socket } from '@/lib/socket';
import { toast } from 'sonner';

import {
  ClientEvents,
  ServerEvents,
  type FileContentPayload,
  type FileLock,
  type FileLockedPayload,
  type FileOpenedPayload,
} from '@vessel/contract';

import { ExecutionResultType, type ExecutionResult } from '@/types/terminal';
import type { User } from '@/types/user';

import { api, getStoredUser, getToken } from '@/lib/api-client';
import { initEditorTheme } from '@/lib/init-editor-theme';
import { connectSocket, disconnectSocket, getSocket } from '@/lib/socket';
import { cn } from '@/lib/utils';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@/components/ui/resizable';
import { AIDocPanel } from '@/components/ai/AIDocPanel';
import { CodeEditor } from '@/components/code-editor';
import { FileLockedOverlay } from '@/components/code-editor/components/file-locked-overlay';
import { FileTree } from '@/components/file-tree';
import { LeaveButton } from '@/components/leave-button';
import { Notepad } from '@/components/notepad';
import { SettingsButton } from '@/components/settings-button';
import { Spinner } from '@/components/spinner';
import {
  StatusBar,
  type StatusBarCursorPosition,
} from '@/components/status-bar';
import { Terminal } from '@/components/terminal';
import { Toolbar } from '@/components/toolbar';
import { UserList } from '@/components/user-list';
import { VoiceChat } from '@/components/voice-chat';

// Language map (shared with CodeEditor and terminal)
const LANG_MAP: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript',
  js: 'javascript', jsx: 'javascript',
  py: 'python', json: 'json',
  html: 'html', css: 'css', md: 'markdown',
};

function detectLanguage(filepath: string | null): string {
  if (!filepath) return 'plaintext';
  const ext = filepath.split('.').pop()?.toLowerCase();
  return (ext && LANG_MAP[ext]) || 'plaintext';
}

function isSameOrNestedPath(targetPath: string, candidatePath: string): boolean {
  return candidatePath === targetPath || candidatePath.startsWith(`${targetPath}/`);
}

function remapPath(currentPath: string, oldPath: string, newPath: string): string {
  if (currentPath === oldPath) {
    return newPath;
  }

  if (currentPath.startsWith(`${oldPath}/`)) {
    return `${newPath}${currentPath.slice(oldPath.length)}`;
  }

  return currentPath;
}

/** Project data from backend */
interface ProjectData {
  projectId: string;
  name: string;
  teamId: string;
  type: string;
  container?: {
    containerId?: string;
    status?: string;
    hostPort?: number;
    error?: string;
  };
}

const MemoizedToolbar = memo(function MemoizedToolbar({
  monaco,
  editor,
  onOpenLocal,
  users,
  socket,
  workspaceId,
  showNotepad,
  showTerminal,
  showAIDoc,
  setShowNotepad,
  setShowTerminal,
  setShowAIDoc,
}: {
  monaco: Monaco;
  editor: monaco.editor.IStandaloneCodeEditor;
  onOpenLocal: () => void;
  users: User[];
  socket: Socket | null;
  workspaceId: string;
  showNotepad: boolean;
  showTerminal: boolean;
  showAIDoc: boolean;
  setShowNotepad: Dispatch<SetStateAction<boolean>>;
  setShowTerminal: Dispatch<SetStateAction<boolean>>;
  setShowAIDoc: Dispatch<SetStateAction<boolean>>;
}) {
  return (
    <div
      className="fixed z-20 flex w-full items-center justify-between gap-x-2
        border-b border-white/[0.06] bg-[color:var(--toolbar-bg-secondary)]
        px-3 py-1.5 backdrop-blur-xl"
    >
      <div
        className="animate-fade-in-top flex items-center gap-x-3"
        role="group"
        aria-label="Editor Toolbar"
      >
        {/* Brand mark */}
        <div className="flex items-center gap-x-1.5 pr-2 border-r border-white/[0.06]">
          <div className="size-2 rounded-full bg-[#00e5ff] shadow-[0_0_8px_rgba(0,229,255,0.5)]" />
          <span className="hidden text-xs font-syne font-semibold tracking-wide text-[#00e5ff]/90 sm:inline">
            CodeX
          </span>
        </div>
        <Toolbar
          monaco={monaco}
          editor={editor}
          onOpenLocal={onOpenLocal}
          setShowNotepad={setShowNotepad}
          setShowTerminal={setShowTerminal}
          setShowAIDoc={setShowAIDoc}
          showNotepad={showNotepad}
          showTerminal={showTerminal}
          showAIDoc={showAIDoc}
        />
      </div>
      
      <nav aria-label="Collaboration Tools">
        <div className="flex items-center gap-x-1.5 sm:gap-x-2">
          <UserList users={users} />
          <VoiceChat socket={socket} workspaceId={workspaceId} autoJoin />
          <div className="h-4 w-px bg-white/[0.08]" />
          <SettingsButton monaco={monaco} editor={editor} />
          <LeaveButton />
        </div>
      </nav>
    </div>
  );
});

const MemoizedNotepad = memo(function MemoizedNotepad({
  markdown,
  socket,
  workspaceId,
  version,
  updatedBy,
}: {
  markdown: string;
  socket: Socket | null;
  workspaceId: string;
  version: number;
  updatedBy: string;
}) {
  return (
    <Notepad
      markdown={markdown}
      socket={socket}
      workspaceId={workspaceId}
      version={version}
      updatedBy={updatedBy}
    />
  );
});

const MemoizedTerminal = memo(function MemoizedTerminal({
  results,
  setResults,
  socket,
  currentFile,
  fileContent,
  language,
  projectId,
  projectType,
  onApplyFix,
}: {
  results: ExecutionResult[];
  setResults: Dispatch<SetStateAction<ExecutionResult[]>>;
  socket: Socket | null;
  currentFile?: string | null;
  fileContent?: string;
  language?: string;
  projectId?: string;
  projectType?: string;
  onApplyFix?: (newContent: string) => void;
}) {
  return (
    <Terminal
      results={results}
      setResults={setResults}
      socket={socket}
      currentFile={currentFile}
      fileContent={fileContent}
      language={language}
      projectId={projectId}
      projectType={projectType}
      onApplyFix={onApplyFix}
    />
  );
});

const MemoizedStatusBar = memo(function MemoizedStatusBar({
  monaco,
  editor,
  cursorPosition,
  containerStatus,
  currentFile,
}: {
  monaco: Monaco;
  editor: monaco.editor.IStandaloneCodeEditor;
  cursorPosition: StatusBarCursorPosition;
  containerStatus?: string;
  currentFile?: string | null;
}) {
  return (
    <StatusBar
      monaco={monaco}
      editor={editor}
      cursorPosition={cursorPosition}
      containerStatus={containerStatus}
      currentFile={currentFile}
    />
  );
});

export default function Project() {
  const params = useParams();
  const projectId = String(params.projectId);
  const router = useRouter();
 

  // UI visibility state
  const [showFileExplorer] = useState(true);
  const [showNotepad, setShowNotepad] = useState(true);
  const [showTerminal, setShowTerminal] = useState(true);
  const [showAIDoc, setShowAIDoc] = useState(true);

  // AI Explain panel state
  const [aiDocSelection, setAiDocSelection] = useState('');

  // Editor state
  const [code, setCode] = useState<string | null>(null);
  const [monaco, setMonaco] = useState<Monaco | null>(null);
  const [editor, setEditor] = useState<monaco.editor.IStandaloneCodeEditor | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const [cursorPosition, setCursorPosition] = useState<StatusBarCursorPosition>({
    line: 1,
    column: 1,
    selected: 0,
  });
  const [defaultCode, setDefaultCode] = useState<string | null>('');

  // Collaboration state
  const [socket, setSocket] = useState<Socket | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  // `presence:left` carries no username, so the roster is the only place the
  // name still exists when someone goes. A ref, because the handler is
  // registered once and must not close over a stale list.
  const usersRef = useRef<User[]>([]);
  const [fileLocks, setFileLocks] = useState<FileLock[]>([]);
  const [currentFile, setCurrentFile] = useState<string | null>(null);
  const currentFileRef = useRef<string | null>(null);
  const skipUpdateRef = useRef(false);

  // Locked file state - when viewing a file locked by another user
  const [lockedFileInfo, setLockedFileInfo] = useState<{
    filename: string;
    lockedBy: string;
    lockedByUsername: string;
  } | null>(null);

  // Container state
  const [containerStatus, setContainerStatus] = useState<string>('unknown');

  // Store teamId for reconnection handling
  const [teamId, setTeamId] = useState<string | null>(null);
  const teamIdRef = useRef<string | null>(null);

  // Other state
  const [mdContent, setMdContent] = useState<string | null>(null);
  const [notepadVersion, setNotepadVersion] = useState(0);
  const [output, setOutput] = useState<ExecutionResult[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const isLoadingRef = useRef(true);

  // Project type (set after project fetch, used by AI Error Detective)
  const [projectType, setProjectType] = useState<string | undefined>(undefined);

  // Keep refs in sync with state
  useEffect(() => {
    currentFileRef.current = currentFile;
  }, [currentFile]);

  useEffect(() => {
    teamIdRef.current = teamId;
  }, [teamId]);

  useEffect(() => {
    isLoadingRef.current = isLoading;
  }, [isLoading]);

  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  useEffect(() => {
    monacoRef.current = monaco;
  }, [monaco]);

  useEffect(() => {
    usersRef.current = users;
  }, [users]);

  const clearOpenFileState = useCallback((options?: { clearEditor?: boolean }) => {
    setCurrentFile(null);
    currentFileRef.current = null;
    setLockedFileInfo(null);

    if (options?.clearEditor !== false) {
      setDefaultCode('');
      setCode('');
      skipUpdateRef.current = true;
      editorRef.current?.setValue('');
      skipUpdateRef.current = false;
    }
  }, []);

  const closeCurrentProjectFile = useCallback(() => {
    const activePath = currentFileRef.current;
    const sock = getSocket();

    if (sock?.connected && activePath) {
      sock.emit(ClientEvents.FileClose, { path: activePath });
    }

    clearOpenFileState();
  }, [clearOpenFileState]);

  // Handle file unlock - when another user closes a file we're viewing as locked
  useEffect(() => {
    if (!socket || !lockedFileInfo) return;

    const handleFileUnlocked = (data: { path: string }) => {
      if (data.path === lockedFileInfo.filename) {
        // File was unlocked - clear the locked overlay and notify user
        setLockedFileInfo(null);
        toast.info(`${lockedFileInfo.filename.split('/').pop()} is now available. Click to open.`);
      }
    };

    socket.on(ServerEvents.FileClosed, handleFileUnlocked);

    return () => {
      socket.off(ServerEvents.FileClosed, handleFileUnlocked);
    };
  }, [socket, lockedFileInfo]);

  // Get current user ID helper
  const getCurrentUserId = useCallback((): string => {
    const stored = getStoredUser();
    return stored?.id || stored?.userId || '';
  }, []);

  // Socket connection and project initialization
  useEffect(() => {
    initEditorTheme();

    const token = getToken();
    if (!token) {
      router.replace('/');
      return;
    }

    let mounted = true;
    let retryCount = 0;
    const MAX_RETRIES = 3;
    const RETRY_DELAY = 2000;
    let retryTimeout: NodeJS.Timeout | null = null;

    const init = async (isRetry = false) => {
      try {
        if (isRetry) {
          toast.info(`Retrying connection... (${retryCount}/${MAX_RETRIES})`);
        }

        // 1. Fetch project details to get teamId
        const { project } = await api.get<{ project: ProjectData }>(
          `/projects/${projectId}`,
        );
        if (!mounted) return;

        // Store project type for AI context
        if (project.type) setProjectType(project.type);

        // Store teamId for reconnection handling
        setTeamId(project.teamId);

        // If backend reports container error, there's no container to edit/run —
        // don't open the editor at all. Send the user back to the dashboard with
        // the reason. (Defense-in-depth: the dashboard already blocks opening an
        // errored project; this also covers direct URL navigation / shared links.)
        if (project.container?.status === 'error') {
          const msg = project.container?.error || 'Container setup failed. Please recreate the project.';
          setIsLoading(false);
          toast.error(msg);
          router.replace('/dashboard');
          return;
        }

        // 2. Connect socket
        const sock = connectSocket(token);
        setSocket(sock);

        // Fail fast if we don't join within 15s, then retry
        const joinTimeout = setTimeout(() => {
          if (mounted && retryCount < MAX_RETRIES) {
            retryCount++;
            sock.disconnect();
            setSocket(null);
            retryTimeout = setTimeout(() => init(true), RETRY_DELAY);
          } else if (mounted) {
            setIsLoading(false);
            setDefaultCode('// Failed to join project: timeout after retries');
            setMdContent('# Error\n\nTimed out connecting to the project. Please refresh the page to try again.');
            toast.error('Timed out joining the project. Please refresh to retry.');
          }
        }, 15000);

        // 3. Join the workspace room.
        //
        // The workspace id IS the project id: the REST API still calls the unit
        // a project (`GET /projects/:id`) and the socket contract calls it a
        // workspace, but they name the same row. `teamId` is gone from the
        // frame — membership is resolved from the JWT at the handshake now
        // (socket-contract.md section 1 rule 4), not re-queried per event.
        sock.emit(ClientEvents.WorkspaceJoin, { workspaceId: projectId });

        // 4. Register event listeners
        registerSocketListeners(sock, joinTimeout);
      } catch (err) {
        console.error('Failed to initialize project:', err);
        
        // Retry on network errors
        if (mounted && retryCount < MAX_RETRIES) {
          retryCount++;
          toast.error(`Connection failed. Retrying... (${retryCount}/${MAX_RETRIES})`);
          retryTimeout = setTimeout(() => init(true), RETRY_DELAY);
        } else {
          toast.error('Failed to load project after multiple attempts');
          if (mounted) {
            setIsLoading(false);
            setDefaultCode('// Failed to load project');
            setMdContent('# Error\n\nFailed to connect to the project. Please refresh the page to try again.');
          }
        }
      }
    };

    const registerSocketListeners = (sock: Socket, joinTimeout: NodeJS.Timeout) => {
      // Handle socket reconnection - re-emit join-project to restore session context
      sock.on('connect', () => {
        // Only re-join if we have teamId (means we already joined once)
        if (teamIdRef.current && !isLoadingRef.current) {
          console.debug('[Socket] Reconnected - re-joining workspace');
          sock.emit(ClientEvents.WorkspaceJoin, { workspaceId: projectId });
        }
      });

      // Joined. `workspace:joined` is the entire initial state in one frame —
      // roster, locks, notepad and lifecycle state. codex needed four events
      // for this (`joined-project`, `active-locks`, `container-status`, plus
      // the notes riding on the first) and they could arrive in any order.
      sock.on(ServerEvents.WorkspaceJoined, (data) => {
        clearTimeout(joinTimeout);
        setIsLoading(false);
        setDefaultCode('');
        setMdContent(
          data.notepad.content || '# Project Notes\n\nAdd your notes here...',
        );
        setNotepadVersion(data.notepad.version);
        setUsers(
          data.presence.map((entry) => ({
            id: entry.userId,
            username: entry.username,
          })),
        );
        setFileLocks(data.locks);
        setContainerStatus(data.state);
      });

      // Connection errors
      sock.on('connect_error', (err) => {
        clearTimeout(joinTimeout);
        setIsLoading(false);
        setDefaultCode('// Connection error');
        setMdContent(`# Error\n\n${err.message || 'Failed to connect to server.'}`);
        toast.error(`Socket error: ${err.message || 'failed to connect'}`);
      });

      // Generic socket errors. THE ONLY registration of this event: a second
      // one at the end of this function raised a second identical toast for
      // every error frame and cleared the join timeout again. This is the copy
      // that survived because it also stops the join spinner, which is what an
      // error arriving mid-join has to do.
      sock.on(ServerEvents.Error, (data) => {
        clearTimeout(joinTimeout);
        setIsLoading(false);
        toast.error(data.message);
      });

      // The full lock table, rebuilt on join and reconnect
      sock.on(ServerEvents.FileLocks, (data) => {
        setFileLocks(data.locks || []);
      });

      // Someone joined
      sock.on(ServerEvents.PresenceJoined, (data) => {
        const { userId, username } = data.presence;
        setUsers((prev) => {
          if (prev.some((u) => u.id === userId)) return prev;
          return [...prev, { id: userId, username }];
        });
        toast.info(`${username} joined the project`);
      });

      // Someone left. The frame names only the user id, so the display name
      // has to be read out of the roster before the entry is dropped.
      sock.on(ServerEvents.PresenceLeft, (data) => {
        const leaving = usersRef.current.find((u) => u.id === data.userId);
        setUsers((prev) => prev.filter((u) => u.id !== data.userId));
        toast.info(`${leaving?.username ?? 'A collaborator'} left the project`);
      });

      // File opened (lock acquired). The frame now carries the whole FileLock,
      // so there is nothing left to reconstruct here.
      sock.on(ServerEvents.FileOpened, (data) => {
        setFileLocks((prev) => [
          ...prev.filter((l) => l.path !== data.path),
          data.lock,
        ]);
      });

      // File closed (lock released)
      sock.on(ServerEvents.FileClosed, (data) => {
        setFileLocks((prev) => prev.filter((l) => l.path !== data.path));
        // Clear the locked file overlay if the file we were trying to open was released
        setLockedFileInfo((prev) => (prev?.filename === data.path ? null : prev));
      });

      sock.on(ServerEvents.FileDeleted, (data) => {
        setFileLocks((prev) =>
          prev.filter((lock) => !isSameOrNestedPath(data.path, lock.path)),
        );

        const activePath = currentFileRef.current;
        if (activePath && isSameOrNestedPath(data.path, activePath)) {
          clearOpenFileState();
        }
      });

      sock.on(ServerEvents.FileRenamed, (data) => {
        setFileLocks((prev) =>
          prev.map((lock) =>
            isSameOrNestedPath(data.from, lock.path)
              ? { ...lock, path: remapPath(lock.path, data.from, data.to) }
              : lock,
          ),
        );

        const activePath = currentFileRef.current;
        if (!activePath || !isSameOrNestedPath(data.from, activePath)) {
          return;
        }

        const nextPath = remapPath(activePath, data.from, data.to);
        setCurrentFile(nextPath);
        currentFileRef.current = nextPath;
        setLockedFileInfo((prev) =>
          prev?.filename && isSameOrNestedPath(data.from, prev.filename)
            ? {
                ...prev,
                filename: remapPath(prev.filename, data.from, data.to),
              }
            : prev,
        );
      });

      // Workspace lifecycle. `state` is a union now, not a free string, so
      // "hibernated" (resumable) is finally distinguishable from "stopped".
      sock.on(ServerEvents.WorkspaceStatus, (data) => {
        setContainerStatus(data.state);
      });

      sock.on(ServerEvents.WorkspaceError, (data) => {
        toast.error(`Workspace error: ${data.message}`);
      });

      // Terminal output — stream chunks are appended to the last output entry
      // so live logs appear in a single block instead of creating hundreds of entries
      sock.on(ServerEvents.TerminalOutput, (data) => {
          setOutput((prev) => {
            const last = prev[prev.length - 1];
            // Append to the last entry if it's a streaming output (same type)
            if (
              last &&
              last.language === 'shell' &&
              (last.type === ExecutionResultType.OUTPUT ||
                last.type === ExecutionResultType.ERROR) &&
              last.run.code === 0
            ) {
              const updated = { ...last, run: { ...last.run } };
              if (data.stream === 'stdout') {
                updated.run.stdout = (updated.run.stdout || '') + data.data;
              } else {
                updated.run.stderr = (updated.run.stderr || '') + data.data;
              }
              updated.run.output = (updated.run.output || '') + data.data;
              return [...prev.slice(0, -1), updated];
            }
            // Otherwise create a new entry
            return [
              ...prev,
              {
                language: 'shell',
                version: '1.0.0',
                run: {
                  stdout: data.stream === 'stdout' ? data.data : '',
                  stderr: data.stream === 'stderr' ? data.data : '',
                  code: 0,
                  signal: null,
                  output: data.data,
                },
                timestamp: new Date(),
                type:
                  data.stream === 'stderr'
                    ? ExecutionResultType.ERROR
                    : ExecutionResultType.OUTPUT,
              },
            ];
          });
      });

      // Command result — sent when the command finishes
      // stdout/stderr are already streamed, so only add an entry if there's an error code
      sock.on(ServerEvents.CommandResult, (data) => {
          if (data.exitCode !== 0) {
            setOutput((prev) => [
              ...prev,
              {
                language: 'shell',
                version: '1.0.0',
                run: {
                  stdout: data.stdout || '',
                  stderr: data.stderr || '',
                  code: data.exitCode,
                  signal: null,
                  output:
                    (data.stdout || '') + (data.stderr ? '\n' + data.stderr : ''),
                },
                timestamp: new Date(),
                type: ExecutionResultType.ERROR,
              },
            ]);
          }
      });
    };

    init();

    return () => {
      mounted = false;
      if (retryTimeout) {
        clearTimeout(retryTimeout);
      }
      // Close current file to release lock
      const sock = getSocket();
      if (currentFileRef.current && sock) {
        sock.emit(ClientEvents.FileClose, { path: currentFileRef.current });
      }
      disconnectSocket();
    };
  }, [clearOpenFileState, projectId, router]);

  // File selection handler
  const handleFileSelect = useCallback(
    (filepath: string) => {
      const sock = getSocket();
      if (!sock) return;

      // Don't re-open the same file
      if (filepath === currentFileRef.current && !lockedFileInfo) {
        return;
      }

      // Clear any previous locked file info
      setLockedFileInfo(null);

      // Store the previous file so we can close it ONLY on successful open
      const previousFile = currentFileRef.current;

      // Handler for successful file open (lock acquired)
      const handleFileOpened = (data: FileOpenedPayload) => {
        if (data.path !== filepath) return;

        // Mark this file as the current one as soon as we own the lock to avoid stale
        // state where a quick file switch leaves the previous lock hanging.
        setCurrentFile(filepath);
        currentFileRef.current = filepath;

        // SUCCESS - Now close the previous file (release lock)
        if (previousFile && previousFile !== filepath) {
          sock.emit(ClientEvents.FileClose, { path: previousFile });
        }

        // Listen for content (one-time handler) - REGISTER BEFORE emitting read-file
        const handleFileContent = (contentData: FileContentPayload) => {
          if (contentData.path === filepath) {
            setDefaultCode(contentData.content);
            
            // Use refs to get the latest editor/monaco instances (avoid stale closures)
            const currentEditor = editorRef.current;
            const currentMonaco = monacoRef.current;
            
            if (currentEditor) {
              skipUpdateRef.current = true;
              currentEditor.setValue(contentData.content);
              skipUpdateRef.current = false;

              // Detect language from file extension
              const ext = filepath.split('.').pop()?.toLowerCase();
              const langMap: Record<string, string> = {
                ts: 'typescript',
                tsx: 'typescript',
                js: 'javascript',
                jsx: 'javascript',
                py: 'python',
                json: 'json',
                html: 'html',
                css: 'css',
                md: 'markdown',
              };
              const language = langMap[ext || ''] || 'plaintext';
              if (currentMonaco) {
                const model = currentEditor.getModel();
                if (model) {
                  currentMonaco.editor.setModelLanguage(model, language);
                }
              }
            }
            sock.off(ServerEvents.FileContent, handleFileContent);
          }
        };

        // Register content handler BEFORE emitting read-file to avoid race condition
        sock.on(ServerEvents.FileContent, handleFileContent);

        // Now request the file content
        sock.emit(ClientEvents.FileRead, { path: filepath });

        // Cleanup this handler
        sock.off(ServerEvents.FileOpened, handleFileOpened);
        sock.off(ServerEvents.FileLocked, handleFileLocked);
      };

      // Handler for file locked by another user
      const handleFileLocked = (data: FileLockedPayload) => {
        if (data.path !== filepath) return;

        // File is locked - show the locked overlay
        // DON'T set currentFile - we don't own this file
        // DON'T close previous file - keep the user where they were
        setLockedFileInfo({
          filename: filepath,
          lockedBy: data.lockedBy.userId,
          lockedByUsername: data.lockedBy.username || 'Another user',
        });

        // Cleanup handlers
        sock.off(ServerEvents.FileOpened, handleFileOpened);
        sock.off(ServerEvents.FileLocked, handleFileLocked);
      };

      // Register handlers BEFORE emitting open-file
      sock.on(ServerEvents.FileOpened, handleFileOpened);
      sock.on(ServerEvents.FileLocked, handleFileLocked);

      // Try to open the new file (acquire lock) - DON'T close previous until
      // success. No projectId or teamId ride along any more: the connection is
      // already scoped to one workspace by the join.
      sock.emit(ClientEvents.FileOpen, { path: filepath });
    },
    [lockedFileInfo],
  );

  // Monaco setup callbacks
  const handleMonacoSetup = useCallback((monacoInstance: Monaco) => {
    setMonaco(monacoInstance);
  }, []);

  const handleEditorSetup = useCallback(
    (editorInstance: monaco.editor.IStandaloneCodeEditor) => {
      setEditor(editorInstance);
    },
    [],
  );

  // AI Error Detective — apply fix: write corrected content to the open file via socket
  const handleApplyFix = useCallback(
    (newContent: string) => {
      const sock = getSocket();
      if (!sock?.connected || !currentFileRef.current) return;
      sock.emit(ClientEvents.FileWrite, {
        path: currentFileRef.current,
        content: newContent,
      });
      // Reflect in editor immediately
      editorRef.current?.setValue(newContent);
      toast.success('AI fix applied');
    },
    [],
  );

  const currentUserId = getCurrentUserId();
  const currentUsername = getStoredUser()?.username ?? 'anonymous';

  return (
    <main
      className="flex h-full min-w-[821px] flex-col bg-[#090c10]"
      aria-label="Code Editor Workspace"
    >
      <div
        className="h-10 flex-shrink-0"
        role="toolbar"
        aria-label="Editor Controls"
      >
        {monaco && editor && (
          <MemoizedToolbar
            monaco={monaco}
            editor={editor}
            onOpenLocal={closeCurrentProjectFile}
            users={users}
            socket={socket}
            workspaceId={projectId}
            setShowNotepad={setShowNotepad}
            setShowTerminal={setShowTerminal}
            setShowAIDoc={setShowAIDoc}
            showNotepad={showNotepad}
            showTerminal={showTerminal}
            showAIDoc={showAIDoc}
          />
        )}
      </div>
      {!isLoading && defaultCode !== null && mdContent !== null ? (
        <ResizablePanelGroup
          className="!h-[calc(100%-56px)]"
          direction="horizontal"
        >
          {/* File Explorer Panel */}
          <ResizablePanel
            className={cn(
              'border-t border-white/[0.06]',
              (!monaco || !editor) && 'hidden',
              !showFileExplorer && 'hidden',
            )}
            role="region"
            aria-label="File Explorer"
            collapsible
            minSize={10}
            defaultSize={15}
          >
            {socket && (
              <FileTree
                socket={socket}
                onFileSelect={handleFileSelect}
                activeLocks={fileLocks}
                currentUserId={currentUserId}
                selectedFile={currentFile}
              />
            )}
          </ResizablePanel>
          <ResizableHandle
            aria-label="Resize Handle"
            className={cn(
              'ide-resize-handle w-px data-[resize-handle-active]:bg-[#00e5ff]/40',
              (!monaco || !editor) && 'hidden',
              !showFileExplorer && 'hidden',
            )}
          />

          {/* Notepad Panel */}
          <ResizablePanel
            className={cn(
              'animate-fade-in-left [&>div]:h-full',
              monaco && editor && 'border-t border-white/[0.06]',
              (!monaco || !editor) && 'hidden',
              !showNotepad && 'hidden',
            )}
            role="region"
            aria-label="Notepad"
            collapsible
            minSize={10}
            defaultSize={15}
          >
            <MemoizedNotepad
              markdown={mdContent}
              socket={socket}
              workspaceId={projectId}
              version={notepadVersion}
              updatedBy={currentUsername}
            />
          </ResizablePanel>
          <ResizableHandle
            aria-label="Resize Handle"
            className={cn(
              'ide-resize-handle w-px data-[resize-handle-active]:bg-[#00e5ff]/40',
              (!monaco || !editor) && 'hidden',
              !showNotepad && 'hidden',
            )}
          />

          <ResizablePanel defaultSize={70} minSize={10}>
            <ResizablePanelGroup direction="vertical">
              <ResizablePanel
                className="animate-fade-in z-[1]"
                role="region"
                aria-label="Code Editor"
                defaultSize={75}
                minSize={10}
              >
                <ResizablePanelGroup
                  direction="horizontal"
                  className={cn(
                    monaco && editor && 'border-t border-white/[0.06]',
                  )}
                >
                  <ResizablePanel defaultSize={60} minSize={10}>
                    {lockedFileInfo ? (
                      <FileLockedOverlay
                        filename={lockedFileInfo.filename}
                        lockedByUsername={lockedFileInfo.lockedByUsername}
                        onRetry={() => handleFileSelect(lockedFileInfo.filename)}
                        onDismiss={() => setLockedFileInfo(null)}
                      />
                    ) : (
                      <CodeEditor
                        monacoRef={handleMonacoSetup}
                        editorRef={handleEditorSetup}
                        cursorPosition={setCursorPosition}
                        defaultCode={defaultCode}
                        setCode={setCode}
                        socket={socket}
                        currentFile={currentFile}
                        onExplainRequest={(sel) => {
                          setAiDocSelection(sel);
                          setShowAIDoc(true);
                        }}
                      />
                    )}
                  </ResizablePanel>
                  <ResizableHandle
                    aria-label="Resize Handle"
                    className={cn(
                      'ide-resize-handle w-px data-[resize-handle-active]:bg-[#00e5ff]/40',
                      (!monaco || !editor) && 'hidden',
                      !showAIDoc && 'hidden',
                    )}
                  />
                  <ResizablePanel
                    defaultSize={28}
                    minSize={10}
                    collapsible
                    className={cn(
                      'animate-fade-in-right',
                      (!monaco || !editor) && 'hidden',
                      !showAIDoc && 'hidden',
                    )}
                  >
                    {socket && (
                      <AIDocPanel
                        socket={socket}
                        selection={aiDocSelection}
                        filename={currentFile ?? ''}
                        language={detectLanguage(currentFile)}
                        onClear={() => setAiDocSelection('')}
                      />
                    )}
                  </ResizablePanel>
                </ResizablePanelGroup>
              </ResizablePanel>
              <ResizableHandle
                aria-label="Resize Handle"
                className={cn(
                  'ide-resize-handle h-px data-[resize-handle-active]:bg-[#00e5ff]/40',
                  (!monaco || !editor) && 'hidden',
                  !showTerminal && 'hidden',
                )}
              />
              <ResizablePanel
                className={cn(
                  'animate-fade-in-bottom',
                  (!monaco || !editor) && 'hidden',
                  !showTerminal && 'hidden',
                )}
                role="region"
                aria-label="Terminal"
                collapsible
                minSize={10}
                defaultSize={25}
              >
                <MemoizedTerminal
                  results={output}
                  setResults={setOutput}
                  socket={socket}
                  currentFile={currentFile}
                  fileContent={code ?? ''}
                  language={detectLanguage(currentFile)}
                  projectId={projectId}
                  projectType={projectType}
                  onApplyFix={handleApplyFix}
                />
              </ResizablePanel>
            </ResizablePanelGroup>
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <div
          className="fixed left-0 top-0 flex size-full items-center justify-center p-2 bg-[#090c10]"
          role="status"
          aria-live="polite"
        >
          <Alert className="flex max-w-md gap-x-3 border border-white/[0.08] bg-[#0d1117]/80 backdrop-blur-xl shadow-[0_0_60px_rgba(0,229,255,0.08)]">
            <Spinner className="size-6 text-[#00e5ff]" />
            <div>
              <AlertTitle className="text-[#e6edf3] font-medium">Loading project</AlertTitle>
              <AlertDescription className="text-[#7d8590]">
                Connecting to your project. Please wait...
              </AlertDescription>
            </div>
          </Alert>
        </div>
      )}
      {monaco && editor && (
        <MemoizedStatusBar
          monaco={monaco}
          editor={editor}
          cursorPosition={cursorPosition}
          containerStatus={containerStatus}
          currentFile={currentFile}
        />
      )}
    </main>
  );
}
