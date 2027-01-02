// Package contract mirrors packages/contract/src/events/*.ts.
//
// The hub routes frames by event NAME. It does not import the TypeScript
// package, it cannot, and a Go string that has quietly stopped matching its
// TypeScript twin does not fail — it silently drops every frame of that event,
// which is the worst failure mode a wire contract has. So the names are
// duplicated here on purpose and `pnpm check:contract` (scripts/
// check-contract-sync.ts) compares the two sets on every CI run.
//
// RULES FOR EDITING THIS FILE
//
//   - Every constant's VALUE must be byte-identical to the TypeScript one.
//     The Go identifier is free to differ; the string is not.
//   - Every constant must also appear in the matching slice below. The sync
//     check verifies that too, because a constant nothing enumerates is a
//     constant the hub's own validation will not know about.
//   - Adding a name is a minor change. Renaming or removing one, or changing a
//     payload's shape, is a ContractVersion bump — and both sides bump together.
package contract

import "encoding/json"

// ContractVersion is the wire version carried in every frame's `v` field.
// Mirrors CONTRACT_VERSION in packages/contract/src/events/socket.ts.
const ContractVersion = 1

// Envelope is one WebSocket text frame. Payload stays raw so the hub can fan a
// frame out to a room without ever decoding what is inside it — the room
// members' clients are the ones that care about the shape.
type Envelope struct {
	V       int             `json:"v"`
	Event   string          `json:"event"`
	Payload json.RawMessage `json:"payload"`
	TS      int64           `json:"ts,omitempty"`
}

// Client → server event names. Mirrors ClientEvents.
const (
	ClientWorkspaceJoin  = "workspace:join"
	ClientWorkspaceLeave = "workspace:leave"
	ClientPresenceList   = "presence:list"

	ClientCursorUpdate    = "cursor:update"
	ClientSelectionUpdate = "selection:update"
	ClientTypingUpdate    = "typing:update"

	ClientFileOpen   = "file:open"
	ClientFileClose  = "file:close"
	ClientFileLock   = "file:lock"
	ClientFileUnlock = "file:unlock"

	ClientFileTree   = "file:tree"
	ClientFileRead   = "file:read"
	ClientFileWrite  = "file:write"
	ClientFileChange = "file:change"
	ClientFileCreate = "file:create"
	ClientFileRename = "file:rename"
	ClientFileDelete = "file:delete"
	ClientFileSearch = "file:search"

	ClientTerminalCreate = "terminal:create"
	ClientTerminalInput  = "terminal:input"
	ClientTerminalResize = "terminal:resize"
	ClientTerminalKill   = "terminal:kill"

	ClientCommandRun = "command:run"

	ClientNotepadUpdate = "notepad:update"

	ClientVoiceJoin         = "voice:join"
	ClientVoiceLeave        = "voice:leave"
	ClientVoiceOffer        = "voice:offer"
	ClientVoiceAnswer       = "voice:answer"
	ClientVoiceIce          = "voice:ice"
	ClientVoiceMute         = "voice:mute"
	ClientVoiceParticipants = "voice:participants"

	ClientWorkspaceStop   = "workspace:stop"
	ClientWorkspaceResume = "workspace:resume"
	ClientWorkspaceStatus = "workspace:status"

	// The assistant (T075). NOT the earlier `ai-suggest`/`ai-explain`/
	// `ai-debug-error`, which socket-contract.md dropped: one event per feature
	// with a differently-shaped payload each, no request id, and no way to
	// cancel. One request event carrying a `kind` and a `requestId` replaces all
	// three, and the reply is a STREAM rather than a single result frame.
	ClientAssistRequest = "assist:request"
	ClientAssistCancel  = "assist:cancel"

	// Source control (T109). Served by `docker exec git` inside the workspace
	// container — see internal/vcs for why the agent's own `/vcs` group is not
	// relayed to. `vcs:push` is forwarded to the API, which holds the
	// credential and runs the pre-push secret scan; the hub holds neither.
	ClientVcsStatus   = "vcs:status"
	ClientVcsDiff     = "vcs:diff"
	ClientVcsStage    = "vcs:stage"
	ClientVcsUnstage  = "vcs:unstage"
	ClientVcsCommit   = "vcs:commit"
	ClientVcsBranches = "vcs:branches"
	ClientVcsCheckout = "vcs:checkout"
	ClientVcsPush     = "vcs:push"
)

