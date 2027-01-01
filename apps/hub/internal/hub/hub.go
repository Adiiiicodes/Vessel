// Package hub owns rooms, fan-out and presence.
//
// A room IS a workspace. The original design keyed its Socket.io rooms on the string
// `${teamId}-${projectId}`, which is why every handler in that service had to
// carry a teamId it did not otherwise need and why leaving a room required
// reconstructing a key from two fields. Here the key is the workspace id and
// nothing else, exactly as docs/specs/socket-contract.md §1 rule 6 says.
//
// THE ONE RULE THIS PACKAGE EXISTS TO ENFORCE: one connection must never be
// able to stall another. Socket.io buffered without limit, so a browser that
// stopped reading (a backgrounded tab on a throttled connection, a laptop lid
// closed mid-session) grew a server-side queue until the process died — the
// failure looks like a memory leak and is actually one slow reader. Every send
// here goes through a BOUNDED channel and a non-blocking send, and a client that
// fills its queue is disconnected. Dropping one connection is a resync; blocking
// the room is an outage for everyone in it.
package hub

import (
	"context"
	"encoding/json"
	"log/slog"
	"sort"
	"sync"
	"time"

	"vessel/apps/hub/internal/contract"
)

// DefaultSendBuffer is the per-connection outbound queue depth, in frames.
//
// WHY 256, and why a number at all:
//
//   - It has to exceed the largest legitimate BURST a client can be handed
//     before it reads once. The worst case the contract allows today is a join
//     into a busy workspace — `workspace:joined` plus a `presence:joined` per
//     peer — plus whatever cursor/typing traffic lands in the same instant.
//     Cursor updates from four collaborators typing is single-digit frames per
//     100ms; 256 absorbs several seconds of that.
//   - It has to be small enough that 1000 idle-but-stuck connections cost
//     megabytes, not gigabytes. At 256 frames of a few hundred bytes, one
//     wedged client caps out around 100 KB.
//
// Anything an order of magnitude larger stops being a burst absorber and becomes
// an unbounded queue with extra steps: the connection is already dead, and the
// only thing more buffering buys is a later, larger failure. Override with
// HUB_SEND_BUFFER.
const DefaultSendBuffer = 256

// BusMessage is one room broadcast as it crosses the Redis fan-out.
//
// `Origin` is what makes a second replica safe to add. Every hub publishes what
// it has ALREADY delivered locally, and every hub drops what it receives with
// its own id: without that, a two-replica deployment delivers each local frame
// twice — once directly and once round-tripped through Redis — and the bug looks
// like duplicated keystrokes, which is very hard to attribute to the transport.
type BusMessage struct {
	Origin  string          `json:"origin"`
	Exclude string          `json:"exclude,omitempty"`
	Frame   json.RawMessage `json:"frame"`
}

// Bus is the cross-replica fan-out seam.
//
// Implemented by internal/bus over Redis pub/sub; nil in tests, where local
// delivery is the whole system. Deliberately an interface the hub depends on
// rather than a Redis client the hub uses: the fan-out rule (publish what you
// delivered, drop what you sent) is a property of the hub and is tested here.
type Bus interface {
	Publish(ctx context.Context, workspaceID string, m BusMessage) error
	// Subscribe delivers every message published to the workspace's channel,
	// including this replica's own. The returned func stops the subscription.
	Subscribe(ctx context.Context, workspaceID string, deliver func(BusMessage)) (func(), error)
}

// Session is one row of workspace_sessions.
type Session struct {
	WorkspaceID  string
	UserID       string
	ConnectionID string
	ConnectedAt  time.Time
}

// SessionStore persists who is connected where, so a process that dies is not
// the only record of it. nil disables persistence.
type SessionStore interface {
	OpenSession(ctx context.Context, s Session) error
	CloseSession(ctx context.Context, connectionID string) error
}

type room struct {
	id      string
	clients map[string]*Client
	// stopSub ends this room's Redis subscription. Rooms are subscribed on
	// creation and unsubscribed when the last member leaves: a hub with 10,000
	// idle workspaces should not hold 10,000 subscriptions.
	stopSub func()
}

// Hub is the whole realtime surface: rooms, fan-out, presence.
type Hub struct {
	mu      sync.Mutex
	rooms   map[string]*room
	clients map[string]*Client // connectionId → client
	where   map[string]string  // connectionId → workspaceId

	sendBuffer int
	instanceID string
	bus        Bus
	sessions   SessionStore
	log        *slog.Logger
}

