// Package voice is the hub's WebRTC signalling: the voice room, the peer relay
// that carries offers, answers and ICE candidates between two browsers, and the
// ICE server configuration those browsers need to get through a NAT.
//
// THE VOICE ROOM IS NOT THE WORKSPACE ROOM. A workspace member is in the
// workspace the moment they open it; they are in the CALL only after an explicit
// `voice:join`. Keeping the two sets separate is the whole reason this package
// exists rather than a handful of relay cases in internal/ws: the rule that
// makes signalling safe is "a peer may only signal a peer in the SAME voice
// room", and that rule cannot be stated — let alone enforced — if voice
// membership is inferred from workspace membership.
//
// v1 got this right and wrote down why (v1
// src/sockets/voiceChatHandlers.js, `canSignal`, audit AUDIT-008): without the
// check, any authenticated user can spam unsolicited WebRTC offers at any other
// connected user. A browser that accepts an offer starts publishing microphone
// audio, so an unchecked relay is a path to somebody else's microphone
// negotiation, not just noise.
//
// TWO THINGS ARE DELIBERATELY DIFFERENT FROM THE SOURCE:
//
//   - A refused signal is ANSWERED, not silently dropped. v1 returned
//     nothing for a bad target (and nothing at all for ICE, to avoid log flood),
//     so a client whose peer had just hung up saw its offer vanish and could not
//     tell that from a lost frame. Every refusal here is one `error` frame with a
//     code the client can branch on, plus one log line.
//   - The joiner is handed an ICE SERVER LIST. The source shipped a hardcoded
//     STUN-only configuration in the frontend, which cannot work between two
//     peers behind symmetric NAT; see ice.go.
//
// LOCK ORDER. Registry.mu is taken before internal/hub's mutex (through
// Rooms.WorkspaceOf and Sender.SendTo) and never the other way round — the hub
// does not know this package exists, so there is no cycle to close. Frames are
// nevertheless collected under the lock and sent after releasing it: SendTo can
// evict a slow consumer, which re-enters the hub, and doing that under this
// package's lock would serialise every voice room behind one dead socket.
package voice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"sync"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// Refusals. These are the reasons a voice frame is answered with `error`
// instead of acted on; internal/ws maps them onto the contract's error codes.
var (
	// ErrNoWorkspace — the connection has not joined a workspace. Voice is
	// scoped to a workspace, so there is no room to join.
	ErrNoWorkspace = errors.New("voice: connection is not in a workspace")

	// ErrNotInVoice — the connection is in the workspace but not in the call.
	// This is the refusal the isolation rule produces for a non-participant.
	ErrNotInVoice = errors.New("voice: connection is not in the voice room")

	// ErrNoTarget — the frame named no peer to signal.
	ErrNoTarget = errors.New("voice: targetConnectionId is required")

	// ErrSelfTarget — the frame named the sender itself.
	ErrSelfTarget = errors.New("voice: a peer cannot signal itself")

	// ErrPeerNotInRoom — the named peer is not in the sender's voice room. It
	// may be in the workspace, in another call, or gone; the sender is told none
	// of that, exactly as a non-member is told "not found" rather than
	// "forbidden" on a workspace join.
	ErrPeerNotInRoom = errors.New("voice: target peer is not in this voice room")

	// ErrNoSDP — an offer or answer without a session description.
	ErrNoSDP = errors.New("voice: sdp is required")

	// ErrNoCandidate — an ICE frame without a candidate.
	ErrNoCandidate = errors.New("voice: candidate is required")
)

// Rooms reports which workspace room a connection is in. *hub.Hub satisfies it.
//
// The voice room is SUBORDINATE to the workspace room: a connection that has
// left the workspace has left the call, whether or not it said so. Depending on
// an interface rather than *hub.Hub keeps that rule testable without a socket.
type Rooms interface {
	WorkspaceOf(connectionID string) (string, bool)
}

// Sender delivers one frame to one connection. *hub.Hub satisfies it, and its
// implementation evicts a connection whose bounded queue is full rather than
// blocking on it — which is why this package never writes to a socket itself.
type Sender interface {
	SendTo(ctx context.Context, c *hub.Client, frame []byte)
}

