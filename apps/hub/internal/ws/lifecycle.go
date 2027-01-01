package ws

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/engine"
	"vessel/apps/hub/internal/hub"
)

// Engine is internal/engine's Client, as an interface — same reason as
// Directory, LockManager and FileService: the dispatch rules in this file are
// this package's, and pinning them to an HTTP client would mean they could only
// be exercised where an API is running.
type Engine interface {
	Status(ctx context.Context, workspaceID, actingUserID string) (engine.Status, error)
	Stop(ctx context.Context, workspaceID, actingUserID string) (engine.StopResult, error)
	Resume(ctx context.Context, workspaceID, actingUserID string) (engine.ResumeResult, error)
}

// lifecycleOpTimeout is the OUTER bound on one detached lifecycle command. The
// real deadlines are internal/engine's per-call ones (5 s for a status read,
// 30 s for a wake); this exists so a goroutine cannot outlive the process's
// interest in it.
const lifecycleOpTimeout = 90 * time.Second

// handleLifecycle serves workspace:stop, workspace:resume and workspace:status.
//
// ALL THREE RUN DETACHED. Every one is an HTTP round trip to the API, a resume
// takes ~3 s, and a client that stopped reading its own frames for that long
// would look to everybody else in the room like a stalled socket.
//
// THE RESULT GOES TO THE ROOM, NOT TO THE CALLER. A workspace is shared: when
// one collaborator stops the container, everybody else's terminals die and
// their next file read fails, and finding that out from the failure is how
// the original UI ended up showing four people four different container states.
// REFUSALS are the other way round — a 404 tells the caller they are not a
// member, and broadcasting that would tell the room who had tried.
func (h *Handler) handleLifecycle(ctx context.Context, c *hub.Client, env contract.Envelope, log *slog.Logger) {
	workspaceID, joined := h.Hub.WorkspaceOf(c.ID)
	if !joined {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotJoined, "not in a workspace", env.Event, false))
		return
	}
	if h.Engine == nil {
		h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeNotImplemented,
			"workspace lifecycle commands are not configured on this hub", env.Event, false))
		return
	}

	// The payload's `workspaceId` is deliberately IGNORED in favour of the room
	// this connection is actually in — the same rule as presence:list, and for
	// the same reason: trusting it would let a member of workspace A stop
	// workspace B, and the API would authorise it if they happened to be a
	// member of both.
	var in struct {
		Hibernate *bool `json:"hibernate"`
	}
	if len(env.Payload) > 0 {
		if err := json.Unmarshal(env.Payload, &in); err != nil {
			h.Hub.SendTo(ctx, c, hub.ErrorFrame(hub.CodeInvalidPayload,
				"payload is not an object", env.Event, false))
			return
		}
	}

	actor := hub.ActorRef{UserID: c.UserID, Username: c.Username}

	switch env.Event {
	case contract.ClientWorkspaceStatus:
		go h.detachedLifecycle(ctx, c, env.Event, workspaceID, log, func(opCtx context.Context) error {
			st, err := h.Engine.Status(opCtx, workspaceID, c.UserID)
			if err != nil {
				return err
			}
			h.Hub.Broadcast(opCtx, workspaceID, statusFrame(workspaceID,
				hub.StateForContainerStatus(st.Status), st.PreviewURL, &actor), "")
			return nil
		})

	case contract.ClientWorkspaceStop:
		// `hibernate:false` IS REFUSED, not quietly reinterpreted. The contract
		// carries the flag from the earlier `stop-container {pause}`, but the
		// internal API has no teardown: T046 made stop keep the container and
		// its filesystem for everybody, so the only thing this hub can do is the
		// hibernate. Doing it anyway and reporting success would be answering a
		// different question than the one that was asked.
		if in.Hibernate != nil && !*in.Hibernate {
			h.Hub.SendTo(ctx, c, workspaceErrorFrame(workspaceID, hub.CodeNotImplemented,
				"this hub can only hibernate a workspace; a full teardown is not available over the socket",
				env.Event, false))
			return
		}
		go h.detachedLifecycle(ctx, c, env.Event, workspaceID, log, func(opCtx context.Context) error {
			res, err := h.Engine.Stop(opCtx, workspaceID, c.UserID)
			if err != nil {
				return err
			}
			// The logger is connection-scoped and already carries user_id,
			// username and connection_id — naming the actor again here would
			// emit a duplicate key in the JSON line.
			log.Info("workspace stopped",
				"workspace_id", workspaceID,
				"status", res.Status, "stopped_in_ms", res.StoppedInMs)
			h.Hub.Broadcast(opCtx, workspaceID, statusFrame(workspaceID,
				hub.StateForContainerStatus(res.Status), "", &actor), "")
			return nil
		})

	case contract.ClientWorkspaceResume:
		h.startResume(ctx, c, workspaceID, env.Event, actor, log)
	}
}

