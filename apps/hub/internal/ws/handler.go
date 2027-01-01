// Package ws is the WebSocket transport: the upgrade, the handshake
// authentication, and the frame loop that turns bytes into hub operations.
//
// AUTH HAPPENS ONCE, AT THE HANDSHAKE, and never again per event
// (docs/specs/socket-contract.md §1 rule 4). The original design re-resolved team
// membership inside every handler — `ensureProjectContext`, `authorizeProject`,
// on every cursor move — which is both why its handlers were 300 lines long and
// why an authorization bug had four places to hide. Here the token is verified
// on the upgrade, membership is resolved on `workspace:join`, and after that a
// frame is routed on room membership alone.
package ws

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"

	"vessel/apps/hub/internal/auth"
	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// Subprotocol is the value the server selects when a browser presents its
// credential through `Sec-WebSocket-Protocol`.
//
// THE TWO WAYS TO PRESENT A TOKEN, and why there are two:
//
//	?token=<jwt>                              — query parameter
//	Sec-WebSocket-Protocol: bearer, <jwt>     — subprotocol header
//
// The browser `WebSocket` constructor cannot set an `Authorization` header;
// those two are the only channels it has. The query parameter is the simple one
// and the one every client library supports, but it lands in access logs and
// `Referer` headers, so the subprotocol form exists for clients that care. The
// server answers with the single protocol `bearer`, never echoing the token
// back, and accepts EITHER form.
const Subprotocol = "bearer"

// defaultReadLimit caps one inbound frame.
//
// 1 MiB, not coder/websocket's 32 KiB default: `file:write` will carry file
// contents through this loop, and a limit that rejects a large source file is a
// limit that turns into a mystery bug the first time somebody saves one. It is
// still a limit — an unbounded read is an allocation an unauthenticated-but-
// upgraded peer controls.
const defaultReadLimit int64 = 1 << 20

// pingInterval is how often the hub probes an idle connection.
//
// A TCP connection that has quietly died — a laptop suspended, a NAT table
// entry expired — is indistinguishable from an idle one until something is
// written to it. Without this, a dead peer's Client sits in its room forever,
// holding a presence entry and a workspace_sessions row for a person who left.
const pingInterval = 30 * time.Second

// Directory is the workspace/user metadata the transport needs. Implemented by
// internal/store/pg; an interface here so the frame loop can be exercised
// without a database.
type Directory interface {
	CanAccessWorkspace(ctx context.Context, workspaceID, userID string) (bool, error)
	Username(ctx context.Context, userID string) (string, error)
	WorkspaceState(ctx context.Context, workspaceID string) (string, error)
}

// TokenVerifier is internal/auth's Verify, as an interface.
//
// It exists so the handshake and frame loop can be exercised end to end over a
// real WebSocket without a Redis to hold revocation keys or an RSA keypair to
// mint tokens with — the rules those tests are checking (which close code, which
// frames, in which order) are this package's, and coupling them to another
// package's datastore would mean they only run where that datastore does.
// *auth.Verifier is the production implementation.
type TokenVerifier interface {
	Verify(ctx context.Context, token string) (*auth.Claims, error)
}

