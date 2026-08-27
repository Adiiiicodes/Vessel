package assist

import (
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// The wire payloads for the four assistant events, mirroring
// packages/contract/src/events/socket.ts.
//
// THERE IS NO `workspaceId` ON ANY OF THEM. The hub uses the room the
// connection is in, exactly as `presence:list` does: trusting a client-supplied
// workspace id would let a member of workspace A spend workspace B's model
// budget, and the API would authorise it because the acting user is a member of
// both. The id the client sends is not read.
//
// `requestId` is on ALL FOUR, and it is what makes this surface work without
// acks (socket-contract.md §1 rule 5). Three flows can be in flight on one
// connection and a completion fires on keystrokes, so a frame that did not name
// its request would be un-routable in the editor.

// ChunkPayload is `assist:chunk`.
type ChunkPayload struct {
	RequestID string `json:"requestId"`
	Text      string `json:"text"`
}

// DonePayload is `assist:done`. `usage` is the API's billed usage — the same
// numbers written to `llm_call_events` — and `model` is what actually answered,
// which is not always what was asked for.
type DonePayload struct {
	RequestID string `json:"requestId"`
	Usage     Usage  `json:"usage"`
	Model     string `json:"model"`
}

// ErrorPayload is `assist:error`.
//
// SEPARATE FROM THE GENERIC `error` EVENT, and not for symmetry: the generic one
// carries no request id, and with three streams in flight a client could not
// tell which of them had failed. It is also the TERMINAL frame for a request —
// every `assist:request` ends in exactly one `assist:done` or one
// `assist:error`, including when it is cancelled — so a client can free the
// request's state without a timeout.
type ErrorPayload struct {
	RequestID string `json:"requestId"`
	Code      string `json:"code"`
	Message   string `json:"message"`
}

// ChunkFrame builds one `assist:chunk`.
func ChunkFrame(requestID, text string) []byte {
	return hub.MustFrame(contract.ServerAssistChunk, ChunkPayload{RequestID: requestID, Text: text})
}

// DoneFrame builds `assist:done`.
func DoneFrame(requestID string, usage Usage, model string) []byte {
	return hub.MustFrame(contract.ServerAssistDone, DonePayload{
		RequestID: requestID, Usage: usage, Model: model,
	})
}

// ErrorFrame builds `assist:error`.
func ErrorFrame(requestID, code, message string) []byte {
	return hub.MustFrame(contract.ServerAssistError, ErrorPayload{
		RequestID: requestID, Code: code, Message: message,
	})
}
