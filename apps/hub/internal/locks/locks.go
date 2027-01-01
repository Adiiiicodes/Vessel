// Package locks owns the exclusive editing lock on one path in one workspace.
//
// FOUR RULES, and all four come from reading what the original design actually
// did:
//
//  1. ONE LOCK PER USER PER WORKSPACE. Opening a second file MOVES the lock
//     rather than adding one. The original design did this too — it deleted the user's
//     other locks on every `open-file` — but as a repair ("stale lock cleanup")
//     rather than as the rule, so a client could never tell whether it still
//     held the file it opened a minute ago. Here it is the rule, it happens
//     inside the acquire transaction, and every moved lock comes back in
//     Outcome.Released so the room is told.
//
//  2. A LOCK WHOSE HOLDER IS GONE IS STEALABLE. `workspace_sessions` is the
//     record of who is connected (migrations/0004), so a lock whose
//     connection_id has no row there belongs to a socket that no longer exists —
//     a hub that was SIGKILLed, a disconnect whose cleanup did not run. Without
//     this, one crashed process locks a file for everybody, forever. The original
//     design had the same check against its `sessions` collection and it is the one
//     piece of its lock handling that was right.
//
//  3. A LOCK PAST ITS TTL IS STEALABLE. `expires_at`, pushed forward by the
//     holder's own actions. The original design expired locks with a Mongo TTL index,
//     which DELETES the row — so a lock could vanish from under an open editor
//     with no event sent to anyone, and the editor found out by having its next
//     save silently accepted. Here expiry makes a lock stealable, the sweep that
//     removes the row broadcasts `file:unlocked`, and a client always learns.
//
//  4. THE LOSER IS TOLD WHO WON, BY NAME. The denial carries the holder's
//     handle, resolved by joining `users` at read time. The original lock row
//     carried only an id and its frontend rendered "File is locked by
//     507f1f77bcf86cd799439011".
//
// ONE DELIBERATE DEPARTURE FROM THE ORIGINAL DESIGN: a REFUSED open does not cost
// you the lock you already hold. The original design deleted the user's other locks at the top of
// `open-file`, before it had looked at the incumbent, so clicking a file a
// colleague had open silently released the file you were editing. Here the move
// happens only once the acquire has succeeded.
//
// WHY THE SQL LIVES HERE AND NOT IN internal/store/pg. Acquire is ONE
// transaction whose steps — test the incumbent for stealability, move this
// user's other lock, upsert — are meaningless apart: split across two packages,
// half the rule would be in each and neither would read as a rule.
// internal/store/pg keeps the tables the hub READS from other services;
// file_locks is a table the hub owns outright, so it owns the queries too.
package locks

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"vessel/apps/hub/internal/store/pg"
)

// DefaultTTL is how long a lock survives without its holder doing anything.
//
// TEN MINUTES, against the earlier sixty. The number answers one question: how
// long should a file stay locked for a collaborator who walked away without
// closing it? An hour is long enough that the answer in practice was "message
// them and wait" — the lock outlived the reason for it. Ten minutes is long
// enough that reading, thinking and saving does not lose it (every acquire and
// every write pushes it forward), and short enough that somebody who left for
// lunch is not a blocker.
//
// It is the BACKSTOP, not the main mechanism: a lock is also stealable the
// moment its holder's connection is gone, which is the common case and needs no
// TTL at all. The TTL covers the case where the connection AND its
// workspace_sessions row were both lost.
const DefaultTTL = 10 * time.Minute

// Lock is one held lock, with the holder's display name resolved.
//
// Username is NOT a column: it is joined from `users` at read time. A
// denormalised copy would go stale the moment somebody changed their handle,
// and the whole reason this field exists is that the original design stored only the id
// and its UI showed the id.
type Lock struct {
	WorkspaceID  string
	Path         string
	UserID       string
	Username     string
	ConnectionID string
	AcquiredAt   time.Time
	ExpiresAt    time.Time
}

