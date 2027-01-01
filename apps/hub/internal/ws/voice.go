package ws

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
	"vessel/apps/hub/internal/voice"
)

// VoiceRelay is internal/voice's Registry, as an interface.
//
// Declared HERE, in the transport, for the same reason Directory and
// TokenVerifier are: it lets the frame loop be exercised without the thing
// behind it, and it keeps handler.go — the file every feature has to touch —
// free of an import it would otherwise gain. *voice.Registry is the production
// implementation.
type VoiceRelay interface {
	Join(ctx context.Context, c *hub.Client) error
	Leave(ctx context.Context, c *hub.Client) bool
	Roster(ctx context.Context, c *hub.Client) error
	Mute(ctx context.Context, c *hub.Client, isMuted bool) error
	Relay(ctx context.Context, c *hub.Client, event string, in voice.Signal) error
}

// voiceIn is the client half of every voice event, in one struct.
//
// The seven client voice events between them carry five fields and no two of
// them conflict, so one decode per frame is enough and each case reads the
// fields it needs. `candidate` stays raw — see voice.Signal.
type voiceIn struct {
	WorkspaceID        string          `json:"workspaceId"`
	TargetConnectionID string          `json:"targetConnectionId"`
	SDP                string          `json:"sdp"`
	Candidate          json.RawMessage `json:"candidate"`
	IsMuted            bool            `json:"isMuted"`
}

// handleVoice dispatches the seven client → server voice events.
//
// NOTHING HERE DECIDES WHO MAY SIGNAL WHOM. The room rule lives in
// internal/voice, where the rooms are, and this function's whole job is to turn
// a frame into a call and an error into the contract's `error` event. The original
// design spread the same rule across five handlers that each re-derived the room from
// the socket, which is how three of them ended up checking it and two not.
func (h *Handler) handleVoice(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	if h.Voice == nil {
		// A hub built without a voice registry answers honestly rather than
		// dropping the frame: silence is indistinguishable from a lost frame and
		// turns into a client retry loop.
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"voice signalling is not served by this hub", env.Event, false))
		return
	}

	var in voiceIn
	if len(env.Payload) > 0 {
		if err := json.Unmarshal(env.Payload, &in); err != nil {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
				"payload is not an object", env.Event, false))
			return
		}
	}

	var err error
	switch env.Event {
	case contract.ClientVoiceJoin:
		err = h.Voice.Join(ctx, c)
	case contract.ClientVoiceLeave:
		// Leaving a call you are not in is not a failure — it is the state the
		// client asked for. Answering `error` here would make every double-click
		// on "hang up" look like a fault.
		h.Voice.Leave(ctx, c)
	case contract.ClientVoiceParticipants:
		err = h.Voice.Roster(ctx, c)
	case contract.ClientVoiceMute:
		err = h.Voice.Mute(ctx, c, in.IsMuted)
	case contract.ClientVoiceOffer, contract.ClientVoiceAnswer, contract.ClientVoiceIce:
		err = h.Voice.Relay(ctx, c, env.Event, voice.Signal{
			Target:    in.TargetConnectionID,
			SDP:       in.SDP,
			Candidate: in.Candidate,
		})
	}
	if err == nil {
		return
	}

	// The payload's `workspaceId` is DELIBERATELY IGNORED throughout, exactly as
	// it is for presence:list: the room is the one this connection is actually
	// in. Trusting the field would let a member of workspace A join, or list, or
	// signal into workspace B's call.
	code, message, retryable := voiceRefusal(err)
	// `log` already carries connection_id, user_id and username from the
	// handshake; repeating them here produced a line with each key twice.
	log.Info("voice frame refused", "event", env.Event, "code", code, "err", err)
	h.Hub.SendTo(ctx, c, hub.ErrorFrame(code, message, env.Event, retryable))
}

// voiceLeave takes a connection out of any call it is in.
//
// Called from the transport's disconnect path, unconditionally: a browser that
// closed, crashed or drove into a tunnel never sends `voice:leave`, and it is
// the peers still in the call that pay for it — they keep a roster entry and a
// half-open RTCPeerConnection for somebody who is gone.
func (h *Handler) voiceLeave(ctx context.Context, c *hub.Client) {
	if h.Voice == nil {
		return
	}
	h.Voice.Leave(ctx, c)
}

// voiceRefusal maps a voice failure onto the contract's `error` payload.
//
// The two 404-shaped ones are deliberate. A sender is told "peer not found" for
// a target that is in another call, in the workspace but not in the call, or
// simply gone — never which. Whether a given connection id is in a call is not
// something a caller learns by probing ids, for the same reason
// `workspace:join` answers `not_found` rather than `forbidden`.
func voiceRefusal(err error) (code, message string, retryable bool) {
	switch {
	case errors.Is(err, voice.ErrNoWorkspace):
		return hub.CodeNotJoined, "join a workspace before joining voice", false
	case errors.Is(err, voice.ErrNotInVoice):
		return hub.CodeNotJoined, "not in the voice room", false
	case errors.Is(err, voice.ErrPeerNotInRoom):
		return hub.CodeNotFound, "peer is not in this voice room", false
	case errors.Is(err, voice.ErrNoTarget):
		return hub.CodeInvalidPayload, "targetConnectionId is required", false
	case errors.Is(err, voice.ErrSelfTarget):
		return hub.CodeInvalidPayload, "a peer cannot signal itself", false
	case errors.Is(err, voice.ErrNoSDP):
		return hub.CodeInvalidPayload, "sdp is required", false
	case errors.Is(err, voice.ErrNoCandidate):
		return hub.CodeInvalidPayload, "candidate is required", false
	default:
		// Retryable, because an unrecognised failure is one this map has not
		// learned about yet and the client is the wrong place to give up.
		return hub.CodeInternal, "voice signalling failed", true
	}
}