// Server → client event names. Mirrors ServerEvents.
const (
	ServerWorkspaceJoined = "workspace:joined"
	ServerWorkspaceLeft   = "workspace:left"
	ServerPresenceList    = "presence:list"
	ServerPresenceJoined  = "presence:joined"
	ServerPresenceLeft    = "presence:left"

	ServerCursorUpdate    = "cursor:update"
	ServerSelectionUpdate = "selection:update"
	ServerTypingUpdate    = "typing:update"
	// ServerAgentCursor is published by the API onto the room bus; the hub only
	// relays it (see bus.Channel), so nothing here builds one.
	ServerAgentCursor = "agent:cursor"

	ServerFileOpened   = "file:opened"
	ServerFileClosed   = "file:closed"
	ServerFileLocked   = "file:locked"
	ServerFileUnlocked = "file:unlocked"
	ServerFileLocks    = "file:locks"

	ServerFileTree    = "file:tree"
	ServerFileContent = "file:content"
	ServerFileCreated = "file:created"
	ServerFileWritten = "file:written"
	ServerFileRenamed = "file:renamed"
	ServerFileDeleted = "file:deleted"
	ServerFileChanged = "file:changed"
	ServerFileError   = "file:error"

	ServerFileSearchResults = "file:search:results"

	ServerTerminalCreated = "terminal:created"
	ServerTerminalOutput  = "terminal:output"
	ServerTerminalExit    = "terminal:exit"
	ServerTerminalCwd     = "terminal:cwd"

	ServerCommandResult = "command:result"

	ServerNotepadUpdate = "notepad:update"

	ServerVoiceJoined       = "voice:joined"
	ServerVoiceLeft         = "voice:left"
	ServerVoiceOffer        = "voice:offer"
	ServerVoiceAnswer       = "voice:answer"
	ServerVoiceIce          = "voice:ice"
	ServerVoiceMute         = "voice:mute"
	ServerVoiceParticipants = "voice:participants"

	ServerWorkspaceStatus = "workspace:status"
	ServerWorkspaceError  = "workspace:error"

	ServerAssistChunk = "assist:chunk"
	ServerAssistDone  = "assist:done"
	ServerAssistError = "assist:error"

	// Source control (T109). The three reads answer the requester; `vcs:changed`
	// is the room's refresh signal after every mutation, and `vcs:committed` and
	// `vcs:pushed` carry the result to the room because it is everybody's.
	ServerVcsStatus    = "vcs:status"
	ServerVcsDiff      = "vcs:diff"
	ServerVcsBranches  = "vcs:branches"
	ServerVcsCommitted = "vcs:committed"
	ServerVcsPushed    = "vcs:pushed"
	ServerVcsChanged   = "vcs:changed"
	ServerVcsError     = "vcs:error"

	ServerError = "error"
)

// Agent-stream (SSE) event names. Mirrors StreamEvents.
const (
	StreamThinking   = "thinking"
	StreamLog        = "log"
	StreamToolCall   = "tool_call"
	StreamToolResult = "tool_result"
	StreamFileWrite  = "file_write"
	StreamFilePatch  = "file_patch"
	StreamPlanReady  = "plan_ready"
	StreamCostUpdate = "cost_update"

	StreamQuestionAsked      = "question_asked"
	StreamQuestionResolved   = "question_resolved"
	StreamPermissionAsked    = "permission_asked"
	StreamPermissionResolved = "permission_resolved"

	StreamPreviewReady = "preview_ready"
	StreamBackendState = "backend_state"

	StreamRunStart     = "run_start"
	StreamStatus       = "status"
	StreamRunComplete  = "run_complete"
	StreamRunError     = "run_error"
	StreamRunCancelled = "run_cancelled"
	StreamRunReverted  = "run_reverted"
	StreamRunRestored  = "run_restored"
	StreamDone         = "done"
)

// SSE framing constants. Deliberately NOT prefixed Client/Server/Stream: those
// prefixes are what the sync check treats as event names, and these are not
// events. See docs/specs/stream-contract.md.
const (
	SSEHeartbeatComment    = ": keepalive"
	SSEHeartbeatIntervalMS = 15000
	SSETerminalEvent       = StreamDone
)