// Handler serves GET /ws.
type Handler struct {
	Hub      *hub.Hub
	Verifier TokenVerifier
	Dir      Directory
	Log      *slog.Logger

	// OriginPatterns is coder/websocket's browser Origin allowlist. Empty means
	// same-origin only, which is its default and the safe one: without it, any
	// page on the internet could open an authenticated socket using a token it
	// tricked the browser into sending.
	OriginPatterns []string

	// Heartbeat, when set, is called once immediately after a successful join.
	// The periodic ticks come from internal/heartbeat; this is the "do not wait
	// up to 30 seconds before the first one" edge, which matters because a
	// workspace can be within seconds of the reaper when somebody opens it.
	//
	// The third argument is the ACTING USER, not a credential. It was the
	// connection's bearer token until T073 cut the heartbeat over to the API's
	// internal route, which authenticates the hub as a service and
	// membership-checks the user it names.
	Heartbeat func(ctx context.Context, workspaceID, actingUserID string)

	// Voice serves the WebRTC signalling events. See voice.go: the interface is
	// declared there so this file needs no import for it, and a nil Voice
	// answers `not_implemented` rather than dropping the frame.
	Voice VoiceRelay

	// Locks holds the workspace's file locks (T068). See locks.go — the
	// interface is declared there, and a nil Locks answers the four locking
	// events with `not_implemented` and joins with an empty lock set rather
	// than failing the join.
	Locks LockManager

	// Files reads and writes the workspace container's filesystem (T069/T070).
	// See fs.go. Nil answers the six file events with `not_implemented`.
	Files FileService

	// Docs is the revision authority for the files somebody has open (T081b):
	// one buffer per (workspace, path), the counter that orders incremental
	// edits, and the debounce that puts them on disk. See fschange.go. Nil
	// answers `file:change` with `not_implemented` and leaves every other file
	// event reading and writing the container directly, which is what the hub
	// did through M3.
	Docs DocStore

	// Search answers `file:search` — project-wide text search over the
	// workspace container, through the agent's ripgrep or through
	// `docker exec rg` (T091). See search.go. Nil answers `file:search` with
	// `not_implemented`, which is what every hub did before this milestone.
	Search Searcher

	// Collab coalesces cursor and selection updates, owns the typing indicator,
	// and refreshes the sender's file lock on activity (T071). See collab.go.
	//
	// REQUIRED — Validate refuses a handler without one. These three events are
	// the busiest on the socket by an order of magnitude, and a hub that relayed
	// them one for one would evict its own clients under a dragged mouse; there
	// is no sensible degraded mode to fall back to.
	Collab CollabRelay

	// Notes is the workspace's shared notepad (T071). Nil answers
	// `notepad:update` with `not_implemented` and joins with an empty note,
	// rather than failing the join.
	Notes NotepadService

	// Terminals runs interactive shells inside the workspace container (T072).
	// See terminal.go. Nil answers the four terminal events with
	// `not_implemented`.
	Terminals TerminalService

	// Engine issues workspace lifecycle commands THROUGH THE API (T073). See
	// lifecycle.go. Nil — which is what a hub with no INTERNAL_SHARED_SECRET
	// gets — answers workspace:stop/resume/status with `not_implemented` and
	// never resumes on join.
	Engine Engine

	// ResumeOnJoin wakes a hibernated workspace when somebody opens it, and the
	// two Poll fields bound the transition watch that follows. See
	// maybeResumeOnJoin.
	ResumeOnJoin       bool
	ResumePollInterval time.Duration
	ResumePollBound    time.Duration

	// resumes dedupes concurrent resumes of one workspace across every
	// connection on this replica — three people opening a hibernated workspace
	// in the same second is the normal case, not the edge one.
	resumes resumeTracker

	// Assist streams the assistant features (T075). See assist.go. Nil answers
	// the two assist events with `not_implemented`.
	Assist AssistService

	// VCS answers the eight `vcs:*` events — status, diff, staging, commit,
	// branches and push — by running git inside the workspace container (T109).
	// See vcs.go. Nil answers all eight with `not_implemented`, which is what
	// every hub before this milestone did.
	VCS VCSService

	// Identity resolves the connected user's git author for a commit. Nil
	// attributes every commit to `vessel <agent@vessel.local>`, which is the
	// identity the staging commit already uses — a fallback, never a fabricated
	// address that looks like somebody's real one.
	Identity CommitIdentity

	ReadLimit int64
}

func (h *Handler) log() *slog.Logger {
	if h.Log == nil {
		return slog.New(slog.DiscardHandler)
	}
	return h.Log
}

