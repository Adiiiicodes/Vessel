package voice

import "encoding/json"

// The payload structs below mirror the voice half of
// packages/contract/src/events/socket.ts. Field names are the wire, and the
// contract's TypeScript interfaces are the specification for them:
//
//	VoiceParticipant             → Participant
//	VoiceJoinedPayload           → JoinedPayload
//	VoiceLeftPayload             → LeftPayload
//	VoiceOfferBroadcastPayload   → SDPPayload   (voice:offer)
//	VoiceAnswerBroadcastPayload  → SDPPayload   (voice:answer)
//	VoiceIceBroadcastPayload     → IcePayload
//	VoiceMuteBroadcastPayload    → MutePayload
//	VoiceParticipantsPayload     → ParticipantsPayload
//
// EVERY SLICE FIELD MUST BE NON-NIL WHEN MARSHALLED, as in internal/hub's
// frames.go: `var p []Participant` encodes as `null` and the frontend's
// `participants.forEach(...)` throws on it, which would break the first client
// into an empty call.

// Participant is the contract's `VoiceParticipant`.
//
// It is addressed by CONNECTION ID, not user id. One user with two tabs open is
// two participants with two microphones and two peer connections, and a signal
// addressed to the user rather than the connection has no way to say which. This
// is the contract's replacement for Socket.io's `socket.id`, which is what the
// source's voice handlers addressed peers by.
type Participant struct {
	ConnectionID string `json:"connectionId"`
	UserID       string `json:"userId"`
	Username     string `json:"username"`
	IsMuted      bool   `json:"isMuted"`
}

// ParticipantsPayload answers `voice:join` and `voice:participants`.
//
// `iceServers` is the OPTIONAL addition to the contract's
// `VoiceParticipantsPayload` — an optional field, which socket-contract.md §6
// makes a minor change needing no version bump, and §1 rule 3 makes safe for a
// client that does not read it. It rides on this event rather than a new one
// because this is already the frame a client waits for before it touches
// `RTCPeerConnection`: the configuration arrives exactly when it is needed, and
// a client that re-requests the roster gets a fresh copy of it for free.
type ParticipantsPayload struct {
	WorkspaceID  string        `json:"workspaceId"`
	Participants []Participant `json:"participants"`
	ICEServers   []ICEServer   `json:"iceServers,omitempty"`
}

// JoinedPayload tells the call about an arrival.
type JoinedPayload struct {
	WorkspaceID string      `json:"workspaceId"`
	Participant Participant `json:"participant"`
}

// LeftPayload tells the call about a departure — including one that never said
// goodbye, which is the common case.
type LeftPayload struct {
	WorkspaceID  string `json:"workspaceId"`
	ConnectionID string `json:"connectionId"`
	UserID       string `json:"userId"`
}

// SDPPayload is a relayed `voice:offer` or `voice:answer`.
//
// `sdp` is the raw session description, carried verbatim: the hub does not parse
// SDP, and a hub that did would be a hub that has to be updated every time a
// browser changes what it negotiates. The `from*` fields are stamped from the
// authenticated connection, never copied out of the sender's payload — the
// target starts a media negotiation with whoever these name.
type SDPPayload struct {
	FromConnectionID string `json:"fromConnectionId"`
	FromUserID       string `json:"fromUserId"`
	FromUsername     string `json:"fromUsername"`
	SDP              string `json:"sdp"`
}

// IcePayload is a relayed `voice:ice`.
//
// The candidate is `json.RawMessage` and reaches the peer byte-identical. It is
// the browser's RTCIceCandidateInit; the hub has no opinion about it, and
// decoding it here would create a second definition of the contract's
// `IceCandidate` that can drift from the TypeScript one.
//
// It carries no `fromUserId`/`fromUsername`, matching the contract: by the time
// candidates flow the peer connection already exists and is keyed on the
// connection id, so the display name would be decoration on the highest-volume
// frame in the whole protocol.
type IcePayload struct {
	FromConnectionID string          `json:"fromConnectionId"`
	Candidate        json.RawMessage `json:"candidate"`
}

// MutePayload is the absolute mute state of one participant.
//
// ABSOLUTE, NOT A TOGGLE. The original design called it `voice-mute-toggle` and carried
// the new state in the payload anyway; a real toggle desynchronises permanently
// on one dropped frame, and the person whose microphone it is finds out last.
type MutePayload struct {
	ConnectionID string `json:"connectionId"`
	UserID       string `json:"userId"`
	IsMuted      bool   `json:"isMuted"`
}
