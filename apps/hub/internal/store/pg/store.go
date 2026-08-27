// Package pg is the hub's Postgres access layer.
//
// It reads tables the TypeScript API owns (`projects`, `users`,
// `project_containers`) and owns exactly one of its own
// (`workspace_sessions`, migrations/0004_hub_sessions.sql). Nothing here writes
// to a table another service owns: the hub is a transport, and a transport that
// mutates domain rows is a second source of truth for them.
package pg

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Store is the Postgres half of the hub's datastore.
type Store struct {
	pool *pgxpool.Pool

	// teamsLanded records whether `team_members` EXISTS, resolved once at boot.
	//
	// migrations/0003_teams.sql is being written by another workstream, and a
	// hub that references a table that is not there yet fails every join with a
	// SQL error rather than an authorisation answer. Resolving it once — rather
	// than guarding every query with a catch, or shipping a version that only
	// works after 0003 lands — keeps the membership rule in ONE place and makes
	// the degraded mode explicit in the boot log.
	teamsLanded bool
}

// New wraps a pool. Call ResolveSchema before serving.
func New(pool *pgxpool.Pool) *Store { return &Store{pool: pool} }

// ResolveSchema detects optional tables. Safe to call before Postgres is
// reachable: an error leaves the hub in owner-only mode, which is the correct
// conservative answer — it can only ever grant LESS access than the full rule.
func (s *Store) ResolveSchema(ctx context.Context) (teamsLanded bool, err error) {
	var present bool
	err = s.pool.QueryRow(ctx,
		`SELECT to_regclass('public.team_members') IS NOT NULL`).Scan(&present)
	if err != nil {
		return false, err
	}
	s.teamsLanded = present
	return present, nil
}

// TeamsLanded reports whether team membership is part of the access rule on
// this database.
func (s *Store) TeamsLanded() bool { return s.teamsLanded }

// CanAccessWorkspace is THE access rule, copied from the TypeScript API's
// `services/team/membership.ts` so the socket and the REST API agree about who
// may open a workspace:
//
//	the owner (`projects.user_id`), OR
//	a member of the team the workspace is attached to
//	(`projects.team_id` → `team_members`).
//
// A project with `team_id IS NULL` resolves through the owner branch alone, so
// the pre-teams behaviour is unchanged.
//
// NOT FOUND AND NOT ALLOWED ARE THE SAME ANSWER. Both return false, and the
// caller reports the same `not_found` to the client. Whether a workspace exists
// is not something a non-member learns by probing ids — the same 404-never-403
// rule the sibling REST routes follow.
func (s *Store) CanAccessWorkspace(ctx context.Context, workspaceID, userID string) (bool, error) {
	// `projects.id` is uuid, so a non-uuid id is a SQL type error, not a false.
	// Rejecting it here keeps a malformed workspace id from reading as an
	// internal failure — and from putting an attacker-supplied string in a
	// database error log.
	if !looksLikeUUID(workspaceID) || !looksLikeUUID(userID) {
		return false, nil
	}

	q := `SELECT 1 FROM projects p WHERE p.id = $1 AND p.user_id = $2`
	if s.teamsLanded {
		q = `SELECT 1 FROM projects p
		      WHERE p.id = $1
		        AND (p.user_id = $2
		             OR (p.team_id IS NOT NULL
		                 AND EXISTS (SELECT 1 FROM team_members tm
		                              WHERE tm.team_id = p.team_id AND tm.user_id = $2)))`
	}

	var one int
	err := s.pool.QueryRow(ctx, q, workspaceID, userID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// User is the display identity a Presence entry carries.
type User struct {
	ID     string
	Name   string
	Handle string
}

// Username is what goes on the wire as `Presence.username`.
//
// HANDLE, not name. The contract calls the field `username` and marks it
// display-only, and `users.handle` is the unique, stable, url-safe one of the
// two — `name` is free text, is not unique, and two collaborators called "Alex"
// render as one person in a cursor label. Falls back to the name, then to a
// truncated id, because a presence entry with an EMPTY label renders as a
// nameless ghost cursor and is worse than an ugly one.
func (u User) Username() string {
	if h := strings.TrimSpace(u.Handle); h != "" {
		return h
	}
	if n := strings.TrimSpace(u.Name); n != "" {
		return n
	}
	if len(u.ID) >= 8 {
		return "user-" + u.ID[:8]
	}
	return "user"
}

// LookupUser reads the row a Presence entry is built from.
//
// This is the fix for the other half of the defect: v1
// broadcast presence as bare ids in some handlers and as ids-plus-username in
// others, depending on which handler had the socket's session data to hand, so
// the frontend rendered "undefined is typing" whenever the unlucky path ran.
// One lookup, at join, and every frame this connection produces carries the
// same name.
func (s *Store) LookupUser(ctx context.Context, userID string) (User, error) {
	if !looksLikeUUID(userID) {
		return User{}, fmt.Errorf("not a user id: %q", userID)
	}
	var u User
	err := s.pool.QueryRow(ctx,
		`SELECT id::text, name, handle FROM users WHERE id = $1`, userID,
	).Scan(&u.ID, &u.Name, &u.Handle)
	if err != nil {
		return User{}, err
	}
	return u, nil
}

// Username is LookupUser reduced to the one field a presence entry carries.
//
// An error here means the token verified but names nobody — a deleted account
// whose access token has not expired yet. The caller treats that as a rejected
// connection, not an internal failure.
func (s *Store) Username(ctx context.Context, userID string) (string, error) {
	u, err := s.LookupUser(ctx, userID)
	if err != nil {
		return "", err
	}
	return u.Username(), nil
}

// WorkspaceState maps `project_containers.status` onto the contract's
// `WorkspaceState` union, which is what `workspace:joined.state` carries.
//
// The mapping is not one-to-one and the two collapses are deliberate:
//
//   - `provisioning` and `resuming` are both `starting`. The distinction is
//     "was there a container before", which is history, not state; the client's
//     question is "can I use it yet".
//   - `stopped` is `hibernated`, not `stopped`. A stopped container in this
//     system is resumable with its filesystem intact, which is exactly what the
//     contract's `hibernated` means; `stopped` there is a real teardown. Getting
//     this backwards is what let codex's UI offer "resume" on a workspace that
//     no longer existed.
//
// No row at all is `unassigned`: the workspace is real but has never had a
// container. That is a normal state, not an error.
func (s *Store) WorkspaceState(ctx context.Context, workspaceID string) (string, error) {
	if !looksLikeUUID(workspaceID) {
		return "unassigned", nil
	}
	var status string
	err := s.pool.QueryRow(ctx,
		`SELECT status FROM project_containers WHERE project_id = $1`, workspaceID,
	).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "unassigned", nil
	}
	if err != nil {
		return "unassigned", err
	}
	switch status {
	case "running":
		return "running", nil
	case "provisioning", "resuming":
		return "starting", nil
	case "stopped":
		return "hibernated", nil
	case "failed":
		return "error", nil
	case "destroyed":
		return "stopped", nil
	default:
		return "unassigned", nil
	}
}

// looksLikeUUID is a shape check, not a validity check.
//
// Its job is to keep a client-supplied string out of a `uuid` bind parameter,
// where a bad one is a 22P02 error rather than a false — which the caller would
// have to report as an internal failure and which puts the attacker's string in
// the database log. Postgres does the real parsing.
func looksLikeUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i, r := range s {
		switch i {
		case 8, 13, 18, 23:
			if r != '-' {
				return false
			}
		default:
			isHex := (r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F')
			if !isHex {
				return false
			}
		}
	}
	return true
}