// startResume runs a resume, or joins one that is already running.
//
// DEDUPED PER WORKSPACE, across every connection on this replica. Three people
// opening a hibernated workspace in the same second is the NORMAL case — it is
// what happens when a team starts work — and three concurrent wakes of one
// container is at best two wasted calls and at worst a race the sandbox service
// has to arbitrate. The second and third callers are told the current state
// instead, and then receive the same room broadcasts the first one causes.
func (h *Handler) startResume(ctx context.Context, c *hub.Client, workspaceID, causingEvent string,
	actor hub.ActorRef, log *slog.Logger) {

	started, state := h.resumes.begin(workspaceID)
	if !started {
		// Already waking. Tell THIS caller where it is — a client that joined
		// after the announcing broadcast would otherwise sit on a stale state
		// until the transition completes.
		h.Hub.SendTo(ctx, c, statusFrame(workspaceID, state, "", nil))
		return
	}

	// Announce the transition BEFORE the call, not after it. The wake takes
	// ~3 seconds; a room that is told nothing for three seconds is a room where
	// everybody presses the button again.
	h.Hub.Broadcast(ctx, workspaceID, statusFrame(workspaceID, hub.StateStarting, "", &actor), "")

	go func() {
		defer h.resumes.end(workspaceID)
		opCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), lifecycleOpTimeout)
		defer cancel()

		res, err := h.Engine.Resume(opCtx, workspaceID, c.UserID)
		if err != nil {
			// The room was told `starting`; leaving it there would be a lie that
			// never resolves. Correct it with whatever the truth turns out to
			// be — and tell the CALLER why, since only they asked.
			h.lifecycleFailure(opCtx, c, causingEvent, workspaceID, err, log)
			h.announceCurrent(opCtx, workspaceID, log)
			return
		}
		log.Info("workspace resumed",
			"workspace_id", workspaceID, "status", res.Status,
			"already_running", res.AlreadyRunning, "wake_ms", res.WakeMs)

		state := hub.StateForContainerStatus(res.Status)
		h.resumes.note(workspaceID, state)
		h.Hub.Broadcast(opCtx, workspaceID, statusFrame(workspaceID, state, res.PreviewURL, &actor), "")

		// Resume is launch-and-return and comes back with the container already
		// up, so the poll below is a BACKSTOP for the case where it does not — a
		// slow unpack, a `provisioning` row, a sandbox service that answered
		// before the container settled. It broadcasts only on a CHANGE, so the
		// normal path (already `running`) sends nothing more.
		h.pollUntilSettled(opCtx, workspaceID, state, log)
	}()
}

// pollUntilSettled watches a workspace through its transition and announces
// each state CHANGE to the room.
func (h *Handler) pollUntilSettled(ctx context.Context, workspaceID, state string, log *slog.Logger) {
	if state == hub.StateRunning || state == hub.StateError {
		return
	}
	interval := h.ResumePollInterval
	if interval <= 0 {
		interval = time.Second
	}
	bound := h.ResumePollBound
	if bound <= 0 {
		bound = 30 * time.Second
	}

	deadline := time.Now().Add(bound)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		actor := h.anyMember(workspaceID)
		if actor == "" {
			// The room emptied mid-transition. The API membership-checks every
			// call, so there is no authority left to read the status under —
			// and nobody left to tell.
			return
		}
		st, err := h.Engine.Status(ctx, workspaceID, actor)
		if err != nil {
			log.Warn("resume poll failed", "err", err, "workspace_id", workspaceID)
			return
		}
		next := hub.StateForContainerStatus(st.Status)
		if next == state {
			continue
		}
		state = next
		h.resumes.note(workspaceID, state)
		h.Hub.Broadcast(ctx, workspaceID, statusFrame(workspaceID, state, st.PreviewURL, nil), "")
		if state == hub.StateRunning || state == hub.StateError {
			return
		}
	}
	log.Warn("workspace did not settle within the resume poll bound",
		"workspace_id", workspaceID, "last_state", state, "bound", bound.String())
}

