// Package collab carries the ephemeral half of collaboration: where everybody's
// caret is, who is typing, and the shared notepad.
//
// THE PROBLEM THIS PACKAGE EXISTS TO SOLVE IS RATE, NOT ROUTING. Relaying a
// cursor is four lines; relaying it as fast as a browser produces one is an
// outage. The original frontend emitted `cursor-position` from Monaco's
// `onDidChangeCursorPosition` with NO throttle (`use-collaboration.ts`), and
// that event fires once per
// keystroke, once per mouse move over the editor, and once per line of a
// selection drag — measured here at ~500 frames/second from one dragging mouse.
// Socket.io fanned every one of them to every peer, so a five-person room turned
// one person's mouse into 2000 frames/second of egress and 2000 renders/second
// in four browsers. internal/hub's bounded queue turns that into a slow-consumer
// eviction (close 4429) rather than an OOM, which is better, but a room where
// moving your mouse disconnects your colleagues is not collaboration.
//
// So the hub COALESCES. At most one cursor frame per sender per interval leaves
// this hub, and the one that leaves carries the LATEST position: a caret is a
// point in time, not a stream, and every frame but the last is already wrong
// when it is written. The same is true of a selection. It is NOT true of typing
// or of the notepad, which are state changes and are handled as such — see
// Relay.Typing and Notepad.
//
// THREE THINGS ARE NEVER TAKEN FROM THE FRAME:
//
//   - WHO. Actor comes from the authenticated connection. The original design trusted the
//     `userId` in the payload because the socket's session data was not always
//     to hand, which let any client forge a colleague's cursor and, through
//     `note-update`, a colleague's edit to the shared notes.
//   - WHICH WORKSPACE. The room the connection is actually in, never the
//     `workspaceId` in the payload, exactly as presence:list does. Trusting it
//     would let a member of workspace A write workspace B's notepad.
//   - WHICH VERSION WINS. The notepad's version is the server's, incremented by
//     the server, and an update based on a version the server has already passed
//     is REFUSED rather than silently applied.
//
// LOCK ORDER: this package's mutexes are taken before internal/hub's (through
// Broadcaster) and never the other way round. Frames are collected under the
// lock and sent after releasing it, because Broadcast can evict a slow consumer,
// which re-enters the hub — doing that under this lock would serialise every
// room in the process behind one dead socket.
package collab

import (
	"context"
	"encoding/json"

	"vessel/apps/hub/internal/hub"
)

// Broadcaster is internal/hub's room fan-out. *hub.Hub satisfies it.
//
// An interface rather than *hub.Hub for the same reason internal/voice takes
// one: the rules here — how many frames leave, which one, who is excluded — are
// this package's, and a test of them should not need a socket.
type Broadcaster interface {
	Broadcast(ctx context.Context, workspaceID string, frame []byte, exceptConnID string)
}

// Actor is who a relayed frame is FROM.
//
// Always built from the authenticated connection at the call site in
// internal/ws, never decoded from the payload. See the package comment.
type Actor struct {
	UserID       string
	Username     string
	ConnectionID string
}

// The payload structs below mirror the collaboration half of
// packages/contract/src/events/socket.ts. Field names are the wire:
//
//	CursorUpdateBroadcastPayload     → cursorPayload
//	SelectionUpdateBroadcastPayload  → selectionPayload
//	TypingUpdateBroadcastPayload     → typingPayload
//	NotepadUpdateBroadcastPayload    → notepadPayload
//
// `position` and `selection` travel as json.RawMessage: they are Monaco's
// coordinates, the hub has no opinion about them, and re-validating their shape
// here would create a second definition of the contract that can drift from the
// TypeScript one. What the hub DOES enforce is the actor identity.

type cursorPayload struct {
	UserID       string          `json:"userId"`
	Username     string          `json:"username"`
	ConnectionID string          `json:"connectionId"`
	Path         string          `json:"path"`
	Position     json.RawMessage `json:"position"`
}

type selectionPayload struct {
	UserID       string          `json:"userId"`
	Username     string          `json:"username"`
	ConnectionID string          `json:"connectionId"`
	Path         string          `json:"path"`
	Selection    json.RawMessage `json:"selection"`
}

type typingPayload struct {
	UserID       string `json:"userId"`
	Username     string `json:"username"`
	ConnectionID string `json:"connectionId"`
	Path         string `json:"path"`
	IsTyping     bool   `json:"isTyping"`
}

// notepadPayload is the contract's `NotepadUpdateBroadcastPayload`, and it is
// the SAME SHAPE the client sends — deliberately, so a client can compare what
// it sent with what came back and discover that its version lost.
type notepadPayload struct {
	WorkspaceID string `json:"workspaceId"`
	Content     string `json:"content"`
	Version     int    `json:"version"`
	UpdatedBy   string `json:"updatedBy"`
}

// State is the contract's `NotepadState`, as it rides on `workspace:joined`.
type State = hub.NotepadState