// Options configures a Hub. Every field has a working zero value except the
// logger, which defaults to the discard handler rather than nil-panicking.
type Options struct {
	InstanceID string
	SendBuffer int
	Bus        Bus
	Sessions   SessionStore
	Log        *slog.Logger
}

// New builds a Hub.
func New(o Options) *Hub {
	if o.SendBuffer < 1 {
		o.SendBuffer = DefaultSendBuffer
	}
	if o.Log == nil {
		o.Log = slog.New(slog.DiscardHandler)
	}
	return &Hub{
		rooms:      map[string]*room{},
		clients:    map[string]*Client{},
		where:      map[string]string{},
		sendBuffer: o.SendBuffer,
		instanceID: o.InstanceID,
		bus:        o.Bus,
		sessions:   o.Sessions,
		log:        o.Log,
	}
}

// SendBuffer is the configured per-connection queue depth, so the transport
// allocates clients with the same bound the hub was told about.
func (h *Hub) SendBuffer() int { return h.sendBuffer }

// InstanceID identifies this replica.
func (h *Hub) InstanceID() string { return h.instanceID }

// Register records a connected client that has not joined a workspace yet.
func (h *Hub) Register(c *Client) {
	h.mu.Lock()
	h.clients[c.ID] = c
	h.mu.Unlock()
}

// Unregister removes a client from the hub entirely, leaving its room first.
// Called exactly once per connection, from the transport's defer.
func (h *Hub) Unregister(ctx context.Context, c *Client, reason string) {
	h.Leave(ctx, c, reason)
	h.mu.Lock()
	delete(h.clients, c.ID)
	h.mu.Unlock()
}

// JoinResult is what the joiner needs to build its `workspace:joined` frame.
type JoinResult struct {
	// Presence includes the joiner. The original `joined-project` did not carry
	// a roster at all, so a client learned who else was present only when
	// somebody moved; that is the defect this field closes.
	Presence []Participant
}

// Join puts a client in a workspace room and announces it.
//
// AUTHORISATION IS THE CALLER'S JOB and happens BEFORE this call — see
// internal/ws. Membership is resolved once, at join, never per event: re-querying
// on every frame is what made the original design's handlers 300 lines long and gave an
// authorization bug four places to hide (socket-contract.md §1 rule 4).
//
// Joining a second workspace leaves the first with reason `switched-workspace`,
// because one socket is one seat: leaving the old room implicitly is the only
// behaviour under which the old room's roster stays true.
func (h *Hub) Join(ctx context.Context, c *Client, workspaceID string) JoinResult {
	if prev, ok := h.workspaceOf(c.ID); ok && prev != workspaceID {
		h.Leave(ctx, c, ReasonSwitched)
	}

	h.mu.Lock()
	r, existed := h.rooms[workspaceID]
	if !existed {
		r = &room{id: workspaceID, clients: map[string]*Client{}}
		h.rooms[workspaceID] = r
	}
	r.clients[c.ID] = c
	h.clients[c.ID] = c
	h.where[c.ID] = workspaceID
	snapshot := participantsOf(r)
	h.mu.Unlock()

	if !existed {
		h.subscribeRoom(ctx, workspaceID)
	}

	// Persistence is best-effort and says so. A Postgres blip must not stop two
	// people collaborating; the cost of a missed row is a stale presence record
	// that the boot sweep and the disconnect delete both clean up. The cost of
	// failing the join would be an outage caused by a bookkeeping table.
	if h.sessions != nil {
		if err := h.sessions.OpenSession(ctx, Session{
			WorkspaceID:  workspaceID,
			UserID:       c.UserID,
			ConnectionID: c.ID,
			ConnectedAt:  c.JoinedAt,
		}); err != nil {
			h.log.Warn("session row not written",
				"err", err, "workspace_id", workspaceID, "connection_id", c.ID)
		}
	}

	h.Broadcast(ctx, workspaceID, MustFrame(contract.ServerPresenceJoined, PresenceJoined{
		WorkspaceID: workspaceID,
		Presence:    c.Participant(),
	}), c.ID)

	return JoinResult{Presence: snapshot}
}