// anyMember picks whose authority a background read is made under.
//
// A poll outlives the request that started it — the joiner who triggered the
// resume may have disconnected two seconds later — so it uses whoever is in the
// room NOW, and gives up when nobody is. Any of them will do: they all passed
// the same membership check to get in.
func (h *Handler) anyMember(workspaceID string) string {
	for _, p := range h.Hub.Participants(workspaceID) {
		return p.UserID
	}
	return ""
}

// announceCurrent reads the truth and broadcasts it, for use after something
// went wrong and the room is holding a state that will never resolve on its own.
func (h *Handler) announceCurrent(ctx context.Context, workspaceID string, log *slog.Logger) {
	actor := h.anyMember(workspaceID)
	if actor == "" {
		return
	}
	st, err := h.Engine.Status(ctx, workspaceID, actor)
	if err != nil {
		log.Warn("could not re-read workspace status after a failed resume",
			"err", err, "workspace_id", workspaceID)
		// The room's last word was `starting`. `error` is the honest correction:
		// a client showing a spinner forever is worse than one showing a failure
		// it can retry from.
		h.Hub.Broadcast(ctx, workspaceID, statusFrame(workspaceID, hub.StateError, "", nil), "")
		return
	}
	h.Hub.Broadcast(ctx, workspaceID, statusFrame(workspaceID,
		hub.StateForContainerStatus(st.Status), st.PreviewURL, nil), "")
}

// maybeResumeOnJoin wakes a hibernated workspace the moment somebody opens it.
//
// THE JOIN IS THE SIGNAL. Opening a workspace is an unambiguous statement that
// somebody wants to use it, and the alternative — an editor over a container
// that is not running, with a "resume" button somewhere — is a screen where
// every file read and every terminal fails until the user finds the button.
// The original design had exactly that, with `start-container` as a manual event.
//
// ONLY FROM `hibernated`. `unassigned` is a workspace that has never had a
// container (there is nothing to wake), `stopped` here is a real teardown, and
// `error` is a container that failed to start — auto-retrying that on every join
// would be a loop nobody asked for.
func (h *Handler) maybeResumeOnJoin(ctx context.Context, c *hub.Client, workspaceID, state string, log *slog.Logger) {
	if !h.ResumeOnJoin || h.Engine == nil || state != hub.StateHibernated {
		return
	}
	log.Info("workspace is hibernated; resuming on join",
		"workspace_id", workspaceID)
	h.startResume(ctx, c, workspaceID, contract.ClientWorkspaceJoin,
		hub.ActorRef{UserID: c.UserID, Username: c.Username}, log)
}

// detachedLifecycle runs one lifecycle command off the read loop.
func (h *Handler) detachedLifecycle(ctx context.Context, c *hub.Client, event, workspaceID string,
	log *slog.Logger, op func(context.Context) error) {

	opCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), lifecycleOpTimeout)
	defer cancel()
	if err := op(opCtx); err != nil {
		h.lifecycleFailure(opCtx, c, event, workspaceID, err, log)
	}
}

// lifecycleFailure reports a refusal to the CALLER ONLY.
//
// On `workspace:error` rather than the generic `error`, because it is the event
// the contract added for exactly this (`container-error` → `workspace:error`)
// and it carries the workspace id, which the generic one does not — a client
// with two workspaces open in two tabs needs to know which one refused.
func (h *Handler) lifecycleFailure(ctx context.Context, c *hub.Client, event, workspaceID string,
	err error, log *slog.Logger) {

	code, message, retryable := classifyLifecycle(err)
	if code == hub.CodeInternal {
		log.Error("workspace lifecycle command failed",
			"err", err, "event", event, "workspace_id", workspaceID)
	} else {
		log.Info("workspace lifecycle command refused",
			"code", code, "event", event, "workspace_id", workspaceID)
	}
	h.Hub.SendTo(ctx, c, workspaceErrorFrame(workspaceID, code, message, event, retryable))
}