type member struct {
	client *hub.Client
	muted  bool
}

func (m *member) participant() Participant {
	return Participant{
		ConnectionID: m.client.ID,
		UserID:       m.client.UserID,
		Username:     m.client.Username,
		IsMuted:      m.muted,
	}
}

type room struct {
	id      string
	members map[string]*member // connectionId → member
}

// Registry is every voice room on this replica.
//
// ONE REPLICA. Unlike presence, voice signalling is NOT published to the Redis
// fan-out: an offer is addressed to one connection id, and internal/hub's bus
// envelope can exclude a connection but not select one, so a relayed frame has
// no way to reach the replica holding its target. With two hubs a call would
// split silently into two half-calls. Single replica is the deployment today
// (see .agent/logs.md T066); making voice cross-replica means adding a
// destination to the bus envelope, which is a change to internal/hub.
type Registry struct {
	mu    sync.Mutex
	rooms map[string]*room  // workspaceId → room
	where map[string]string // connectionId → workspaceId

	workspaces Rooms
	out        Sender
	ice        []ICEServer
	log        *slog.Logger
}

// Options configures a Registry.
type Options struct {
	// Workspaces resolves workspace-room membership. Required.
	Workspaces Rooms
	// Sender delivers frames. Required.
	Sender Sender
	// ICE is the server list handed to every joiner. See Servers.
	ICE []ICEServer
	Log *slog.Logger
}

// New builds a Registry.
func New(o Options) *Registry {
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	if len(o.ICE) == 0 {
		// A client with no ICE servers can only ever connect to a peer on the
		// same LAN. Falling back to the public STUN default is strictly better
		// than handing out an empty list, and it is logged so a missing
		// configuration is visible rather than mysterious.
		o.ICE = Servers("", "", "", o.Log)
	}
	return &Registry{
		rooms:      map[string]*room{},
		where:      map[string]string{},
		workspaces: o.Workspaces,
		out:        o.Sender,
		ice:        o.ICE,
		log:        o.Log,
	}
}

// send is one frame owed to one connection, queued while the lock is held and
// delivered after it is released.
type send struct {
	to    *hub.Client
	frame []byte
}

// Join puts a connection in its workspace's voice room.
//
// The joiner is answered with `voice:participants` — the roster INCLUDING
// itself, plus the ICE configuration — and the peers already in the call are
// told `voice:joined`. The roster is what makes a mesh possible at all: a
// browser has to know who is there before it can offer to anybody, and the
// source delivered it through a Socket.io ack callback that has no equivalent on
// a raw socket (socket-contract.md §1 rule 5).
//
// Re-joining a room the connection is already in re-sends the roster and does
// NOT re-announce the joiner: an announcement peers have already acted on would
// have them tear down and rebuild a working peer connection.
func (r *Registry) Join(ctx context.Context, c *hub.Client) error {
	workspaceID, inWorkspace := r.workspaces.WorkspaceOf(c.ID)
	if !inWorkspace {
		r.log.Info("voice join refused: not in a workspace",
			"connection_id", c.ID, "user_id", c.UserID)
		return ErrNoWorkspace
	}

	r.mu.Lock()

	// One connection is one seat in one call. A client that switched workspaces
	// without leaving the call leaves the old one here, or its old peers keep a
	// roster entry for somebody who can no longer be signalled.
	var sends []send
	if prev, ok := r.where[c.ID]; ok && prev != workspaceID {
		sends = append(sends, r.removeLocked(prev, c.ID, c.UserID)...)
	}

	rm, existed := r.rooms[workspaceID]
	if !existed {
		rm = &room{id: workspaceID, members: map[string]*member{}}
		r.rooms[workspaceID] = rm
	}
	m, already := rm.members[c.ID]
	if !already {
		m = &member{client: c}
		rm.members[c.ID] = m
		r.where[c.ID] = workspaceID
	}

	sends = append(sends, r.purgeLocked(rm)...)

	if !already {
		joined := hub.MustFrame(contract.ServerVoiceJoined, JoinedPayload{
			WorkspaceID: workspaceID,
			Participant: m.participant(),
		})
		for id, peer := range rm.members {
			if id == c.ID {
				continue
			}
			sends = append(sends, send{peer.client, joined})
		}
	}

	roster := rosterOf(rm)
	sends = append(sends, send{c, hub.MustFrame(contract.ServerVoiceParticipants, ParticipantsPayload{
		WorkspaceID:  workspaceID,
		Participants: roster,
		ICEServers:   r.ice,
	})})
	r.mu.Unlock()

	r.flush(ctx, sends)
	r.log.Info("voice join",
		"workspace_id", workspaceID, "connection_id", c.ID, "user_id", c.UserID,
		"participants", len(roster), "rejoin", already)
	return nil
}