// Leave removes a client from its room and announces it. A no-op for a client
// that is not in one, so the transport can call it unconditionally on
// disconnect.
func (h *Hub) Leave(ctx context.Context, c *Client, reason string) {
	h.mu.Lock()
	workspaceID, ok := h.where[c.ID]
	if !ok {
		h.mu.Unlock()
		return
	}
	delete(h.where, c.ID)

	var stopSub func()
	if r, exists := h.rooms[workspaceID]; exists {
		delete(r.clients, c.ID)
		if len(r.clients) == 0 {
			stopSub = r.stopSub
			delete(h.rooms, workspaceID)
		}
	}
	h.mu.Unlock()

	// Outside the lock: unsubscribing talks to Redis, and holding the hub's
	// mutex across a network call would stall every other room.
	if stopSub != nil {
		stopSub()
	}

	if h.sessions != nil {
		if err := h.sessions.CloseSession(ctx, c.ID); err != nil {
			h.log.Warn("session row not deleted",
				"err", err, "workspace_id", workspaceID, "connection_id", c.ID)
		}
	}

	h.Broadcast(ctx, workspaceID, MustFrame(contract.ServerPresenceLeft, PresenceLeft{
		WorkspaceID:  workspaceID,
		UserID:       c.UserID,
		ConnectionID: c.ID,
		Reason:       reason,
	}), c.ID)
}

// Broadcast delivers a frame to every member of a room except `exceptConnID`
// (pass "" for everyone), and publishes it for other replicas.
//
// THE EVICTION RULE. A member whose bounded queue is full is disconnected with
// CloseSlowConsumer instead of being waited for. The three options were: block
// (one dead reader freezes the room — the outage this package exists to
// prevent), buffer without limit (the same outage, later, as an OOM), or drop
// the connection. Only the third one has a bounded blast radius, and it maps to
// a recovery the client already has to implement anyway: reconnect and re-read
// state.
func (h *Hub) Broadcast(ctx context.Context, workspaceID string, frame []byte, exceptConnID string) {
	h.deliverLocal(ctx, workspaceID, frame, exceptConnID)

	if h.bus == nil {
		return
	}
	if err := h.bus.Publish(ctx, workspaceID, BusMessage{
		Origin:  h.instanceID,
		Exclude: exceptConnID,
		Frame:   json.RawMessage(frame),
	}); err != nil {
		// Best-effort by design: with one replica the local delivery above IS the
		// delivery, and failing the broadcast because a peer replica cannot be
		// told would make a Redis outage into a collaboration outage.
		h.log.Warn("fan-out publish failed", "err", err, "workspace_id", workspaceID)
	}
}

// deliverLocal is the half of Broadcast that touches sockets on THIS process.
func (h *Hub) deliverLocal(ctx context.Context, workspaceID string, frame []byte, exceptConnID string) {
	h.mu.Lock()
	r, ok := h.rooms[workspaceID]
	if !ok {
		h.mu.Unlock()
		return
	}
	var slow []*Client
	for id, c := range r.clients {
		if id == exceptConnID {
			continue
		}
		if !c.Send(frame) {
			slow = append(slow, c)
		}
	}
	h.mu.Unlock()

	// Eviction happens OUTSIDE the lock. Leave() takes the same mutex, and
	// evicting under it would deadlock the moment the first client fell behind —
	// a bug that only appears under exactly the load this code is for.
	for _, c := range slow {
		h.log.Warn("evicting slow consumer",
			"connection_id", c.ID, "user_id", c.UserID, "workspace_id", workspaceID,
			"buffer", h.sendBuffer, "close_code", CloseSlowConsumer)
		c.Kill(CloseSlowConsumer, "outbound queue full")
		h.Leave(ctx, c, ReasonEvicted)
	}
}

// subscribeRoom wires this room to the cross-replica bus.
func (h *Hub) subscribeRoom(ctx context.Context, workspaceID string) {
	if h.bus == nil {
		return
	}
	stop, err := h.bus.Subscribe(context.WithoutCancel(ctx), workspaceID, func(m BusMessage) {
		// THE DEDUPE. We already delivered this to our own members before
		// publishing it; delivering it again is a duplicate keystroke.
		if m.Origin == h.instanceID {
			return
		}
		// `Exclude` is a connection on the ORIGINATING replica and cannot match
		// one of ours, but it is honoured rather than dropped so the field means
		// one thing everywhere and a future same-id scheme cannot silently
		// misbehave.
		h.deliverLocal(context.Background(), workspaceID, m.Frame, m.Exclude)
	})
	if err != nil {
		h.log.Warn("fan-out subscribe failed; this replica is local-only for this room",
			"err", err, "workspace_id", workspaceID)
		return
	}

	h.mu.Lock()
	r, stillThere := h.rooms[workspaceID]
	if stillThere && r.stopSub == nil {
		r.stopSub = stop
		h.mu.Unlock()
		return
	}
	h.mu.Unlock()
	// The room emptied (or was re-subscribed) while we were talking to Redis.
	stop()
}