func classifyLifecycle(err error) (code, message string, retryable bool) {
	switch {
	case errors.Is(err, engine.ErrNotFound):
		// 404-SHAPED, NOT 403 — the same answer the join gives, and for the same
		// reason: whether a workspace exists is not something a non-member
		// learns by probing ids.
		return hub.CodeNotFound, "workspace not found", false
	case errors.Is(err, engine.ErrNotConfigured), errors.Is(err, engine.ErrUnauthorized):
		// A DEPLOYMENT fault. The client is told the feature is unavailable and
		// not why: the why is a secret that does not match, and naming it to a
		// browser is free reconnaissance. internal/engine logs it loudly.
		return hub.CodeNotImplemented,
			"workspace lifecycle commands are not available on this deployment", false
	case errors.Is(err, engine.ErrUnreachable), errors.Is(err, context.DeadlineExceeded):
		return hub.CodeInternal, "the workspace service did not answer", true
	default:
		// The underlying text carries the API's URL and container ids. Logged,
		// not sent.
		return hub.CodeInternal, "the workspace command failed", true
	}
}

// statusFrame builds `workspace:status`.
//
// `state` is already the contract's WorkspaceState — callers map the API's raw
// `project_containers.status` through hub.StateForContainerStatus, which is the
// ONE translation in this codebase and is shared with the join payload's own
// `state` field. Two mappings would eventually disagree about `stopped`, which
// is the exact confusion that let the original UI offer "resume" on a workspace that
// no longer existed.
func statusFrame(workspaceID, state, previewURL string, actedBy *hub.ActorRef) []byte {
	// previewUrl is `string | null` and REQUIRED by the contract, so an absent
	// one is an explicit null rather than a missing key: a client reading
	// `payload.previewUrl` must not have to distinguish the two.
	var preview *string
	if previewURL != "" {
		preview = &previewURL
	}
	return hub.MustFrame(contract.ServerWorkspaceStatus, hub.WorkspaceStatus{
		WorkspaceID: workspaceID,
		State:       state,
		PreviewURL:  preview,
		UpdatedAt:   time.Now().UnixMilli(),
		ActedBy:     actedBy,
	})
}

// workspaceErrorFrame builds `workspace:error`.
func workspaceErrorFrame(workspaceID, code, message, event string, retryable bool) []byte {
	return hub.MustFrame(contract.ServerWorkspaceError, hub.WorkspaceError{
		WorkspaceID: workspaceID,
		Code:        code,
		Message:     message,
		Event:       event,
		Retryable:   retryable,
	})
}

// resumeTracker dedupes concurrent resumes of one workspace and remembers the
// last state announced for it, so a caller that arrives mid-transition can be
// told where it is rather than made to wait for the next broadcast.
//
// PER PROCESS, not per cluster. With a second replica two hubs could each start
// a resume for the same workspace; the API's resume is idempotent
// (`alreadyRunning: true`, no second wake), so the cost is one redundant HTTP
// call and a duplicate broadcast, not a double start. A cluster-wide lock is a
// Redis key and belongs with the rest of the multi-replica work that
// `presence:list` is also waiting on.
type resumeTracker struct {
	mu     sync.Mutex
	states map[string]string
}

// begin claims the resume for a workspace. Reports false when one is already
// running, along with the last state announced for it.
func (t *resumeTracker) begin(workspaceID string) (bool, string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.states == nil {
		t.states = map[string]string{}
	}
	if state, running := t.states[workspaceID]; running {
		return false, state
	}
	t.states[workspaceID] = hub.StateStarting
	return true, hub.StateStarting
}

// note records the last state announced, for a caller that arrives late.
func (t *resumeTracker) note(workspaceID, state string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, running := t.states[workspaceID]; running {
		t.states[workspaceID] = state
	}
}

// end releases the workspace, so a later hibernation can be resumed again.
func (t *resumeTracker) end(workspaceID string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.states, workspaceID)
}
