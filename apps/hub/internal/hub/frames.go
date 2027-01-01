package hub

import (
	"encoding/json"
	"time"

	"vessel/apps/hub/internal/contract"
)

// The payload structs below mirror packages/contract/src/events/socket.ts. Only
// the ones the hub actually produces are here; the rest of the 37 server events
// belong to features that do not exist yet, and a struct for an event nothing
// emits is a struct that will be wrong by the time something does.
//
// EVERY SLICE FIELD MUST BE NON-NIL WHEN MARSHALLED. `var p []Participant`
// encodes as `null`, not `[]`, and the frontend's `presence.map(...)` throws on
// it — an empty workspace would break the first client into it. The
// constructors below are the enforcement.

// Participant is the contract's `Presence`.
type Participant struct {
	UserID       string `json:"userId"`
	Username     string `json:"username"`
	ConnectionID string `json:"connectionId"`
	JoinedAt     int64  `json:"joinedAt"`
}

// ActorRef is the contract's `ActorRef`: identity plus a display name.
type ActorRef struct {
	UserID   string `json:"userId"`
	Username string `json:"username"`
}

// FileLock is the contract's `FileLock`. The hub does not implement locking yet,
// so this exists to keep `workspace:joined.locks` a typed empty list rather than
// an untyped one.
type FileLock struct {
	Path         string   `json:"path"`
	LockedBy     ActorRef `json:"lockedBy"`
	ConnectionID string   `json:"connectionId"`
	AcquiredAt   int64    `json:"acquiredAt"`
}

// NotepadState is the contract's `NotepadState`.
type NotepadState struct {
	Content   string `json:"content"`
	Version   int    `json:"version"`
	UpdatedBy string `json:"updatedBy"`
}

// WorkspaceJoined is the reply the JOINER gets — and the fix for a defect in the
// original design.
//
// The original `joined-project` carried the room name and nothing else: a client
// that had just joined had no idea who else was there, and learned of peers only
// when one of them next moved a cursor. The contract puts `presence` in this
// payload precisely so the roster arrives with the join, and this is where that
// promise is kept.
type WorkspaceJoined struct {
	WorkspaceID  string        `json:"workspaceId"`
	ConnectionID string        `json:"connectionId"`
	You          ActorRef      `json:"you"`
	Presence     []Participant `json:"presence"`
	Locks        []FileLock    `json:"locks"`
	Notepad      NotepadState  `json:"notepad"`
	State        string        `json:"state"`
}

// WorkspaceLeft acknowledges an explicit leave to the leaver.
type WorkspaceLeft struct {
	WorkspaceID string `json:"workspaceId"`
	Reason      string `json:"reason"`
}

// PresenceList answers `presence:list`.
type PresenceList struct {
	WorkspaceID string        `json:"workspaceId"`
	Presence    []Participant `json:"presence"`
}

// PresenceJoined tells the room about a new arrival.
type PresenceJoined struct {
	WorkspaceID string      `json:"workspaceId"`
	Presence    Participant `json:"presence"`
}

// PresenceLeft tells the room about a departure.
type PresenceLeft struct {
	WorkspaceID  string `json:"workspaceId"`
	UserID       string `json:"userId"`
	ConnectionID string `json:"connectionId"`
	Reason       string `json:"reason"`
}

// WorkspaceStatus is the contract's `workspace:status`.
//
// `previewUrl` is REQUIRED and nullable, so it is a pointer with no omitempty:
// a client reading `payload.previewUrl` must not have to distinguish an absent
// key from a null one.
//
// `actedBy` is an OPTIONAL addition (socket-contract.md §6 — a minor change).
// The same frame is produced by a person pressing stop, by a resume the hub
// started on somebody's join, and by a poll watching a container settle; a
// client that cannot tell those apart cannot say "Alex hibernated this
// workspace" and cannot decide whether the spinner it is showing is its own.
// Absent means nobody asked for it — the hub observed the change.
type WorkspaceStatus struct {
	WorkspaceID string    `json:"workspaceId"`
	State       string    `json:"state"`
	PreviewURL  *string   `json:"previewUrl"`
	UpdatedAt   int64     `json:"updatedAt"`
	ActedBy     *ActorRef `json:"actedBy,omitempty"`
}

// WorkspaceError is the contract's `workspace:error` — the earlier
// `container-error`, which carried a bare message.
//
// `event` and `retryable` are OPTIONAL additions, for the reason the contract
// gives for putting them on the GENERIC error and then forgot here: a client
// with a stop and a resume in flight cannot otherwise tell which one refused,
// and cannot tell "you are not a member" (never retry) from "the workspace
// service did not answer" (retry).
type WorkspaceError struct {
	WorkspaceID string `json:"workspaceId"`
	Code        string `json:"code"`
	Message     string `json:"message"`
	Event       string `json:"event,omitempty"`
	Retryable   bool   `json:"retryable"`
}

