package pty

import (
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// The payload structs below mirror the terminal half of
// packages/contract/src/events/socket.ts:
//
//	TerminalCreatedPayload → CreatedPayload
//	TerminalOutputPayload  → outputPayload
//	TerminalExitPayload    → exitPayload
//
// They live here rather than in internal/hub because internal/ws sends
// `terminal:created` and this package sends the other two, and one definition
// that both use is the only way they cannot drift.

// CreatedPayload is `terminal:created`.
//
// `name` and `shared` are OPTIONAL ADDITIONS to the contract's
// TerminalCreatedPayload — a minor change under socket-contract.md §6, needing
// no version bump, and safe for a client that ignores them under §1 rule 3.
// They are here because the contract gave terminals an id and no identity: a
// client with four terminals open has four ids and nothing to put on a tab, and
// `shared` is the difference between a terminal a room-mate can type into and
// one they can only watch — which no client can discover from anywhere else, and
// which decides whether its input box is enabled.
type CreatedPayload struct {
	TerminalID string `json:"terminalId"`
	Cwd        string `json:"cwd"`
	Cols       int    `json:"cols"`
	Rows       int    `json:"rows"`
	Name       string `json:"name,omitempty"`
	Shared     bool   `json:"shared,omitempty"`
}

// outputPayload is `terminal:output`.
//
// `stream` IS ALWAYS "stdout", AND THAT IS NOT LAZINESS. A pseudo-terminal is
// one file descriptor: the shell's stdout and stderr are both the slave side of
// the same pty, interleaved by the kernel in the order they were written, and
// there is no information anywhere in the stream that says which was which.
// Reporting a guess would be worse than reporting the truth — a client that
// coloured "stderr" red would colour it wrongly. The field is in the contract
// because `command:run` (a non-pty exec, which really does have two pipes) is on
// the same socket.
type outputPayload struct {
	TerminalID string `json:"terminalId"`
	Stream     string `json:"stream"`
	Data       string `json:"data"`
	Seq        uint64 `json:"seq"`
}

// exitPayload is `terminal:exit`.
//
// `signal` is a POINTER so it marshals as JSON `null` rather than being omitted:
// the contract types it `string | null` and required, and a client that checks
// for the key has to be able to tell "exited normally" from "this hub forgot the
// field". `exitCode` is never absent — socket-contract.md §5 is entirely about
// the three names the original design gave this number and the UIs that read a missing
// one as success.
type exitPayload struct {
	TerminalID string  `json:"terminalId"`
	ExitCode   int     `json:"exitCode"`
	Signal     *string `json:"signal"`
}

// CreatedFrame renders `terminal:created`, for internal/ws.
func CreatedFrame(i Info) []byte {
	return hub.MustFrame(contract.ServerTerminalCreated, CreatedPayload{
		TerminalID: i.TerminalID,
		Cwd:        i.Cwd,
		Cols:       i.Cols,
		Rows:       i.Rows,
		Name:       i.Name,
		Shared:     i.Shared,
	})
}

func outputFrame(terminalID, data string, seq uint64) []byte {
	return hub.MustFrame(contract.ServerTerminalOutput, outputPayload{
		TerminalID: terminalID,
		Stream:     "stdout",
		Data:       data,
		Seq:        seq,
	})
}

func exitFrame(terminalID string, code int, signal string) []byte {
	var sig *string
	if signal != "" {
		sig = &signal
	}
	return hub.MustFrame(contract.ServerTerminalExit, exitPayload{
		TerminalID: terminalID,
		ExitCode:   code,
		Signal:     sig,
	})
}
