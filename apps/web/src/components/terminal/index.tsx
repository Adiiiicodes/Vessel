/**
 * Shared terminal component for displaying code execution results.
 * Features:
 * - VS Code-style prompt showing current working directory
 * - Live streaming output for long-running commands
 * - Output history display
 * - Auto-scroll behavior
 * - Download/clear logs
 * - Welcome message
 * - Interactive command input via WebSocket
 * - Ctrl+C to kill running processes
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';

import { Download, Trash2 } from 'lucide-react';
import type { Socket } from '@/lib/socket';

import {
  ClientEvents,
  ServerEvents,
  type CommandResultPayload,
} from '@vessel/contract';
import type { ExecutionResult } from '@/types/terminal';

import { AIErrorDetective, type TerminalError } from '@/components/ai/AIErrorDetective';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';

import { Output } from './components/output';
import { WelcomeMsg } from './components/welcome-msg';
import { handleDownloadLogs } from './utils';

interface TerminalProps {
  /**
   * The output to render. It is OWNED by the workspace store now, not by this
   * component's parent: `terminal:output` frames land in
   * `terminals[id].lines` and `TerminalPanel` maps them to this shape. The
   * component no longer holds the buffer it displays, which is what stopped
   * every chunk from re-rendering the whole page.
   */
  results: ExecutionResult[];
  /** Append a locally-produced line — the echoed prompt when a command runs. */
  onEcho?: (line: string) => void;
  /** Empty the buffer. The pty, if there is one, is untouched. */
  onClear?: () => void;
  /**
   * The pty this panel drives. Chosen by the CLIENT per the contract, so the
   * panel and the store agree on where output belongs; a generated id is the
   * fallback for a Terminal rendered outside the workbench.
   */
  terminalId?: string;
  socket?: Socket | null;
  /** Currently open file path (passed from project page) */
  currentFile?: string | null;
  /** Content of the currently open file (for Error Detective context) */
  fileContent?: string;
  /** Language of the currently open file */
  language?: string;
  /** Project ID for Error Detective context retrieval */
  projectId?: string;
  /** Project type hint for Error Detective */
  projectType?: string;
  /** Called when Error Detective "Apply Fix" is clicked */
  onApplyFix?: (newContent: string) => void;
}

