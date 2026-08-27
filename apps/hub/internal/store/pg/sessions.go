package pg

import (
	"context"
	"fmt"
	"time"

	"vessel/apps/hub/internal/hub"
)

// SessionRecorder adapts Store to hub.SessionStore.
//
// It exists so the hub package never has to know what a hub instance id is for
// or which table the rows live in: the hub reports "this connection joined",
// and persistence is a policy applied around it. That is also what makes every
// room and fan-out rule testable with no database at all.
type SessionRecorder struct {
	Store    *Store
	Instance string
}

var _ hub.SessionStore = (*SessionRecorder)(nil)

// OpenSession writes the row for a joining connection.
func (r *SessionRecorder) OpenSession(ctx context.Context, s hub.Session) error {
	return r.Store.OpenSession(ctx, s.WorkspaceID, s.UserID, s.ConnectionID, s.ConnectedAt, r.Instance)
}

// CloseSession removes it.
func (r *SessionRecorder) CloseSession(ctx context.Context, connectionID string) error {
	return r.Store.CloseSession(ctx, connectionID)
}

// ── workspace_sessions ───────────────────────────────────────────────────────

// OpenSession records a connection. Idempotent on connection_id so a reconnect
// that reuses an id (or a retried insert) updates rather than conflicting.
func (s *Store) OpenSession(ctx context.Context, ws, userID, connectionID string, connectedAt time.Time, instance string) error {
	_, err := s.pool.Exec(ctx,
		`INSERT INTO workspace_sessions
		   (workspace_id, user_id, connection_id, connected_at, last_seen_at, hub_instance)
		 VALUES ($1, $2, $3, $4, now(), $5)
		 ON CONFLICT (connection_id) DO UPDATE
		   SET workspace_id = EXCLUDED.workspace_id,
		       user_id      = EXCLUDED.user_id,
		       last_seen_at = now(),
		       hub_instance = EXCLUDED.hub_instance`,
		ws, userID, connectionID, connectedAt, instance)
	return err
}

// CloseSession removes a connection's row.
func (s *Store) CloseSession(ctx context.Context, connectionID string) error {
	_, err := s.pool.Exec(ctx,
		`DELETE FROM workspace_sessions WHERE connection_id = $1`, connectionID)
	return err
}

// TouchSessions re-stamps last_seen_at for this instance's rows, on the same
// tick as the workspace heartbeat. Without it, `last_seen_at` never moves and
// the staleness sweep below would eventually delete rows for connections that
// are very much alive.
func (s *Store) TouchSessions(ctx context.Context, instance string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE workspace_sessions SET last_seen_at = now() WHERE hub_instance = $1`, instance)
	return err
}

// SweepSessions is the boot reconciliation, and it deletes two disjoint sets.
//
//  1. Every row for THIS instance id. A hub that was killed (SIGKILL, an OOM, a
//     laptop lid) never ran its disconnect path, so its rows outlived it. This
//     process is, by definition, the only thing that could own them, and it owns
//     none of them yet.
//  2. Every row from ANY instance whose last_seen_at is older than `staleAfter`.
//     A replica that died and was never replaced under the same id would
//     otherwise leak its rows forever. `staleAfter` must exceed the heartbeat
//     interval by a comfortable margin — a live instance re-stamps every tick,
//     so a threshold near the tick would delete healthy rows on a slow one.
//
// Returns the counts, which are logged: a large number at boot is how an
// operator finds out the previous process died badly.
func (s *Store) SweepSessions(ctx context.Context, instance string, staleAfter time.Duration) (mine, stale int64, err error) {
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM workspace_sessions WHERE hub_instance = $1`, instance)
	if err != nil {
		return 0, 0, err
	}
	mine = tag.RowsAffected()

	tag, err = s.pool.Exec(ctx,
		`DELETE FROM workspace_sessions WHERE last_seen_at < now() - $1::interval`,
		fmt.Sprintf("%d seconds", int64(staleAfter.Seconds())))
	if err != nil {
		return mine, 0, err
	}
	return mine, tag.RowsAffected(), nil
}

// CountSessions is used by tests and by the readiness report.
func (s *Store) CountSessions(ctx context.Context, workspaceID string) (int, error) {
	var n int
	err := s.pool.QueryRow(ctx,
		`SELECT count(*) FROM workspace_sessions WHERE workspace_id = $1`, workspaceID).Scan(&n)
	return n, err
}