// ErrorPayload is the contract's `error`.
//
// `event` names the frame that caused it — the earlier bare `error` string left a
// client guessing which of its in-flight requests had failed — and `retryable`
// says whether sending the same thing again could ever work.
type ErrorPayload struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Event     string `json:"event,omitempty"`
	Retryable bool   `json:"retryable"`
}

// LeaveReason values, mirroring the contract's `LeaveReason` union.
const (
	ReasonLeft         = "left"
	ReasonDisconnected = "disconnected"
	ReasonSwitched     = "switched-workspace"
	ReasonEvicted      = "evicted"
)

// WorkspaceState values, mirroring the contract's `WorkspaceState` union.
const (
	StateStarting    = "starting"
	StateRunning     = "running"
	StateHibernating = "hibernating"
	StateHibernated  = "hibernated"
	StateStopping    = "stopping"
	StateStopped     = "stopped"
	StateUnassigned  = "unassigned"
	StateError       = "error"
)

// StateForContainerStatus maps `project_containers.status` onto the contract's
// `WorkspaceState` union.
//
// THE ONE TRANSLATION, shared by the join payload's `state` (read from Postgres
// by internal/store/pg) and by every `workspace:status` frame (read from the
// API by internal/engine, which returns the column verbatim). Two copies would
// eventually disagree, and the field they would disagree about is the one
// below.
//
// The mapping is not one-to-one and the two collapses are deliberate:
//
//   - `provisioning` and `resuming` are both `starting`. The distinction is
//     "was there a container before", which is history, not state; the client's
//     question is "can I use it yet".
//   - `stopped` is `hibernated`, NOT `stopped`. A stopped container in this
//     system is resumable with its filesystem intact, which is exactly what the
//     contract's `hibernated` means; `stopped` there is a real teardown. Getting
//     this backwards is what let the original UI offer "resume" on a workspace that
//     no longer existed.
//
// An unknown or empty status is `unassigned`: the workspace is real but has no
// container row. A normal state, not an error.
func StateForContainerStatus(status string) string {
	switch status {
	case "running":
		return StateRunning
	case "provisioning", "resuming":
		return StateStarting
	case "stopped":
		return StateHibernated
	case "failed":
		return StateError
	case "destroyed":
		return StateStopped
	default:
		return StateUnassigned
	}
}

// Error codes the hub emits. Short, stable, and branched on by clients — which
// is why they are constants here rather than string literals at each call site.
const (
	CodeBadFrame       = "bad_frame"
	CodeUnknownEvent   = "unknown_event"
	CodeInvalidPayload = "invalid_payload"
	CodeNotFound       = "not_found"
	CodeNotJoined      = "not_joined"
	CodeInternal       = "internal"
	CodeNotImplemented = "not_implemented"

	// CodeForbidden — the caller is in the room and is still not allowed to do
	// this. Distinct from CodeNotFound, which is what a caller who should not
	// learn a thing EXISTS is told: a terminal's owner is visible to the room
	// (its output is), so hiding it behind a 404 would be theatre.
	CodeForbidden = "forbidden"

	// CodeConflict — the id the client chose is already in use.
	CodeConflict = "conflict"

	// CodeTooMany — a per-workspace limit, not a per-user rate limit.
	CodeTooMany = "too_many"

	// CodeNotRunning — the workspace exists but has no running container. The
	// one refusal in this list that is RETRYABLE: resuming the workspace makes
	// the same request work.
	CodeNotRunning = "workspace_not_running"
)

// Frame encodes one server → client envelope.
//
// `v` FIRST, per docs/specs/socket-contract.md §1: a receiver must be able to
// reject a version before parsing the rest, which it can only do if the version
// is the first key it meets. Go's encoding/json emits struct fields in
// declaration order, so field order here IS wire order.
func Frame(event string, payload any) ([]byte, error) {
	return json.Marshal(struct {
		V       int    `json:"v"`
		Event   string `json:"event"`
		Payload any    `json:"payload"`
		TS      int64  `json:"ts"`
	}{contract.ContractVersion, event, payload, time.Now().UnixMilli()})
}

// MustFrame is Frame for payloads that cannot fail to marshal — the structs in
// this file, all of which are plain data. A failure here is a programming error
// discovered at the moment it would have silently dropped a frame.
func MustFrame(event string, payload any) []byte {
	b, err := Frame(event, payload)
	if err != nil {
		// The alternative is returning nil and writing an empty frame, which the
		// client parses as a malformed envelope and cannot report usefully.
		panic("hub: unmarshalable server payload for " + event + ": " + err.Error())
	}
	return b
}

// ErrorFrame builds the contract's `error` event.
func ErrorFrame(code, message, causingEvent string, retryable bool) []byte {
	return MustFrame(contract.ServerError, ErrorPayload{
		Code:      code,
		Message:   message,
		Event:     causingEvent,
		Retryable: retryable,
	})
}
