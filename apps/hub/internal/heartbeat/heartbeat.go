// Package heartbeat keeps a workspace's container awake while somebody is
// connected to it.
//
// THE PROBLEM IT SOLVES. A workspace container sleeps on an idle timer whose
// only input used to be PREVIEW TRAFFIC — a request through the preview proxy
// bumping `project_containers.last_active_at`. That is a good signal for a
// preview being watched and a poor one for a workspace being WORKED IN: an
// editor tab with no preview open generates none of it, so a user typing in the
// IDE for twenty minutes looked exactly like an abandoned tab, and the container
// was stopped underneath them. The heartbeat carries the other signal, and this
// is what sends it.
//
// THE CREDENTIAL IS NO LONGER BORROWED. T067 shipped this beating the PUBLIC
// `POST /workspaces/:id/heartbeat` with the bearer token of a user in the room,
// because the hub had no service credential — a stopgap with two real costs: the
// beat died the moment that user's access token expired mid-session (the socket
// survives on the handshake's verification, an HTTP call does not), and the
// API's audit log attributed hub traffic to a person who had not made a request.
// T073a added `/internal/workspaces/:id/heartbeat` and this driver now goes
// there: the hub authenticates as a SERVICE with `x-internal-token` and names
// its actor separately in `x-acting-user-id`.
//
// THE ACTOR IS STILL A CONNECTED USER, and that is not a leftover. The route
// membership-checks whoever is named, deliberately — a heartbeat holds a
// container awake, and an unchecked one is a resource-exhaustion primitive
// against somebody else's account. So the hub names somebody who passed the
// same check to enter the room. What changed is that their expiring bearer
// token is no longer the thing carrying the request.
package heartbeat

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"vessel/apps/hub/internal/engine"
	"vessel/apps/hub/internal/hub"
)

// SessionToucher re-stamps this instance's workspace_sessions rows. Ticking it
// alongside the heartbeat is what keeps the staleness sweep from deleting rows
// for connections that are alive.
type SessionToucher interface {
	TouchSessions(ctx context.Context, instance string) error
}

// Beater is internal/engine's Heartbeat, as an interface — so this driver's
// rules (one beat per room, failures swallowed) can be exercised without an API.
type Beater interface {
	Heartbeat(ctx context.Context, workspaceID, actingUserID string) error
}

// Driver ticks the heartbeat for every occupied room.
type Driver struct {
	Engine   Beater
	Hub      *hub.Hub
	Sessions SessionToucher
	Instance string
	Interval time.Duration
	Log      *slog.Logger
}

// DefaultInterval is ~30 s.
//
// The reaper's window is CONTAINER_INACTIVITY_STOP_MINUTES (15 by default) and
// its tick is 2 minutes, so 30 s gives ~30 chances to land inside a window that
// only needs one. The API throttles the resulting database write to one per
// minute per workspace anyway (`preview:activity:{id}`, shared with the preview
// proxy's far noisier traffic), so beating twice a minute costs one write and
// buys a large margin against a dropped request.
const DefaultInterval = 30 * time.Second

// New builds a Driver with sane defaults.
func New(d Driver) *Driver {
	if d.Interval <= 0 {
		d.Interval = DefaultInterval
	}
	if d.Log == nil {
		d.Log = slog.New(slog.DiscardHandler)
	}
	return &d
}

// Run ticks until ctx is done. Blocking; call it in a goroutine.
func (d *Driver) Run(ctx context.Context) {
	t := time.NewTicker(d.Interval)
	defer t.Stop()
	d.Log.Info("heartbeat driver started",
		"interval", d.Interval.String(), "credential", "internal shared secret")
	for {
		select {
		case <-ctx.Done():
			d.Log.Info("heartbeat driver stopped")
			return
		case <-t.C:
			d.tick(ctx)
		}
	}
}

func (d *Driver) tick(ctx context.Context) {
	if d.Sessions != nil {
		if err := d.Sessions.TouchSessions(ctx, d.Instance); err != nil {
			d.Log.Warn("session touch failed", "err", err, "instance", d.Instance)
		}
	}

	for _, w := range d.Hub.Occupied() {
		// Sequential, not fanned out. The number of rooms one hub holds is
		// small, each call is a sub-millisecond local HTTP round trip, and a
		// burst of concurrent requests every 30 s is a self-inflicted
		// thundering herd against the service this hub depends on.
		d.Beat(ctx, w.WorkspaceID, w.UserID)
	}
}

// Beat sends one heartbeat on behalf of one member of the room.
//
// Errors are logged and swallowed: this is a liveness hint, and the cost of a
// missed one is a fraction of an idle window, while the cost of propagating the
// failure would be tearing down a working socket because a bookkeeping call did
// not land.
func (d *Driver) Beat(ctx context.Context, workspaceID, actingUserID string) {
	if d.Engine == nil || actingUserID == "" {
		return
	}
	err := d.Engine.Heartbeat(ctx, workspaceID, actingUserID)
	switch {
	case err == nil:
		d.Log.Debug("heartbeat ok", "workspace_id", workspaceID, "actor", actingUserID)
	case errors.Is(err, engine.ErrNotFound):
		// The route answers 404 for "no access" as well as "no such workspace"
		// and never distinguishes the two, on purpose. Either way this actor
		// cannot keep this workspace awake, and that is worth a warning rather
		// than a silent no-op: it means the socket's join check and the API's
		// access check disagreed.
		d.Log.Warn("heartbeat rejected: not found or not permitted for this actor",
			"workspace_id", workspaceID, "actor", actingUserID)
	case errors.Is(err, engine.ErrNotConfigured):
		// Every room, every tick, and there is nothing to say beyond what
		// cmd/hubd already said once at boot. Debug, so a hub deliberately run
		// without the secret is not a wall of warnings.
		d.Log.Debug("heartbeat skipped: no internal credential", "workspace_id", workspaceID)
	case errors.Is(err, engine.ErrUnauthorized):
		// Already an ERROR line from internal/engine, carrying the operator
		// instruction. Repeating it here would double every line of a
		// misconfiguration that is already impossible to miss.
		d.Log.Debug("heartbeat rejected: internal credential", "workspace_id", workspaceID)
	default:
		d.Log.Warn("heartbeat failed", "err", err, "workspace_id", workspaceID)
	}
}