// Outcome is what one Acquire did, in enough detail for the caller to broadcast
// it without asking a second question.
type Outcome struct {
	// Granted is false only when a LIVE lock is held by somebody else.
	Granted bool

	// Lock is the lock now held, when Granted.
	Lock Lock

	// Holder is who blocked it, when not Granted. Never nil in that case.
	Holder *Lock

	// Released is every lock this acquire took away: the caller's own lock on
	// another path (rule 1), and a dead-or-expired lock that was stolen (rules
	// 2 and 3). Each one needs a `file:unlocked` naming the OLD holder, which
	// is why the whole Lock is returned and not just the path.
	Released []Lock

	// Stolen reports that Released contains somebody else's lock. Logged; the
	// contract has no "you stole a lock" event, and the room learns from the
	// `file:unlocked` + `file:opened` pair.
	Stolen bool

	// Refreshed reports that this exact connection already held this exact lock
	// and only its expiry moved. The room does not need telling.
	Refreshed bool
}

// Manager is the lock table.
type Manager struct {
	pool *pgxpool.Pool
	ttl  time.Duration
}

// New builds a Manager. A ttl of zero uses DefaultTTL.
func New(pool *pgxpool.Pool, ttl time.Duration) *Manager {
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	return &Manager{pool: pool, ttl: ttl}
}

// TTL is the configured lock lifetime, for logging at boot.
func (m *Manager) TTL() time.Duration { return m.ttl }

// interval renders the TTL for Postgres. Seconds, because `$n::interval` with a
// Go time.Duration is not something pgx encodes.
func (m *Manager) interval() string { return fmt.Sprintf("%d seconds", int64(m.ttl.Seconds())) }

// Acquire takes the lock on one path, applying all four rules.
//
// THE TRANSACTION, and why it retries. The incumbent row is taken with SELECT …
// FOR UPDATE, which serialises two people opening the same file — but FOR UPDATE
// locks nothing when the row does not exist yet, so two acquirers can both find
// it empty. The insert is therefore ON CONFLICT DO NOTHING: exactly one of them
// affects a row, the other affects none and goes round again, this time finding
// the winner's row and being denied (or granted, if it is the same user).
// The original design hit this identical race and fixed it the same way after
// an audit, but only on `file-edit`, so
// `open-file` kept the read-then-insert version that loses it.
func (m *Manager) Acquire(ctx context.Context, workspaceID, path, userID, username, connectionID string) (Outcome, error) {
	const attempts = 3
	for attempt := 0; attempt < attempts; attempt++ {
		out, retry, err := m.acquireOnce(ctx, workspaceID, path, userID, username, connectionID)
		if err != nil {
			return Outcome{}, err
		}
		if !retry {
			return out, nil
		}
	}
	return Outcome{}, errors.New("locks: contended: could not settle the lock row in 3 attempts")
}

