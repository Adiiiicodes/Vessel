package hub

import (
	"sync"
	"time"
)

// WebSocket close codes the hub originates, all from the 4000–4999 private
// range so they can never collide with a protocol-defined code.
//
// These are part of the client contract: a browser reading `event.code` on a
// closed socket has to be able to tell "your credential is bad, do not retry
// with it" from "you fell behind, reconnect and resync".
const (
	// CloseUnauthorized — the upgrade carried no token, a token that failed
	// verification, or a token whose jti (or whose user's epoch) is in the
	// revocation store. The client is NOT told which; it is told to stop.
	CloseUnauthorized = 4401

	// CloseSlowConsumer — this connection's outbound queue filled up. The room
	// is shared and a socket that will not drain must not be allowed to hold it,
	// so the connection is dropped and the client is expected to reconnect and
	// re-request state. See Hub.Broadcast.
	CloseSlowConsumer = 4429

	// CloseInternal — the hub could not continue serving this connection for a
	// reason that is its own fault, not the client's.
	CloseInternal = 4500
)

// Client is one WebSocket connection.
//
// It carries no `net.Conn`. The transport (internal/ws) owns the socket and
// pumps this struct's channels; keeping the hub free of the connection type is
// what lets every rule in this package — fan-out, eviction, presence — be tested
// with no network at all, including the slow-consumer path that is otherwise
// only reachable by convincing a real TCP peer not to read.
type Client struct {
	// ID is the contract's `connectionId`: the hub's per-socket identity, and
	// the replacement for Socket.io's `socket.id` that voice signalling
	// addresses peers by. A user with two tabs open is two Clients with one
	// UserID.
	ID       string
	UserID   string
	Username string

	// THERE IS NO TOKEN HERE ANY MORE. Until T073 this struct held the bearer
	// the connection authenticated with, for exactly one purpose: the workspace
	// heartbeat had no service credential and beat the API's public route with
	// a user's token (T067, "the credential is a stopgap"). The hub now
	// authenticates as a service and names the user it acts for separately
	// (internal/engine), so holding a long-lived credential in memory per
	// connection would be a liability with nothing left to buy.

	JoinedAt time.Time

	send chan []byte

	once   sync.Once
	done   chan struct{}
	mu     sync.Mutex
	code   int
	reason string
}

// NewClient allocates a client with a BOUNDED outbound queue.
//
// The bound is the whole point — see Hub.Broadcast for why an unbounded queue
// and a blocking send are both worse.
func NewClient(id, userID, username string, buffer int) *Client {
	if buffer < 1 {
		buffer = 1
	}
	return &Client{
		ID:       id,
		UserID:   userID,
		Username: username,
		JoinedAt: time.Now(),
		send:     make(chan []byte, buffer),
		done:     make(chan struct{}),
	}
}

// Out is the frame queue the transport drains and writes to the socket.
func (c *Client) Out() <-chan []byte { return c.send }

// Done closes when this client should be disconnected. The transport selects on
// it and closes the socket with CloseInfo().
func (c *Client) Done() <-chan struct{} { return c.done }

// CloseInfo is the code and reason to close the socket with. Only meaningful
// once Done() has fired.
func (c *Client) CloseInfo() (int, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.code, c.reason
}

// Kill marks the connection for disconnection with a code and reason. Safe to
// call from any goroutine and any number of times; the FIRST call wins, so a
// slow-consumer eviction is not overwritten by the ordinary shutdown that
// follows it.
func (c *Client) Kill(code int, reason string) {
	c.once.Do(func() {
		c.mu.Lock()
		c.code, c.reason = code, reason
		c.mu.Unlock()
		close(c.done)
	})
}

// Send queues one frame for this client alone.
//
// Reports false when the queue is full, which the caller must treat as a
// disconnect rather than a retry: a client that cannot be told about the frame
// it asked for is a client whose view of the workspace has already diverged.
func (c *Client) Send(frame []byte) bool {
	select {
	case <-c.done:
		// Already going away. Not a backpressure failure, so it must not be
		// reported as one — evicting a client that is already closing would
		// replace its real close code with 4429 in the log.
		return true
	default:
	}
	select {
	case c.send <- frame:
		return true
	default:
		return false
	}
}

// Participant renders this client as the contract's `Presence`.
func (c *Client) Participant() Participant {
	return Participant{
		UserID:       c.UserID,
		Username:     c.Username,
		ConnectionID: c.ID,
		JoinedAt:     c.JoinedAt.UnixMilli(),
	}
}
