// Package heartbeat keeps a workspace's container awake while somebody is
// connected to it.
//
// THE PROBLEM IT SOLVES. A workspace container sleeps on an idle timer whose
// only input used to be PREVIEW TRAFFIC — a request through the preview proxy
// bumping `project_containers.last_active_at`. That is a good signal for a
// preview being watched and a poor one for a workspace being WORKED IN: an
// editor tab with no preview open generates none of it, so a user typing in the
// IDE for twenty minutes looked exactly like an abandoned tab, and the container
// was stopped underneath them. `POST /workspaces/:id/heartbeat` (T047) exists to
// carry the other signal, and this is what sends it.
//
// > [!warning] IT BEATS WITH A CONNECTED USER'S BEARER TOKEN.
// > The endpoint is membership-checked per user — deliberately, because a
// > heartbeat holds a container awake and an unchecked one is a
// > resource-exhaustion primitive against somebody else's account. The hub has
// > no service credential of its own yet, so it reuses the credential of a user
// > who is *already in the room* and therefore already passed the same check to
// > get there. It grants the hub nothing it did not already have.
// >
// > This is a stopgap, and its two costs are real: a beat stops working the
// > moment that user's token expires mid-session (the socket survives on the
// > handshake's verification, the HTTP call does not), and the API's audit log
// > attributes hub traffic to a user. A service-to-service credential —
// > INTERNAL_SHARED_SECRET already exists for exactly this class of hop — is the
// > fix, and it is a separate task because it needs a change on the API side to
// > accept one on this route.
package heartbeat

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"vessel/apps/hub/internal/hub"
)

// SessionToucher re-stamps this instance's workspace_sessions rows. Ticking it
// alongside the heartbeat is what keeps the staleness sweep from deleting rows
// for connections that are alive.
type SessionToucher interface {
	TouchSessions(ctx context.Context, instance string) error
}

// Driver ticks the heartbeat for every occupied room.
type Driver struct {
	BaseURL  string
	Hub      *hub.Hub
	Sessions SessionToucher
	Instance string
	Interval time.Duration
	Client   *http.Client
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
	if d.Client == nil {
		d.Client = &http.Client{Timeout: 10 * time.Second}
	}
	if d.Log == nil {
		d.Log = slog.New(slog.DiscardHandler)
	}
	d.BaseURL = strings.TrimRight(d.BaseURL, "/")
	return &d
}

// Run ticks until ctx is done. Blocking; call it in a goroutine.
func (d *Driver) Run(ctx context.Context) {
	t := time.NewTicker(d.Interval)
	defer t.Stop()
	d.Log.Info("heartbeat driver started",
		"interval", d.Interval.String(), "api_base_url", d.BaseURL)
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

	occupied := d.Hub.Occupied()
	for _, w := range occupied {
		// Sequential, not fanned out. The number of rooms one hub holds is small,
		// each call is a sub-millisecond local HTTP round trip, and a burst of
		// concurrent requests every 30 s is a self-inflicted thundering herd
		// against the service this hub depends on.
		d.Beat(ctx, w.WorkspaceID, w.Token)
	}
}

// Beat sends one heartbeat. Errors are logged and swallowed: this is a liveness
// hint, and the cost of a missed one is a fraction of an idle window, while the
// cost of propagating the failure would be tearing down a working socket
// because a bookkeeping call did not land.
func (d *Driver) Beat(ctx context.Context, workspaceID, token string) {
	if token == "" || d.BaseURL == "" {
		return
	}
	endpoint := fmt.Sprintf("%s/workspaces/%s/heartbeat", d.BaseURL, url.PathEscape(workspaceID))

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		d.Log.Warn("heartbeat request not built", "err", err, "workspace_id", workspaceID)
		return
	}
	req.Header.Set("authorization", "Bearer "+token)
	req.Header.Set("content-length", "0")

	resp, err := d.Client.Do(req)
	if err != nil {
		d.Log.Warn("heartbeat failed", "err", err, "workspace_id", workspaceID)
		return
	}
	defer func() {
		// Drain before close or the connection cannot be reused, and a driver
		// that opens a fresh TCP connection every 30 s per room is a slow leak of
		// ephemeral ports.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()

	switch {
	case resp.StatusCode == http.StatusNoContent:
		d.Log.Debug("heartbeat ok", "workspace_id", workspaceID)
	case resp.StatusCode == http.StatusNotFound:
		// The endpoint answers 404 for "no access" as well as "no such
		// workspace" — it never distinguishes the two, on purpose. Either way
		// this token cannot keep this workspace awake, and that is worth a
		// warning rather than a silent no-op, because it means the socket's join
		// check and the API's access check disagreed.
		d.Log.Warn("heartbeat rejected: not found or not permitted for this token",
			"workspace_id", workspaceID, "status", resp.StatusCode)
	case resp.StatusCode == http.StatusUnauthorized:
		d.Log.Warn("heartbeat rejected: token no longer accepted (expired mid-session?)",
			"workspace_id", workspaceID, "status", resp.StatusCode)
	default:
		d.Log.Warn("heartbeat unexpected status",
			"workspace_id", workspaceID, "status", resp.StatusCode)
	}
}