func (m *Manager) acquireOnce(ctx context.Context, workspaceID, path, userID, username, connectionID string) (out Outcome, retry bool, err error) {
	tx, err := m.pool.Begin(ctx)
	if err != nil {
		return Outcome{}, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// ── The incumbent, taken under a row lock ────────────────────────────────
	var (
		holderUser string
		holderConn string
		acquiredAt time.Time
		expiresAt  time.Time
	)
	err = tx.QueryRow(ctx,
		`SELECT user_id::text, connection_id, acquired_at, expires_at
		   FROM file_locks
		  WHERE workspace_id = $1::uuid AND path = $2
		  FOR UPDATE`,
		workspaceID, path).Scan(&holderUser, &holderConn, &acquiredAt, &expiresAt)

	incumbent := true
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		incumbent = false
	case err != nil:
		return Outcome{}, false, err
	}

	if incumbent && holderUser != userID {
		// RULES 2 AND 3 decide whether somebody else's lock matters.
		var expired, holderLive bool
		if sErr := tx.QueryRow(ctx,
			`SELECT $2::timestamptz <= now(),
			        EXISTS (SELECT 1 FROM workspace_sessions s WHERE s.connection_id = $1)`,
			holderConn, expiresAt).Scan(&expired, &holderLive); sErr != nil {
			return Outcome{}, false, sErr
		}

		if !expired && holderLive {
			// DENIED — and the caller keeps whatever lock it already held. Look
			// up the holder's name: naming them is the whole point of the notice.
			name, nErr := lookupUsername(ctx, tx, holderUser)
			if nErr != nil {
				return Outcome{}, false, nErr
			}
			out.Holder = &Lock{
				WorkspaceID:  workspaceID,
				Path:         path,
				UserID:       holderUser,
				Username:     name,
				ConnectionID: holderConn,
				AcquiredAt:   acquiredAt,
				ExpiresAt:    expiresAt,
			}
			return out, false, nil // nothing written; the deferred rollback is the commit
		}

		// Stealable. The loser's lock is reported as released so the room hears
		// it is gone, naming the person who LOST it rather than the one taking it.
		name, nErr := lookupUsername(ctx, tx, holderUser)
		if nErr != nil {
			return Outcome{}, false, nErr
		}
		out.Released = append(out.Released, Lock{
			WorkspaceID:  workspaceID,
			Path:         path,
			UserID:       holderUser,
			Username:     name,
			ConnectionID: holderConn,
			AcquiredAt:   acquiredAt,
			ExpiresAt:    expiresAt,
		})
		out.Stolen = true
	}

	// ── RULE 1: one lock per user per workspace ──────────────────────────────
	//
	// AFTER the decision, never before: a refused open must not cost the caller
	// the file it was already editing. Same transaction as the acquire, so a
	// client can never be observed holding two.
	rows, err := tx.Query(ctx,
		`DELETE FROM file_locks
		  WHERE workspace_id = $1::uuid AND user_id = $2::uuid AND path <> $3
		  RETURNING path, connection_id, acquired_at, expires_at`,
		workspaceID, userID, path)
	if err != nil {
		return Outcome{}, false, err
	}
	for rows.Next() {
		l := Lock{WorkspaceID: workspaceID, UserID: userID, Username: username}
		if scanErr := rows.Scan(&l.Path, &l.ConnectionID, &l.AcquiredAt, &l.ExpiresAt); scanErr != nil {
			rows.Close()
			return Outcome{}, false, scanErr
		}
		out.Released = append(out.Released, l)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return Outcome{}, false, err
	}

	// ── The write ────────────────────────────────────────────────────────────
	if !incumbent {
		// ON CONFLICT DO NOTHING rather than DO UPDATE: if a concurrent
		// transaction inserted between the SELECT and here, the right answer is
		// to go round and evaluate ITS row, not to overwrite it.
		tag, insErr := tx.Exec(ctx,
			`INSERT INTO file_locks
			   (workspace_id, path, user_id, connection_id, acquired_at, expires_at)
			 VALUES ($1::uuid, $2, $3::uuid, $4, now(), now() + $5::interval)
			 ON CONFLICT (workspace_id, path) DO NOTHING`,
			workspaceID, path, userID, connectionID, m.interval())
		if insErr != nil {
			return Outcome{}, false, insErr
		}
		if tag.RowsAffected() == 0 {
			return Outcome{}, true, nil // somebody beat us to it; re-evaluate
		}
	} else if holderUser == userID {
		// Already ours. A re-open from a second tab moves the lock to the new
		// connection — one seat per user, and the newest tab is the one the
		// person is looking at. acquired_at is deliberately NOT reset: it is
		// "held since", which a client displays, and not the TTL's basis.
		out.Refreshed = holderConn == connectionID
		if _, uErr := tx.Exec(ctx,
			`UPDATE file_locks
			    SET connection_id = $3, expires_at = now() + $4::interval
			  WHERE workspace_id = $1::uuid AND path = $2`,
			workspaceID, path, connectionID, m.interval()); uErr != nil {
			return Outcome{}, false, uErr
		}
	} else {
		if _, uErr := tx.Exec(ctx,
			`UPDATE file_locks
			    SET user_id = $3::uuid, connection_id = $4,
			        acquired_at = now(), expires_at = now() + $5::interval
			  WHERE workspace_id = $1::uuid AND path = $2`,
			workspaceID, path, userID, connectionID, m.interval()); uErr != nil {
			return Outcome{}, false, uErr
		}
	}

	// Read the row back rather than reconstructing it from Go's clock: the
	// timestamps a client sees must be the database's, or two hubs on two hosts
	// disagree about when a lock was taken.
	granted := Lock{WorkspaceID: workspaceID, Path: path, UserID: userID, Username: username, ConnectionID: connectionID}
	if err := tx.QueryRow(ctx,
		`SELECT acquired_at, expires_at FROM file_locks WHERE workspace_id = $1::uuid AND path = $2`,
		workspaceID, path).Scan(&granted.AcquiredAt, &granted.ExpiresAt); err != nil {
		return Outcome{}, false, err
	}
	out.Granted = true
	out.Lock = granted
	return out, false, tx.Commit(ctx)
}