// ServeHTTP upgrades, authenticates, and runs the frame loop until close.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:   []string{Subprotocol},
		OriginPatterns: h.OriginPatterns,
		// Small frames, and compression on a shared secret + attacker-influenced
		// content is the CRIME/BREACH shape. Not worth it for cursor positions.
		CompressionMode: websocket.CompressionDisabled,
	})
	if err != nil {
		// Accept has already written an HTTP error response.
		h.log().Debug("upgrade rejected", "err", err, "remote", r.RemoteAddr)
		return
	}

	limit := h.ReadLimit
	if limit <= 0 {
		limit = defaultReadLimit
	}
	conn.SetReadLimit(limit)

	// The request context dies with the HTTP handler's plumbing; the connection
	// outlives that plumbing's assumptions, so it gets its own.
	ctx, cancel := context.WithCancel(context.WithoutCancel(r.Context()))
	defer cancel()

	// ── Authentication ───────────────────────────────────────────────────────
	//
	// The connection is UPGRADED FIRST and then closed with a code, rather than
	// answered with an HTTP 401. The browser WebSocket API surfaces a failed
	// handshake as a bare `error` event with no status — the page cannot tell
	// "your token expired" from "the hub is down" — while a close code is
	// readable on `event.code`. So an unauthenticated client always gets
	// CloseUnauthorized (4401) and can act on it.
	token := tokenFrom(r)
	authCtx, authCancel := context.WithTimeout(ctx, 5*time.Second)
	claims, err := h.Verifier.Verify(authCtx, token)
	authCancel()
	if err != nil {
		// The REASON is logged, never sent. Telling an unauthenticated caller
		// whether a token was expired, malformed or revoked is free intelligence
		// about somebody else's session.
		h.log().Info("connection rejected",
			"err", err, "remote", r.RemoteAddr, "close_code", hub.CloseUnauthorized,
			"presented", token != "")
		_ = conn.Close(websocket.StatusCode(hub.CloseUnauthorized), "unauthorized")
		return
	}

	username, err := h.Dir.Username(ctx, claims.UserID)
	if err != nil {
		// A valid token for a user row that is gone is a deleted account whose
		// token has not expired yet. That is not an internal error; it is a
		// credential that no longer identifies anybody.
		h.log().Info("connection rejected: no such user",
			"err", err, "user_id", claims.UserID, "close_code", hub.CloseUnauthorized)
		_ = conn.Close(websocket.StatusCode(hub.CloseUnauthorized), "unauthorized")
		return
	}

	connectionID, err := newConnectionID()
	if err != nil {
		h.log().Error("cannot mint a connection id", "err", err)
		_ = conn.Close(websocket.StatusCode(hub.CloseInternal), "internal error")
		return
	}

	client := hub.NewClient(connectionID, claims.UserID, username, h.Hub.SendBuffer())
	h.Hub.Register(client)

	log := h.log().With(
		"connection_id", connectionID,
		"user_id", claims.UserID,
		"username", username,
	)
	log.Info("connected",
		"remote", r.RemoteAddr,
		"token_expires_at", claims.ExpiresAt().UTC().Format(time.RFC3339),
		"subprotocol", conn.Subprotocol())

	// NOTHING IS SENT ON CONNECT. The contract's lifecycle
	// (docs/specs/socket-contract.md §1) has the server's first frame be
	// `workspace:joined`, in reply to the client's `workspace:join`. A hello frame
	// the contract does not list would be an event no client is required to
	// understand, and §1 rule 1 says an unlisted event name is an error, not a
	// route — including when the hub is the one sending it.

	// Disconnect cleanup runs exactly once, whichever half of the connection
	// failed first: the reader returning, the writer failing, or an eviction.
	defer func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cleanupCancel()
		// Which room this connection was in, read BEFORE it leaves it: after
		// Unregister there is nobody left to ask.
		workspaceID, wasJoined := h.Hub.WorkspaceOf(client.ID)
		// Voice first: a peer still in the call has to be told this one is
		// gone, and the workspace room's presence:left does not say that.
		h.voiceLeave(cleanupCtx, client)
		// Then the typing indicator, while this connection's peers are still in
		// the room to receive the stop. A client keyed by (user, path) cannot
		// derive it from presence:left.
		h.Collab.Disconnect(cleanupCtx, actorOf(client))
		// Then the terminals this connection owned. Before Unregister, so their
		// last output and their `terminal:exit` still reach the room.
		if h.Terminals != nil {
			h.Terminals.CloseConnection(client.ID)
		}
		// Then the assistant streams. Aborting them aborts the upstream HTTP
		// request, which is what makes the API stop generating — and being
		// billed for — output for a browser that has gone.
		if h.Assist != nil {
			h.Assist.CloseConnection(client.ID)
		}
		// Then the open documents. A buffer is held for as long as somebody has
		// the file open, so the last tab closing is what puts the unsaved bytes
		// on disk — and a socket that has gone is a tab that has closed. Before
		// Unregister for the same reason the terminals are: this connection is
		// still in the room, and a flush that fails is worth logging against a
		// workspace that still exists.
		if h.Docs != nil {
			h.Docs.CloseConnection(cleanupCtx, client.ID)
		}
		h.Hub.Unregister(cleanupCtx, client, hub.ReasonDisconnected)
		// The notepad LAST and only if the room is now empty: it belongs to the
		// workspace, not to this connection, and flushing it while somebody else
		// is still typing into it would persist a value about to change.
		h.releaseNotepad(cleanupCtx, workspaceID, wasJoined)
		log.Info("disconnected")
	}()

	go h.writeLoop(ctx, cancel, conn, client, log)
	h.readLoop(ctx, conn, client, log)
}