// ClientEvents enumerates every client → server event name.
var ClientEvents = []string{
	ClientWorkspaceJoin,
	ClientWorkspaceLeave,
	ClientPresenceList,
	ClientCursorUpdate,
	ClientSelectionUpdate,
	ClientTypingUpdate,
	ClientFileOpen,
	ClientFileClose,
	ClientFileLock,
	ClientFileUnlock,
	ClientFileTree,
	ClientFileRead,
	ClientFileWrite,
	ClientFileChange,
	ClientFileCreate,
	ClientFileRename,
	ClientFileDelete,
	ClientFileSearch,
	ClientTerminalCreate,
	ClientTerminalInput,
	ClientTerminalResize,
	ClientTerminalKill,
	ClientCommandRun,
	ClientNotepadUpdate,
	ClientVoiceJoin,
	ClientVoiceLeave,
	ClientVoiceOffer,
	ClientVoiceAnswer,
	ClientVoiceIce,
	ClientVoiceMute,
	ClientVoiceParticipants,
	ClientWorkspaceStop,
	ClientWorkspaceResume,
	ClientWorkspaceStatus,
	ClientAssistRequest,
	ClientAssistCancel,
	ClientVcsStatus,
	ClientVcsDiff,
	ClientVcsStage,
	ClientVcsUnstage,
	ClientVcsCommit,
	ClientVcsBranches,
	ClientVcsCheckout,
	ClientVcsPush,
}

// ServerEvents enumerates every server → client event name.
var ServerEvents = []string{
	ServerWorkspaceJoined,
	ServerWorkspaceLeft,
	ServerPresenceList,
	ServerPresenceJoined,
	ServerPresenceLeft,
	ServerCursorUpdate,
	ServerSelectionUpdate,
	ServerTypingUpdate,
	ServerAgentCursor,
	ServerFileOpened,
	ServerFileClosed,
	ServerFileLocked,
	ServerFileUnlocked,
	ServerFileLocks,
	ServerFileTree,
	ServerFileContent,
	ServerFileCreated,
	ServerFileWritten,
	ServerFileRenamed,
	ServerFileDeleted,
	ServerFileChanged,
	ServerFileError,
	ServerFileSearchResults,
	ServerTerminalCreated,
	ServerTerminalOutput,
	ServerTerminalExit,
	ServerTerminalCwd,
	ServerCommandResult,
	ServerNotepadUpdate,
	ServerVoiceJoined,
	ServerVoiceLeft,
	ServerVoiceOffer,
	ServerVoiceAnswer,
	ServerVoiceIce,
	ServerVoiceMute,
	ServerVoiceParticipants,
	ServerWorkspaceStatus,
	ServerWorkspaceError,
	ServerAssistChunk,
	ServerAssistDone,
	ServerAssistError,
	ServerVcsStatus,
	ServerVcsDiff,
	ServerVcsBranches,
	ServerVcsCommitted,
	ServerVcsPushed,
	ServerVcsChanged,
	ServerVcsError,
	ServerError,
}

// StreamEvents enumerates every agent-stream event name.
var StreamEvents = []string{
	StreamThinking,
	StreamLog,
	StreamToolCall,
	StreamToolResult,
	StreamFileWrite,
	StreamFilePatch,
	StreamPlanReady,
	StreamCostUpdate,
	StreamQuestionAsked,
	StreamQuestionResolved,
	StreamPermissionAsked,
	StreamPermissionResolved,
	StreamPreviewReady,
	StreamBackendState,
	StreamRunStart,
	StreamStatus,
	StreamRunComplete,
	StreamRunError,
	StreamRunCancelled,
	StreamRunReverted,
	StreamRunRestored,
	StreamDone,
}

// IsClientEvent reports whether name is a client → server event the hub accepts.
// An unknown event must be answered with `error`, never routed: the hub fans
// frames out by name, so forwarding one it does not recognise would let a client
// invent an event and have every peer in the room receive it.
func IsClientEvent(name string) bool {
	for _, e := range ClientEvents {
		if e == name {
			return true
		}
	}
	return false
}

// IsServerEvent reports whether name is a server → client event.
func IsServerEvent(name string) bool {
	for _, e := range ServerEvents {
		if e == name {
			return true
		}
	}
	return false
}

// IsStreamEvent reports whether name is an agent-stream event.
func IsStreamEvent(name string) bool {
	for _, e := range StreamEvents {
		if e == name {
			return true
		}
	}
	return false
}
