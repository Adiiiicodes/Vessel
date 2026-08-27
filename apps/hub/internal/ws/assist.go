package ws

import (
	"context"
	"encoding/json"
	"log/slog"

	"vessel/apps/hub/internal/assist"
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// AssistService is internal/assist's Manager, as an interface.
type AssistService interface {
	Start(connectionID string, req assist.Request, sink assist.Sink)
	Cancel(connectionID, requestID string) bool
	CloseConnection(connectionID string)
}

// maxRequestID bounds the client-chosen correlation id.
//
// Not a style rule: the API uses it to build the ledger's `generation_id`
// (`assist:<requestId>`), which is an indexed database column, and it is echoed
// on every frame of the stream. An unbounded client string on both of those is
// an allocation and a row width somebody else chooses.
const maxRequestID = 128

// assistIn is the `assist:request` payload. `assist:cancel` reads `requestId`
// out of the same struct.
type assistIn struct {
	RequestID string `json:"requestId"`
	Kind      string `json:"kind"`
	File      struct {
		Path     string `json:"path"`
		Language string `json:"language"`
	} `json:"file"`
	Content string `json:"content"`
	Cursor  struct {
		Line int `json:"line"`
		Col  int `json:"col"`
	} `json:"cursor"`
	Selection string `json:"selection"`
	ErrorText string `json:"errorText"`
	Model     string `json:"model"`
	Level     string `json:"level"`
}

// handleAssist serves `assist:request` and `assist:cancel`.
//
// THE ANSWER GOES TO THE ASKER, NEVER TO THE ROOM. Terminal output is
// broadcast because a terminal is a shared object somebody else may need to
// watch; an assistant answer is a reply to a question about half-written code,
// and the person who asked it did not publish it. It is also metered against
// them by name.
//
// EVERYTHING ELSE IS THE API'S: the cursor window, the secret scrubber, the
// prompt, the model allow-list, the membership check and the usage row. The hub
// forwards, correlates and cancels. "Nothing leaves the machine unredacted" is
// satisfied because the API runs the scrubber before it builds the prompt it
// sends to the provider, not because anything here inspects the content.
func (h *Handler) handleAssist(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined, "not in a workspace", env.Event, false))
		return
	}
	if h.Assist == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"assistant features are not configured on this hub", env.Event, false))
		return
	}

	var in assistIn
	if err := json.Unmarshal(env.Payload, &in); err != nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
			"payload is not an object", env.Event, false))
		return
	}
	// A MISSING REQUEST ID IS THE ONE FAILURE THAT CANNOT BE AN `assist:error`:
	// that frame is addressed by request id, so an error naming no request is
	// un-routable in a client that has three of them open. It goes back on the
	// generic `error`, which names the causing event instead.
	if in.RequestID == "" || len(in.RequestID) > maxRequestID {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
			"requestId is required and must be at most 128 characters", env.Event, false))
		return
	}

	if env.Event == contract.ClientAssistCancel {
		// A stale id is a NO-OP and not an error. The race between a `done` in
		// flight and a cancel crossing it is normal — a client cancels on every
		// keystroke — and answering it with an error frame would make every
		// just-too-late cancel look like a failure.
		if h.Assist.Cancel(c.ID, in.RequestID) {
			log.Debug("assist cancelled", "request_id", in.RequestID, "connection_id", c.ID)
		}
		return
	}

	kind := assist.Kind(in.Kind)
	sink := clientSink{hub: h.Hub, client: c}
	switch {
	case !assist.ValidKind(kind):
		sink.Fail(in.RequestID, assist.CodeInvalidPayload,
			"kind must be one of complete, explain or diagnose")
		return
	case in.File.Path == "":
		sink.Fail(in.RequestID, assist.CodeInvalidPayload, "file.path is required")
		return
	case in.Content == "":
		// The WHOLE file, not a window: the API cuts the window next to the
		// prompt it feeds, which is the only place the two can be kept in step.
		sink.Fail(in.RequestID, assist.CodeInvalidPayload, "content is required")
		return
	case kind == assist.KindDiagnose && in.ErrorText == "":
		// Checked here rather than left to the API's schema so the client gets
		// the same typed frame as every other refusal, without a round trip that
		// exists only to be rejected.
		sink.Fail(in.RequestID, assist.CodeInvalidPayload,
			"errorText is required when kind is diagnose")
		return
	}

	// 1-BASED, MONACO'S CONVENTION, and defaulted rather than rejected: only
	// `complete` truly needs a caret, and an explain of a whole file has no
	// meaningful one. The API defaults to 1:1 for the other two anyway; doing it
	// here as well means the frame on the wire says what was meant.
	line, col := in.Cursor.Line, in.Cursor.Col
	if line < 1 {
		line = 1
	}
	if col < 1 {
		col = 1
	}

	log.Debug("assist request",
		"kind", in.Kind, "request_id", in.RequestID, "workspace_id", workspaceID,
		"path", in.File.Path, "bytes", len(in.Content))

	h.Assist.Start(c.ID, assist.Request{
		Kind:         kind,
		RequestID:    in.RequestID,
		WorkspaceID:  workspaceID,
		ActingUserID: c.UserID,
		File:         assist.File{Path: in.File.Path, Language: in.File.Language},
		Content:      in.Content,
		Cursor:       assist.Cursor{Line: line, Col: col},
		Selection:    in.Selection,
		ErrorText:    in.ErrorText,
		Model:        in.Model,
		Level:        in.Level,
	}, sink)
}

// clientSink writes an assistant stream to ONE connection.
//
// The context is Background rather than the connection's: a stream that is
// still arriving when the read loop's context is cancelled has a terminal frame
// to deliver, and Hub.SendTo on a client that is already going away is a no-op
// rather than an error.
type clientSink struct {
	hub    *hub.Hub
	client *hub.Client
}

func (s clientSink) Chunk(requestID, text string) {
	s.hub.SendTo(context.Background(), s.client, assist.ChunkFrame(requestID, text))
}

func (s clientSink) Done(requestID string, usage assist.Usage, model string) {
	s.hub.SendTo(context.Background(), s.client, assist.DoneFrame(requestID, usage, model))
}

func (s clientSink) Fail(requestID, code, message string) {
	s.hub.SendTo(context.Background(), s.client, assist.ErrorFrame(requestID, code, message))
}