// writeLoop is the ONLY goroutine that writes to the socket.
//
// coder/websocket allows one concurrent writer, and the hub hands frames to a
// channel precisely so that constraint is satisfied structurally rather than by
// everyone remembering a mutex.
func (h *Handler) writeLoop(ctx context.Context, cancel context.CancelFunc, conn *websocket.Conn, c *hub.Client, log *slog.Logger) {
	defer cancel()
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return

		case <-c.Done():
			code, reason := c.CloseInfo()
			// A close reason is capped at 123 bytes by RFC 6455; a longer one
			// makes Close fail and the peer sees an abnormal closure instead of
			// the code we went to the trouble of choosing.
			if len(reason) > 120 {
				reason = reason[:120]
			}
			_ = conn.Close(websocket.StatusCode(code), reason)
			return

		case frame := <-c.Out():
			writeCtx, writeCancel := context.WithTimeout(ctx, 10*time.Second)
			err := conn.Write(writeCtx, websocket.MessageText, frame)
			writeCancel()
			if err != nil {
				log.Debug("write failed; closing", "err", err)
				return
			}

		case <-ticker.C:
			pingCtx, pingCancel := context.WithTimeout(ctx, 10*time.Second)
			err := conn.Ping(pingCtx)
			pingCancel()
			if err != nil {
				log.Debug("ping failed; peer is gone", "err", err)
				return
			}
		}
	}
}

// readLoop consumes frames until the peer goes away.
func (h *Handler) readLoop(ctx context.Context, conn *websocket.Conn, c *hub.Client, log *slog.Logger) {
	for {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			status := websocket.CloseStatus(err)
			if status == websocket.StatusNormalClosure || status == websocket.StatusGoingAway {
				log.Debug("peer closed", "status", int(status))
			} else {
				log.Debug("read ended", "err", err)
			}
			return
		}

		// TEXT ONLY. socket-contract.md §1: one JSON object per text frame, no
		// binary frames, no newline-delimited streams. A binary frame is either a
		// client that has not read the contract or one probing for a parser, and
		// both get the same answer.
		if typ != websocket.MessageText {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeBadFrame,
				"binary frames are not part of this contract", "", false))
			continue
		}

		var env contract.Envelope
		if err := json.Unmarshal(data, &env); err != nil {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeBadFrame,
				"frame is not a JSON envelope", "", false))
			continue
		}

		// UNKNOWN VERSION ⇒ CLOSE 1002, per socket-contract.md §1 rule 2. Not an
		// error frame: a receiver that does not implement the version cannot
		// safely interpret ANY of the peer's frames, including whether it
		// understood the error. A v2 payload parsed as v1 is the exact bug the
		// version field exists to prevent.
		if env.V != contract.ContractVersion {
			log.Info("closing: unsupported contract version",
				"got", env.V, "want", contract.ContractVersion)
			c.Kill(int(websocket.StatusProtocolError),
				fmt.Sprintf("unsupported contract version %d", env.V))
			return
		}

		h.route(ctx, c, env, log)
	}
}

