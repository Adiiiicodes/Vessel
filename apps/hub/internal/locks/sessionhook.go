package locks

import (
	"context"
	"log/slog"
	"time"

	"vessel/apps/hub/internal/contract"
	"vessel/apps/hub/internal/hub"
)

// Rooms is the fan-out this package needs and all it needs. *hub.Hub satisfies
// it; an interface so the release path can be exercised without a socket.
type Rooms interface {
	Broadcast(ctx context.Context, workspaceID string, frame []byte, exceptConnID string)
}

// SessionHook releases a connection's locks whenever its session closes.
//
// IT WRAPS hub.SessionStore ON PURPOSE, rather than adding a call to the
// transport's disconnect path. `Hub.Leave` already calls CloseSession for every
// one of the three ways a socket stops being able to hold a lock — an explicit
// `workspace:leave`, a dropped connection, and a slow-consumer eviction — and
// each of those is a separate call site in internal/ws and internal/hub. Hooking
// the ONE thing they all funnel through means a fourth way of leaving, whenever
// somebody adds it, releases locks without anybody remembering to make it.
//
// (The contract makes the same promise in prose: "A dropped connection is a
// `workspace:leave` with reason `disconnected`: every lock the connection held
// is released and `presence:left` is broadcast.")
type SessionHook struct {
	Inner   hub.SessionStore
	Manager *Manager
	Rooms   Rooms
	Log     *slog.Logger
}

var _ hub.SessionStore = (*SessionHook)(nil)

func (s *SessionHook) log() *slog.Logger {
	if s.Log == nil {
		return slog.New(slog.DiscardHandler)
	}
	return s.Log
}

// OpenSession passes straight through: joining a workspace acquires no lock.
func (s *SessionHook) OpenSession(ctx context.Context, sess hub.Session) error {
	return s.Inner.OpenSession(ctx, sess)
}

// CloseSession releases every lock the connection held, announces each one, and
// then closes the session.
//
// LOCKS FIRST, SESSION ROW SECOND. The order is not load-bearing for
// correctness — the locks are deleted outright, not merely made stealable — but
// it is the order that leaves no window in which a lock exists whose holder's
// session has already gone, which is the state the steal rule reads as
// "abandoned". Doing it the other way round would mean a concurrent acquire in
// that window would report a STEAL in the log for a lock that was about to be
// released cleanly.
func (s *SessionHook) CloseSession(ctx context.Context, connectionID string) error {
	if s.Manager != nil {
		released, err := s.Manager.ReleaseConnection(ctx, connectionID)
		if err != nil {
			// Best-effort, like the session row itself: a Postgres blip must not
			// stop a client disconnecting. The cost is a lock that outlives its
			// holder, and that is exactly what the steal rule and the TTL sweep
			// are for — the failure degrades into the case the design already
			// handles.
			s.log().Warn("locks not released on disconnect",
				"err", err, "connection_id", connectionID)
		}
		for _, l := range released {
			s.announce(ctx, l, "disconnected")
		}
	}
	return s.Inner.CloseSession(ctx, connectionID)
}

func (s *SessionHook) announce(ctx context.Context, l Lock, why string) {
	if s.Rooms == nil {
		return
	}
	s.log().Debug("lock released", "reason", why,
		"workspace_id", l.WorkspaceID, "path", l.Path, "connection_id", l.ConnectionID)
	s.Rooms.Broadcast(ctx, l.WorkspaceID, hub.MustFrame(contract.ServerFileUnlocked, hub.FileUnlocked{
		Path:         l.Path,
		UserID:       l.UserID,
		ConnectionID: l.ConnectionID,
	}), "")
}

// DefaultSweepInterval is how often expired locks are collected.
//
// One minute against a ten-minute TTL: the sweep is what turns "stealable" into
// "gone and announced", and a client that is looking at a padlock should not
// have to wait a large fraction of the TTL again to see it disappear. It is a
// single indexed DELETE, so the frequency costs nothing.
const DefaultSweepInterval = time.Minute

// Sweeper deletes expired locks and tells the rooms they are gone.
//
// THE DELETION IS NOT THE POINT — expiry is already honoured lazily, by Acquire
// treating an expired lock as stealable and by List filtering it out. The point
// is the ANNOUNCEMENT. The original design expired locks with a Mongo TTL index, which
// deletes the document with no application code involved and therefore no event:
// a padlock stayed on every open client's screen until something else happened
// to refresh it, and the lock it represented had not existed for an hour.
type Sweeper struct {
	Manager  *Manager
	Rooms    Rooms
	Interval time.Duration
	Log      *slog.Logger
}

// Run sweeps until ctx is done.
func (s *Sweeper) Run(ctx context.Context) {
	if s.Manager == nil {
		return
	}
	interval := s.Interval
	if interval <= 0 {
		interval = DefaultSweepInterval
	}
	log := s.Log
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			sweepCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			gone, err := s.Manager.Sweep(sweepCtx)
			if err != nil {
				log.Warn("lock sweep failed", "err", err)
				cancel()
				continue
			}
			for _, l := range gone {
				log.Info("lock expired",
					"workspace_id", l.WorkspaceID, "path", l.Path,
					"user_id", l.UserID, "username", l.Username,
					"held_for", time.Since(l.AcquiredAt).Round(time.Second).String())
				if s.Rooms != nil {
					s.Rooms.Broadcast(sweepCtx, l.WorkspaceID,
						hub.MustFrame(contract.ServerFileUnlocked, hub.FileUnlocked{
							Path:         l.Path,
							UserID:       l.UserID,
							ConnectionID: l.ConnectionID,
						}), "")
				}
			}
			cancel()
		}
	}
}