// Release drops a lock the caller holds. Reports the released lock, or nil when
// the caller did not hold it.
//
// SCOPED TO THE USER, not the connection: a second tab closing the file releases
// the lock the first tab took, which is the same one-seat-per-user rule Acquire
// enforces. Scoping it by connection_id would leave a lock behind every time a
// user switched tabs — the leak the original `close-file` handler papered over
// with a debug line reading "already released or never acquired".
func (m *Manager) Release(ctx context.Context, workspaceID, path, userID string) (*Lock, error) {
	l := Lock{WorkspaceID: workspaceID, Path: path, UserID: userID}
	err := m.pool.QueryRow(ctx,
		`DELETE FROM file_locks
		  WHERE workspace_id = $1::uuid AND path = $2 AND user_id = $3::uuid
		  RETURNING connection_id, acquired_at, expires_at`,
		workspaceID, path, userID).Scan(&l.ConnectionID, &l.AcquiredAt, &l.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &l, nil
}

// ReleaseConnection drops every lock a connection holds. Called on disconnect,
// on `workspace:leave`, and on an eviction — the three ways a socket stops being
// able to hold anything.
func (m *Manager) ReleaseConnection(ctx context.Context, connectionID string) ([]Lock, error) {
	rows, err := m.pool.Query(ctx,
		`DELETE FROM file_locks WHERE connection_id = $1
		 RETURNING workspace_id::text, path, user_id::text, acquired_at, expires_at`,
		connectionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Lock
	for rows.Next() {
		l := Lock{ConnectionID: connectionID}
		if err := rows.Scan(&l.WorkspaceID, &l.Path, &l.UserID, &l.AcquiredAt, &l.ExpiresAt); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// List is the workspace's live lock set, for `workspace:joined.locks`.
//
// Expired rows are filtered rather than returned-and-flagged: a client rendering
// a padlock on a lock anyone may steal is showing a lie, and the sweep deletes
// the row shortly anyway.
func (m *Manager) List(ctx context.Context, workspaceID string) ([]Lock, error) {
	rows, err := m.pool.Query(ctx,
		`SELECT l.path, l.user_id::text, l.connection_id, l.acquired_at, l.expires_at,
		        COALESCE(u.handle, ''), COALESCE(u.name, '')
		   FROM file_locks l
		   LEFT JOIN users u ON u.id = l.user_id
		  WHERE l.workspace_id = $1::uuid AND l.expires_at > now()
		  ORDER BY l.path`,
		workspaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Lock{}
	for rows.Next() {
		l := Lock{WorkspaceID: workspaceID}
		var handle, name string
		if err := rows.Scan(&l.Path, &l.UserID, &l.ConnectionID, &l.AcquiredAt, &l.ExpiresAt, &handle, &name); err != nil {
			return nil, err
		}
		l.Username = pg.User{ID: l.UserID, Handle: handle, Name: name}.Username()
		out = append(out, l)
	}
	return out, rows.Err()
}

// Holder reports who holds a path, or nil when nobody live does. This is the
// check a WRITE runs (T070): a write to a path somebody else holds is refused
// with their name.
func (m *Manager) Holder(ctx context.Context, workspaceID, path string) (*Lock, error) {
	l := Lock{WorkspaceID: workspaceID, Path: path}
	var handle, name string
	err := m.pool.QueryRow(ctx,
		`SELECT l.user_id::text, l.connection_id, l.acquired_at, l.expires_at,
		        COALESCE(u.handle, ''), COALESCE(u.name, '')
		   FROM file_locks l
		   LEFT JOIN users u ON u.id = l.user_id
		  WHERE l.workspace_id = $1::uuid AND l.path = $2 AND l.expires_at > now()`,
		workspaceID, path).Scan(&l.UserID, &l.ConnectionID, &l.AcquiredAt, &l.ExpiresAt, &handle, &name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	l.Username = pg.User{ID: l.UserID, Handle: handle, Name: name}.Username()
	return &l, nil
}

// Touch pushes a lock's expiry forward. Called when the holder writes to the
// path it holds — the "refreshed on activity" half of the TTL.
func (m *Manager) Touch(ctx context.Context, workspaceID, path, userID string) error {
	_, err := m.pool.Exec(ctx,
		`UPDATE file_locks SET expires_at = now() + $3::interval
		  WHERE workspace_id = $1::uuid AND path = $2 AND user_id = $4::uuid`,
		workspaceID, path, m.interval(), userID)
	return err
}

// Sweep deletes every expired lock and reports what it removed, so the caller
// can broadcast `file:unlocked` for each.
//
// A CTE rather than a plain DELETE … RETURNING, because the broadcast needs the
// holder's NAME and RETURNING cannot join. Delete and join are one statement, so
// a row cannot be removed and then fail to be reported.
func (m *Manager) Sweep(ctx context.Context) ([]Lock, error) {
	rows, err := m.pool.Query(ctx,
		`WITH gone AS (
		     DELETE FROM file_locks WHERE expires_at <= now()
		     RETURNING workspace_id, path, user_id, connection_id, acquired_at, expires_at
		 )
		 SELECT g.workspace_id::text, g.path, g.user_id::text, g.connection_id,
		        g.acquired_at, g.expires_at,
		        COALESCE(u.handle, ''), COALESCE(u.name, '')
		   FROM gone g LEFT JOIN users u ON u.id = g.user_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Lock
	for rows.Next() {
		var l Lock
		var handle, name string
		if err := rows.Scan(&l.WorkspaceID, &l.Path, &l.UserID, &l.ConnectionID,
			&l.AcquiredAt, &l.ExpiresAt, &handle, &name); err != nil {
			return nil, err
		}
		l.Username = pg.User{ID: l.UserID, Handle: handle, Name: name}.Username()
		out = append(out, l)
	}
	return out, rows.Err()
}

// lookupUsername renders a holder's label with the SAME fallback chain every
// other frame uses (handle → name → user-<id[:8]> → "user").
//
// It borrows internal/store/pg's User for that rather than restating the chain,
// because two copies of a fallback chain is exactly how the original design ended up
// broadcasting bare ids from some handlers and ids-plus-username from others.
// A user row that has vanished still yields a label rather than an error: the
// lock is real and somebody has to be named as holding it.
func lookupUsername(ctx context.Context, tx pgx.Tx, userID string) (string, error) {
	var handle, name string
	err := tx.QueryRow(ctx,
		`SELECT COALESCE(handle, ''), COALESCE(name, '') FROM users WHERE id = $1::uuid`,
		userID).Scan(&handle, &name)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	return pg.User{ID: userID, Handle: handle, Name: name}.Username(), nil
}