// route dispatches one validated envelope.
func (h *Handler) route(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	// RULE 1: an unknown name is answered, never routed. The hub fans frames out
	// to a room BY NAME, so forwarding a name it does not recognise would let any
	// client invent an event and have every peer in the room receive it.
	if !contract.IsClientEvent(env.Event) {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeUnknownEvent,
			"unknown event", env.Event, false))
		return
	}

	switch env.Event {
	case contract.ClientWorkspaceJoin:
		h.handleJoin(ctx, c, env, log)
	case contract.ClientWorkspaceLeave:
		h.handleLeave(ctx, c, env)
	case contract.ClientPresenceList:
		h.handlePresenceList(ctx, c, env)
	case contract.ClientCursorUpdate, contract.ClientSelectionUpdate, contract.ClientTypingUpdate:
		h.handleCollab(ctx, c, env)
	case contract.ClientVoiceJoin, contract.ClientVoiceLeave,
		contract.ClientVoiceOffer, contract.ClientVoiceAnswer, contract.ClientVoiceIce,
		contract.ClientVoiceMute, contract.ClientVoiceParticipants:
		h.handleVoice(ctx, c, env, log)
	case contract.ClientFileOpen, contract.ClientFileClose,
		contract.ClientFileLock, contract.ClientFileUnlock:
		h.handleLockEvent(ctx, c, env, log)
	case contract.ClientFileTree, contract.ClientFileRead:
		h.handleFileEvent(ctx, c, env, log)
	case contract.ClientFileWrite, contract.ClientFileCreate,
		contract.ClientFileRename, contract.ClientFileDelete:
		h.handleFileWrite(ctx, c, env, log)
	case contract.ClientFileChange:
		h.handleFileChange(ctx, c, env, log)
	case contract.ClientFileSearch:
		h.handleSearch(ctx, c, env, log)
	case contract.ClientNotepadUpdate:
		h.handleNotepad(ctx, c, env, log)
	case contract.ClientTerminalCreate, contract.ClientTerminalInput,
		contract.ClientTerminalResize, contract.ClientTerminalKill:
		h.handleTerminal(ctx, c, env, log)
	case contract.ClientWorkspaceStop, contract.ClientWorkspaceResume,
		contract.ClientWorkspaceStatus:
		h.handleLifecycle(ctx, c, env, log)
	case contract.ClientAssistRequest, contract.ClientAssistCancel:
		h.handleAssist(ctx, c, env, log)
	case contract.ClientVcsStatus, contract.ClientVcsDiff,
		contract.ClientVcsStage, contract.ClientVcsUnstage, contract.ClientVcsCommit,
		contract.ClientVcsBranches, contract.ClientVcsCheckout, contract.ClientVcsPush:
		h.handleVCS(ctx, c, env, log)
	default:
		// Every remaining client event needs something this milestone does not
		// have: a filesystem, a pty, a container. Answering `not_implemented`
		// with `retryable:false` is the honest reply — the alternative, silence,
		// is indistinguishable to a client from a dropped frame and turns into a
		// retry loop.
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"this event is not served yet", env.Event, false))
	}
}

type workspaceRef struct {
	WorkspaceID string `json:"workspaceId"`
}

func (h *Handler) handleJoin(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	var p workspaceRef
	if err := json.Unmarshal(env.Payload, &p); err != nil || p.WorkspaceID == "" {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
			"workspaceId is required", env.Event, false))
		return
	}

	allowed, err := h.Dir.CanAccessWorkspace(ctx, p.WorkspaceID, c.UserID)
	if err != nil {
		log.Error("membership check failed", "err", err, "workspace_id", p.WorkspaceID)
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInternal,
			"could not resolve workspace access", env.Event, true))
		return
	}
	if !allowed {
		// 404-SHAPED, NOT 403. A non-member is told the workspace was not found,
		// exactly as the REST routes do (services/team/membership.ts): whether a
		// workspace exists is not something a caller without access learns by
		// probing ids. And the client is NOT added to the room — the check is the
		// gate, not a label on a membership that already happened.
		log.Info("join denied", "workspace_id", p.WorkspaceID)
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotFound,
			"workspace not found", env.Event, false))
		return
	}

	state, err := h.Dir.WorkspaceState(ctx, p.WorkspaceID)
	if err != nil {
		// Degraded, not fatal: the roster and the fan-out are what the client
		// came for, and refusing the join because the container's status could
		// not be read would make a Postgres blip look like a permissions failure.
		log.Warn("workspace state unavailable", "err", err, "workspace_id", p.WorkspaceID)
		state = hub.StateUnassigned
	}

	res := h.Hub.Join(ctx, c, p.WorkspaceID)

	// THE ROSTER GOES TO THE JOINER, WITH THE JOIN. The original
	// `joined-project` carried the room name and nothing else, so a client that
	// had just joined did not know who else was there and found out only when a
	// peer next moved a cursor. `presence` here is the whole room including the
	// joiner, resolved inside Join under the hub's lock, so it cannot miss a
	// peer that arrived in the same instant.
	h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerWorkspaceJoined, hub.WorkspaceJoined{
		WorkspaceID:  p.WorkspaceID,
		ConnectionID: c.ID,
		You:          hub.ActorRef{UserID: c.UserID, Username: c.Username},
		Presence:     res.Presence,
		Locks:        h.lockSnapshot(ctx, p.WorkspaceID, log),
		Notepad:      h.notepadSnapshot(ctx, p.WorkspaceID, log),
		State:        state,
	}))

	log.Info("joined", "workspace_id", p.WorkspaceID, "participants", len(res.Presence), "state", state)

	if h.Heartbeat != nil {
		// Detached: the beat is an HTTP round trip to the API and the client is
		// waiting for none of it.
		beatCtx, beatCancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		go func() {
			defer beatCancel()
			h.Heartbeat(beatCtx, p.WorkspaceID, c.UserID)
		}()
	}

	// AFTER the join frame, never before it. `workspace:joined` carries the
	// state the client renders its first screen from, and a `workspace:status`
	// that overtook it would be a transition out of a state the client had not
	// been told it was in.
	h.maybeResumeOnJoin(ctx, c, p.WorkspaceID, state, log)
}