// Leave takes a connection out of its voice room and tells the peers it left
// behind.
//
// A NO-OP FOR A CONNECTION THAT IS NOT IN A CALL, so the transport can call it
// unconditionally on disconnect — which is the path that matters most. A browser
// that closes, crashes or loses its network never sends `voice:leave`, and a
// participant list that keeps a ghost in it is a list every peer keeps trying to
// negotiate with.
func (r *Registry) Leave(ctx context.Context, c *hub.Client) bool {
	r.mu.Lock()
	workspaceID, inVoice := r.where[c.ID]
	if !inVoice {
		r.mu.Unlock()
		return false
	}
	sends := r.removeLocked(workspaceID, c.ID, c.UserID)
	r.mu.Unlock()

	r.flush(ctx, sends)
	r.log.Info("voice leave",
		"workspace_id", workspaceID, "connection_id", c.ID, "user_id", c.UserID,
		"told", len(sends))
	return true
}

// Roster answers `voice:participants` for a connection already in a call.
func (r *Registry) Roster(ctx context.Context, c *hub.Client) error {
	r.mu.Lock()
	workspaceID, evicted, err := r.actorRoomLocked(c)
	if err != nil {
		r.mu.Unlock()
		r.flush(ctx, evicted)
		return err
	}
	rm := r.rooms[workspaceID]
	sends := r.purgeLocked(rm)
	sends = append(sends, send{c, hub.MustFrame(contract.ServerVoiceParticipants, ParticipantsPayload{
		WorkspaceID:  workspaceID,
		Participants: rosterOf(rm),
		ICEServers:   r.ice,
	})})
	r.mu.Unlock()

	r.flush(ctx, sends)
	return nil
}

// Mute records an absolute mute state and tells the whole room, SENDER
// INCLUDED.
//
// Including the sender is not an oversight: there are no acks on a raw socket,
// and socket-contract.md §1 rule 5 names `voice:mute` as one of the three server
// events that replaced one. The client learns its own state was accepted from
// the same frame everybody else learns it from, so a UI that renders its own mic
// icon from the broadcast cannot disagree with its peers about it.
func (r *Registry) Mute(ctx context.Context, c *hub.Client, isMuted bool) error {
	r.mu.Lock()
	workspaceID, evicted, err := r.actorRoomLocked(c)
	if err != nil {
		r.mu.Unlock()
		r.flush(ctx, evicted)
		return err
	}
	rm := r.rooms[workspaceID]
	rm.members[c.ID].muted = isMuted

	frame := hub.MustFrame(contract.ServerVoiceMute, MutePayload{
		ConnectionID: c.ID,
		UserID:       c.UserID,
		IsMuted:      isMuted,
	})
	sends := make([]send, 0, len(rm.members))
	for _, peer := range rm.members {
		sends = append(sends, send{peer.client, frame})
	}
	r.mu.Unlock()

	r.flush(ctx, sends)
	r.log.Debug("voice mute",
		"workspace_id", workspaceID, "connection_id", c.ID, "is_muted", isMuted)
	return nil
}

// Signal is the client half of the three relayed events, decoded.
//
// `Candidate` stays raw. It is the browser's RTCIceCandidateInit and the hub has
// no opinion about it — re-validating its shape here would create a second
// definition of the contract that can drift from the TypeScript one, exactly as
// internal/ws does for Monaco's cursor coordinates.
type Signal struct {
	Target    string
	SDP       string
	Candidate json.RawMessage
}