const Terminal = ({
  results,
  onEcho,
  onClear,
  terminalId: terminalIdProp,
  socket,
  currentFile = null,
  fileContent = '',
  language = 'plaintext',
  projectId,
  projectType,
  onApplyFix,
}: TerminalProps) => {
  const terminalRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastCommandRef = useRef('');
  // The terminal id is chosen by the CLIENT now, so a second terminal tab is
  // structurally possible: v1 kept one implicit pty per socket keyed by
  // `socket.id`, and a new command killed the previous one. The workbench
  // passes the id it filed this terminal's output under; a generated one keeps
  // the component usable on its own.
  const fallbackTerminalId = useId();
  const terminalId = terminalIdProp ?? fallbackTerminalId;

  const [command, setCommand] = useState('');
  const [commandHistory, setCommandHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [cwd, setCwd] = useState('/workspace');
  const [isRunning, setIsRunning] = useState(false);
  const [terminalError, setTerminalError] = useState<TerminalError | null>(null);
  const [stdinInput, setStdinInput] = useState('');
  // The exit status of the last finished command, shown in the panel header.
  // Null before anything has run; 0 is not the same thing and must not render
  // as one — that conflation is the defect this component had.
  const [lastExitCode, setLastExitCode] = useState<number | null>(null);

  // Accumulate streaming output so Error Detective has context.
  // Backend streams stdout/stderr via TERMINAL_OUTPUT, then sends COMMAND_RESULT
  // with empty stdout/stderr (already streamed). We buffer them here.
  const outputBufferRef = useRef({ stdout: '', stderr: '' });

  // Listen for cwd updates from the server
  useEffect(() => {
    if (!socket) return;

    const handleCwd = (data: { cwd: string }) => {
      setCwd(data.cwd);
    };

    // Accumulate streamed output chunks into the buffer. Every chunk is an
    // object with a named `stream` now — codex emitted bare strings from one
    // code path and `{ type, data }` from another, into the same event.
    const handleTerminalOutput = (data: { stream: 'stdout' | 'stderr'; data: string }) => {
      if (data.stream === 'stderr') {
        outputBufferRef.current.stderr += data.data;
      } else {
        outputBufferRef.current.stdout += data.data;
      }
    };

    // `command:result` carries `exitCode`. This read `data.code` — the name the
    // old node backend used — off a frame that has no such field, so
    // `undefined ?? 0` made EVERY command report success: the Error Detective
    // never fired and a failed build was indistinguishable from a clean one.
    // The parameter is the contract's own type now, which is what stops the
    // two drifting apart again silently. stdout/stderr arrive empty here
    // because they were already streamed; the buffer below holds them.
    const handleCommandResult = (data: CommandResultPayload) => {
      if (data.cwd) setCwd(data.cwd);
      setIsRunning(false);

      const exitCode = data.exitCode;
      setLastExitCode(exitCode);

      if (exitCode !== 0) {
        // Use buffered output since backend streams content and then sends empty strings
        setTerminalError({
          command: lastCommandRef.current,
          stdout: outputBufferRef.current.stdout,
          stderr: outputBufferRef.current.stderr,
          exitCode,
        });
      } else {
        setTerminalError(null);
      }

      // Reset buffer for next command
      outputBufferRef.current = { stdout: '', stderr: '' };

      // Re-focus the input after command completes
      requestAnimationFrame(() => inputRef.current?.focus());
    };

    const handleTerminalStarted = (data: { cwd?: string }) => {
      if (data.cwd) setCwd(data.cwd);
    };

    socket.on(ServerEvents.TerminalOutput, handleTerminalOutput);
    socket.on(ServerEvents.TerminalCwd, handleCwd);
    socket.on(ServerEvents.CommandResult, handleCommandResult);
    socket.on(ServerEvents.TerminalCreated, handleTerminalStarted);

    return () => {
      socket.off(ServerEvents.TerminalOutput, handleTerminalOutput);
      socket.off(ServerEvents.TerminalCwd, handleCwd);
      socket.off(ServerEvents.CommandResult, handleCommandResult);
      socket.off(ServerEvents.TerminalCreated, handleTerminalStarted);
    };
  }, [socket]);

  // Auto-scroll to bottom on new output
  useEffect(() => {
    const timer = setTimeout(() => {
      if (terminalRef.current) {
        terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [results]);

  // Keep input focused — refocus whenever running state changes or new output arrives
  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [isRunning, results]);

  // Format the cwd for display (shorten /workspace to ~)
  const formatCwd = useCallback((dir: string) => {
    if (dir === '/workspace') return '~';
    if (dir.startsWith('/workspace/')) return '~/' + dir.slice('/workspace/'.length);
    return dir;
  }, []);

  const handleSubmitCommand = () => {
    if (!command.trim() || !socket?.connected || isRunning) return;

    setIsRunning(true);

    // Show the command with the VS Code-style prompt in output
    onEcho?.(
      `\x1b[1;32mcodex@container\x1b[0m:\x1b[1;34m${formatCwd(cwd)}\x1b[0m$ ${command}\n`,
    );

    lastCommandRef.current = command.trim();
    setLastExitCode(null); // the previous command's status is no longer current
    setTerminalError(null); // clear previous error when new command runs
    // `command:run` is the non-interactive path: one command, one result with
    // an exit code. It carries a client-chosen id so the reply can be matched
    // to the request without an ack callback.
    socket.emit(ClientEvents.CommandRun, {
      commandId: `cmd-${Date.now().toString(36)}`,
      command: command.trim(),
    });
    setCommandHistory((prev) => [...prev, command.trim()]);
    setHistoryIdx(-1);
    setCommand('');
  };

  // Send stdin input to the running process (for interactive prompts like git auth)
  const handleSubmitStdin = () => {
    if (!socket?.connected || !isRunning) return;
    socket.emit(ClientEvents.TerminalInput, {
      terminalId,
      data: stdinInput + '\n',
    });
    setStdinInput('');
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (isRunning) {
        handleSubmitStdin();
      } else {
        handleSubmitCommand();
      }
    } else if (e.key === 'c' && e.ctrlKey) {
      // Ctrl+C: kill running process
      e.preventDefault();
      if (isRunning && socket?.connected) {
        // `signal` is omitted, which the contract defines as SIGINT — the
        // Ctrl+C this branch is handling.
        socket.emit(ClientEvents.TerminalKill, { terminalId });
      }
    } else if (e.key === 'ArrowUp' && !isRunning) {
      e.preventDefault();
      if (commandHistory.length > 0) {
        const newIdx =
          historyIdx < commandHistory.length - 1 ? historyIdx + 1 : historyIdx;
        setHistoryIdx(newIdx);
        setCommand(commandHistory[commandHistory.length - 1 - newIdx]);
      }
    } else if (e.key === 'ArrowDown' && !isRunning) {
      e.preventDefault();
      if (historyIdx > 0) {
        const newIdx = historyIdx - 1;
        setHistoryIdx(newIdx);
        setCommand(commandHistory[commandHistory.length - 1 - newIdx]);
      } else {
        setHistoryIdx(-1);
        setCommand('');
      }
    }
  };

  return (
    <div
      className="relative flex h-full flex-col bg-[#0d1117]"
      onClick={() => inputRef.current?.focus()}
    >
      {/* Terminal Header */}
      <div className="ide-panel-header flex items-center justify-between px-3 py-2">
        <span className="flex items-center gap-x-1.5 text-[11px] font-semibold uppercase tracking-widest text-[#7d8590]">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-[#00e5ff]/70">
            <polyline points="4 17 10 11 4 5" />
            <line x1="12" x2="20" y1="19" y2="19" />
          </svg>
          Terminal
          {isRunning && (
            <span className="ml-1.5 flex items-center gap-1 text-[10px] font-normal normal-case tracking-normal text-[#00e5ff]/80">
              <span className="size-1.5 animate-pulse rounded-full bg-[#00e5ff]"/>
              Running
            </span>
          )}
          {!isRunning && lastExitCode !== null && lastExitCode !== 0 && (
            <span
              data-testid="terminal-exit-code"
              className="ml-1.5 text-[10px] font-normal normal-case tracking-normal text-red-400"
            >
              exit {lastExitCode}
            </span>
          )}
        </span>
        <div className="flex items-center gap-0.5">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => handleDownloadLogs(results)}
                  className="size-6 rounded-md text-[#7d8590] hover:bg-white/[0.06] hover:text-[#e6edf3]"
                  aria-label="Download terminal logs"
                >
                  <Download className="size-3" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <p>Download output</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => onClear?.()}
                  className="size-6 rounded-md text-[#7d8590] hover:bg-white/[0.06] hover:text-[#e6edf3]"
                  aria-label="Clear terminal"
                >
                  <Trash2 className="size-3" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <p>Clear output</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
      <div ref={terminalRef} className="flex-1 overflow-y-auto px-4 py-3">
        <div
          className="*:border-white/[0.04] flex flex-col space-y-1.5 divide-y
            whitespace-pre-wrap font-mono text-[13px] *:pt-1.5"
        >
          <WelcomeMsg />
          {results.map((result, index) => (
            <Output key={index} result={result} />
          ))}
        </div>
      </div>

      {/* AI Error Detective — shown when a command exits non-zero */}
      {socket && terminalError && (
        <AIErrorDetective
          socket={socket}
          error={terminalError}
          currentFile={currentFile}
          fileContent={fileContent}
          language={language}
          projectId={projectId}
          cwd={cwd}
          projectType={projectType}
          onApplyFix={(newContent) => {
            onApplyFix?.(newContent);
            setTerminalError(null);
          }}
          onInsertCommand={(cmd) => {
            // Insert the corrected command into the terminal input
            setCommand(cmd);
            // Focus the input so user can just press Enter
            inputRef.current?.focus();
          }}
          onDismiss={() => setTerminalError(null)}
        />
      )}

      {/* Command input with modern prompt */}
      {socket?.connected && (
        <div className="flex items-center gap-x-2 border-t border-white/[0.06] bg-[#0a0d12] px-3 py-2.5">
          <span className="shrink-0 font-mono text-xs">
            {isRunning ? (
              <span className="text-amber-400">{'>'}</span>
            ) : (
              <>
                <span className="font-semibold text-emerald-400">codex</span>
                <span className="text-[#7d8590]/50">:</span>
                <span className="font-semibold text-[#00e5ff]/80">{formatCwd(cwd)}</span>
                <span className="text-[#7d8590]/50 ml-1">$</span>
              </>
            )}
          </span>
          <input
            ref={inputRef}
            value={isRunning ? stdinInput : command}
            onChange={(e) =>
              isRunning ? setStdinInput(e.target.value) : setCommand(e.target.value)
            }
            onKeyDown={handleKeyDown}
            placeholder={isRunning ? 'Type input for running process...' : 'Type a command...'}
            className="text-[#e6edf3] placeholder:text-[#7d8590]/40 ml-1 flex-1 bg-transparent font-mono text-[13px] outline-none caret-[#00e5ff]"
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
        </div>
      )}
    </div>
  );
};

export { Terminal };