// SendTo queues a frame for one connection, evicting it if its queue is full.
func (h *Hub) SendTo(ctx context.Context, c *Client, frame []byte) {
	if c.Send(frame) {
		return
	}
	h.log.Warn("evicting slow consumer on direct send",
		"connection_id", c.ID, "user_id", c.UserID, "close_code", CloseSlowConsumer)
	c.Kill(CloseSlowConsumer, "outbound queue full")
	h.Leave(ctx, c, ReasonEvicted)
}

// Participants is the room roster, or an empty slice for a room nobody is in.
func (h *Hub) Participants(workspaceID string) []Participant {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.rooms[workspaceID]
	if !ok {
		return []Participant{}
	}
	return participantsOf(r)
}

// WorkspaceOf reports which room a connection is in.
func (h *Hub) WorkspaceOf(connectionID string) (string, bool) { return h.workspaceOf(connectionID) }

func (h *Hub) workspaceOf(connectionID string) (string, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	ws, ok := h.where[connectionID]
	return ws, ok
}

// OccupiedWorkspace is one room with at least one member, and the id of one
// member — which is what the heartbeat driver needs and all it needs.
//
// It used to carry that member's BEARER TOKEN as well, because the hub had no
// service credential and beat the API's public heartbeat route with it. The hub
// now authenticates as a service and names an actor, so what crosses this seam
// is an identity rather than a credential.
type OccupiedWorkspace struct {
	WorkspaceID string
	UserID      string
}

// Occupied snapshots every non-empty room with ONE member to attribute it to.
//
// Which member is deliberately unspecified: the endpoint membership-checks the
// actor and every member of the room passed that same check to get in, so any
// of them can keep the workspace awake. Picking the lowest connection id makes
// the choice stable across ticks, which keeps the API's logs readable.
func (h *Hub) Occupied() []OccupiedWorkspace {
	h.mu.Lock()
	defer h.mu.Unlock()

	out := make([]OccupiedWorkspace, 0, len(h.rooms))
	for id, r := range h.rooms {
		var pick *Client
		for _, c := range r.clients {
			if pick == nil || c.ID < pick.ID {
				pick = c
			}
		}
		if pick == nil {
			continue
		}
		out = append(out, OccupiedWorkspace{WorkspaceID: id, UserID: pick.UserID})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].WorkspaceID < out[j].WorkspaceID })
	return out
}

// Stats is what /health/live reports about the realtime layer.
type Stats struct {
	Rooms       int `json:"rooms"`
	Connections int `json:"connections"`
}

// Stats snapshots the hub's size.
func (h *Hub) Stats() Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	return Stats{Rooms: len(h.rooms), Connections: len(h.clients)}
}

// Shutdown disconnects every client with a normal close and stops every
// subscription, so a rolling restart does not leave browsers guessing.
func (h *Hub) Shutdown(reason string) {
	h.mu.Lock()
	stops := make([]func(), 0, len(h.rooms))
	for _, r := range h.rooms {
		if r.stopSub != nil {
			stops = append(stops, r.stopSub)
		}
	}
	clients := make([]*Client, 0, len(h.clients))
	for _, c := range h.clients {
		clients = append(clients, c)
	}
	h.mu.Unlock()

	for _, stop := range stops {
		stop()
	}
	for _, c := range clients {
		c.Kill(1001, reason) // 1001 "going away" — the code browsers expect here.
	}
}

// participantsOf renders a room's roster, sorted oldest-first so two clients
// asked at the same moment agree about the order. Callers must hold h.mu.
func participantsOf(r *room) []Participant {
	out := make([]Participant, 0, len(r.clients))
	for _, c := range r.clients {
		out = append(out, c.Participant())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].JoinedAt != out[j].JoinedAt {
			return out[i].JoinedAt < out[j].JoinedAt
		}
		return out[i].ConnectionID < out[j].ConnectionID
	})
	return out
}