// Relay carries one offer, answer or ICE candidate to ONE named peer.
//
// THE RULE THIS FUNCTION EXISTS FOR: the sender and the target must be in the
// SAME voice room. A workspace member who has not joined the call cannot signal
// a participant, a participant cannot signal a workspace member who is not in
// the call, and neither can reach into another workspace's call. Every failure
// is refused and logged; nothing is relayed on the way to the refusal.
//
// The actor fields on the relayed frame come from the authenticated connection
// and never from the payload — the same reason cursor updates are re-encoded
// rather than forwarded verbatim. A `fromConnectionId` a client could choose is
// a client that can impersonate the peer its target is already negotiating with.
func (r *Registry) Relay(ctx context.Context, c *hub.Client, event string, in Signal) error {
	switch event {
	case contract.ClientVoiceOffer, contract.ClientVoiceAnswer:
		if in.SDP == "" {
			return ErrNoSDP
		}
	case contract.ClientVoiceIce:
		if len(in.Candidate) == 0 || string(in.Candidate) == "null" {
			return ErrNoCandidate
		}
	default:
		return fmt.Errorf("voice: %q is not a signalling event", event)
	}
	if in.Target == "" {
		return ErrNoTarget
	}
	if in.Target == c.ID {
		return ErrSelfTarget
	}

	r.mu.Lock()
	workspaceID, evicted, err := r.actorRoomLocked(c)
	if err != nil {
		r.mu.Unlock()
		r.flush(ctx, evicted)
		// LOGGED, INCLUDING FOR ICE. The source dropped ICE silently on purpose,
		// because ICE chatter is high-volume and a log line per spam attempt is a
		// log flood. It is logged here anyway: a relay that refuses without a
		// trace is a bug nobody can diagnose from the outside, and the refusal
		// already costs an error frame per attempt. If this ever floods, the
		// thing to rate-limit is the LOG, never the refusal.
		r.log.Warn("voice signal refused: sender is not in a voice room",
			"event", event, "connection_id", c.ID, "user_id", c.UserID,
			"target_connection_id", in.Target)
		return err
	}

	rm := r.rooms[workspaceID]
	target, inRoom := rm.members[in.Target]
	if !inRoom {
		r.mu.Unlock()
		r.log.Warn("voice signal refused: target is not in the sender's voice room",
			"event", event, "workspace_id", workspaceID,
			"connection_id", c.ID, "user_id", c.UserID, "target_connection_id", in.Target)
		return ErrPeerNotInRoom
	}
	// The target's own workspace membership, re-checked for the same reason the
	// sender's was: a peer that left the workspace without leaving the call must
	// not still be reachable through it.
	if ws, ok := r.workspaces.WorkspaceOf(in.Target); !ok || ws != workspaceID {
		stale := r.removeLocked(workspaceID, in.Target, target.client.UserID)
		r.mu.Unlock()
		r.flush(ctx, stale)
		r.log.Warn("voice signal refused: target has left the workspace",
			"event", event, "workspace_id", workspaceID,
			"connection_id", c.ID, "target_connection_id", in.Target)
		return ErrPeerNotInRoom
	}

	var frame []byte
	switch event {
	case contract.ClientVoiceOffer:
		frame = hub.MustFrame(contract.ServerVoiceOffer, SDPPayload{
			FromConnectionID: c.ID, FromUserID: c.UserID, FromUsername: c.Username, SDP: in.SDP,
		})
	case contract.ClientVoiceAnswer:
		frame = hub.MustFrame(contract.ServerVoiceAnswer, SDPPayload{
			FromConnectionID: c.ID, FromUserID: c.UserID, FromUsername: c.Username, SDP: in.SDP,
		})
	case contract.ClientVoiceIce:
		frame = hub.MustFrame(contract.ServerVoiceIce, IcePayload{
			FromConnectionID: c.ID, Candidate: in.Candidate,
		})
	}
	to := target.client
	r.mu.Unlock()

	// TO ONE CONNECTION, never to the room. A mesh negotiates pairwise, and a
	// broadcast offer would have every other participant answer a session
	// description that was not meant for it.
	r.out.SendTo(ctx, to, frame)
	r.log.Debug("voice signal relayed",
		"event", event, "workspace_id", workspaceID,
		"from_connection_id", c.ID, "to_connection_id", in.Target)
	return nil
}