func (h *Handler) handleLeave(ctx context.Context, c *hub.Client, env contract.Envelope) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined,
			"not in a workspace", env.Event, false))
		return
	}
	// Everything scoped to the ROOM goes with it, exactly as on a dropped
	// connection: a socket that stays open in no workspace must not leave a
	// typing indicator or a live terminal behind it. The socket itself survives
	// and may join somewhere else.
	h.Collab.Disconnect(ctx, actorOf(c))
	if h.Terminals != nil {
		h.Terminals.CloseConnection(c.ID)
	}
	// An assist request names the WORKSPACE it is about and the API
	// membership-checks it, so a socket that has left the room has no business
	// still generating against it.
	if h.Assist != nil {
		h.Assist.CloseConnection(c.ID)
	}
	// A buffer belongs to a room, not to a socket: a connection that has left
	// the workspace has no business keeping its files in this hub's memory, and
	// its unsaved bytes belong on disk now rather than whenever somebody
	// happens to open the file next.
	if h.Docs != nil {
		h.Docs.CloseConnection(ctx, c.ID)
	}
	h.Hub.Leave(ctx, c, hub.ReasonLeft)
	h.releaseNotepad(ctx, workspaceID, true)
	h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerWorkspaceLeft, hub.WorkspaceLeft{
		WorkspaceID: workspaceID,
		Reason:      hub.ReasonLeft,
	}))
}

// releaseNotepad flushes and forgets a workspace's notepad once the last member
// of the room has gone.
func (h *Handler) releaseNotepad(ctx context.Context, workspaceID string, wasJoined bool) {
	if !wasJoined || h.Notes == nil || workspaceID == "" {
		return
	}
	if len(h.Hub.Participants(workspaceID)) > 0 {
		return
	}
	h.Notes.Release(ctx, workspaceID)
}

func (h *Handler) handlePresenceList(ctx context.Context, c *hub.Client, env contract.Envelope) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined,
			"not in a workspace", env.Event, false))
		return
	}
	// The payload's workspaceId is deliberately IGNORED in favour of the room
	// this connection is actually in. Trusting it would be an authorization
	// bypass: a member of workspace A could ask for workspace B's roster.
	h.Hub.SendTo(ctx, c, hub.MustFrame(contract.ServerPresenceList, hub.PresenceList{
		WorkspaceID: workspaceID,
		Presence:    h.Hub.Participants(workspaceID),
	}))
}

// tokenFrom pulls the access token off the upgrade request.
//
// Order: the subprotocol first, then the query parameter. The subprotocol is
// the form a client chose deliberately (it is more work), and a client that
// sends both should not have the leakier one win.
func tokenFrom(r *http.Request) string {
	// `Sec-WebSocket-Protocol: bearer, <token>` — comma-separated, per RFC 6455.
	// Go splits repeated headers, so join then split rather than reading [0].
	for _, header := range r.Header.Values("Sec-WebSocket-Protocol") {
		parts := strings.Split(header, ",")
		for i, p := range parts {
			if strings.EqualFold(strings.TrimSpace(p), Subprotocol) && i+1 < len(parts) {
				if tok := strings.TrimSpace(parts[i+1]); tok != "" {
					return tok
				}
			}
		}
	}
	return strings.TrimSpace(r.URL.Query().Get("token"))
}

// newConnectionID mints the contract's `connectionId`: a uuid v4, without
// pulling in a uuid dependency for sixteen bytes of formatting.
func newConnectionID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40 // version 4
	b[8] = (b[8] & 0x3f) | 0x80 // variant 10
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

// ErrNoDirectory is returned by Validate for a handler that cannot answer a
// join. Checked at boot rather than discovered on the first connection.
var ErrNoDirectory = errors.New("ws: handler has no directory")

// Validate reports a handler that is missing a collaborator it cannot work
// without. Called from main before listening.
func (h *Handler) Validate() error {
	switch {
	case h.Hub == nil:
		return errors.New("ws: handler has no hub")
	case h.Verifier == nil:
		return errors.New("ws: handler has no verifier")
	case h.Dir == nil:
		return ErrNoDirectory
	case h.Collab == nil:
		return errors.New("ws: handler has no collaboration relay")
	}
	return nil
}