// Participants is a voice room's roster, or an empty slice for a room nobody is
// in. Exported for tests and for whatever asks the hub what a call looks like.
func (r *Registry) Participants(workspaceID string) []Participant {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, ok := r.rooms[workspaceID]
	if !ok {
		return []Participant{}
	}
	return rosterOf(rm)
}

// ICEServers is the configuration handed to joiners.
func (r *Registry) ICEServers() []ICEServer { return r.ice }

// actorRoomLocked resolves the voice room a connection may act in, and evicts it
// from the call when it has left the workspace room underneath.
//
// The workspace room is the authority. A connection that sent `workspace:leave`
// but stayed connected is out of the call as far as this package is concerned,
// and the peers it was talking to are told so on the spot rather than kept
// negotiating with somebody who is no longer in the room. Caller holds r.mu.
func (r *Registry) actorRoomLocked(c *hub.Client) (string, []send, error) {
	workspaceID, inVoice := r.where[c.ID]
	if !inVoice {
		return "", nil, ErrNotInVoice
	}
	if ws, ok := r.workspaces.WorkspaceOf(c.ID); !ok || ws != workspaceID {
		return "", r.removeLocked(workspaceID, c.ID, c.UserID), ErrNotInVoice
	}
	return workspaceID, nil, nil
}

// removeLocked takes one connection out of one voice room and returns the
// `voice:left` frames owed to the peers it leaves behind. Caller holds r.mu.
func (r *Registry) removeLocked(workspaceID, connectionID, userID string) []send {
	rm, ok := r.rooms[workspaceID]
	if !ok {
		return nil
	}
	if _, member := rm.members[connectionID]; !member {
		return nil
	}
	delete(rm.members, connectionID)
	if r.where[connectionID] == workspaceID {
		delete(r.where, connectionID)
	}

	frame := hub.MustFrame(contract.ServerVoiceLeft, LeftPayload{
		WorkspaceID:  workspaceID,
		ConnectionID: connectionID,
		UserID:       userID,
	})
	out := make([]send, 0, len(rm.members))
	for _, peer := range rm.members {
		out = append(out, send{peer.client, frame})
	}
	if len(rm.members) == 0 {
		delete(r.rooms, workspaceID)
	}
	return out
}

// purgeLocked drops members whose connection is no longer in the workspace room
// this call belongs to, and returns the `voice:left` frames that owes.
//
// Called wherever a roster is materialised, which is the only moment a stale
// entry can do harm: it is about to be rendered, or about to be signalled.
// Caller holds r.mu.
func (r *Registry) purgeLocked(rm *room) []send {
	var stale []*member
	for id, m := range rm.members {
		if ws, ok := r.workspaces.WorkspaceOf(id); !ok || ws != rm.id {
			stale = append(stale, m)
		}
	}
	var out []send
	for _, m := range stale {
		out = append(out, r.removeLocked(rm.id, m.client.ID, m.client.UserID)...)
		r.log.Info("voice participant purged: no longer in the workspace",
			"workspace_id", rm.id, "connection_id", m.client.ID, "user_id", m.client.UserID)
	}
	return out
}

// flush delivers queued frames. Called with r.mu RELEASED — see the package
// comment's lock-order note.
func (r *Registry) flush(ctx context.Context, sends []send) {
	for _, s := range sends {
		r.out.SendTo(ctx, s.to, s.frame)
	}
}

// rosterOf renders a room, ordered by connection id.
//
// ORDERED AT ALL because Go's map iteration is randomised, and two clients that
// ask at the same moment must agree about what the call looks like. By
// CONNECTION ID specifically because that is the same total order the mesh's
// tie-break already uses — the frontend has the lower connection id make the
// offer, so that exactly one of each pair does — and a roster sorted by anything
// else would invite a second, disagreeing, notion of "first". Caller holds r.mu.
func rosterOf(rm *room) []Participant {
	out := make([]Participant, 0, len(rm.members))
	for _, m := range rm.members {
		out = append(out, m.participant())
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].ConnectionID < out[j].ConnectionID
	})
	return out
}
