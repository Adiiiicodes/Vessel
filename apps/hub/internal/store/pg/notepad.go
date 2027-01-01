package pg

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// The shared notepad's durable half (T071), on `projects` —
// migrations/0006_workspace_notes.sql.
//
// THIS IS THE ONE PLACE THE HUB WRITES A TABLE IT DOES NOT OWN, and the carve-
// out is narrow enough to state exactly: the hub owns the three columns 0006
// adds (`notes`, `notes_version`, `notes_updated_by`) and touches no other
// column of `projects`. It is on `projects` rather than in a table of the hub's
// own because that is where the value belongs to the reader — a workspace's
// notes are a property of the workspace, the original design kept them on the project row
// for the same reason, and a `workspace_notes` table would make every consumer
// that wants a project and its notes do a join to discover a nullable string.
//
// The API must not write these columns. Nothing there does today; if something
// ever needs to, it needs the version, and the version's authority is the hub.

// LoadNotepad reads a workspace's notes and resolves the last writer's name.
//
// THE NAME IS JOINED, NOT STORED. `notes_updated_by` is a user id, and the
// display name comes from `users` at read time — the same rule internal/locks
// applies to a lock holder, and for the same reason: a handle change would
// otherwise leave a stale label on a live note. The fallback chain is User's,
// so a note and a cursor label name the same person the same way.
//
// A workspace with no notes yet returns ("", 0, "") and no error: version 0 is
// what the first update has to beat, and reporting "no rows" as an error would
// make every fresh workspace's join look like a failure. A workspace id that
// names NO ROW is an error, because that is a real absence.
func (s *Store) LoadNotepad(ctx context.Context, workspaceID string) (content string, version int, updatedBy string, err error) {
	if !looksLikeUUID(workspaceID) {
		return "", 0, "", fmt.Errorf("not a workspace id: %q", workspaceID)
	}
	var u User
	err = s.pool.QueryRow(ctx, `
		SELECT coalesce(p.notes, ''),
		       coalesce(p.notes_version, 0),
		       coalesce(u.id::text, ''),
		       coalesce(u.name, ''),
		       coalesce(u.handle, '')
		  FROM projects p
		  LEFT JOIN users u ON u.id = p.notes_updated_by
		 WHERE p.id = $1`, workspaceID,
	).Scan(&content, &version, &u.ID, &u.Name, &u.Handle)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", 0, "", fmt.Errorf("no such workspace: %s", workspaceID)
	}
	if err != nil {
		return "", 0, "", err
	}
	if u.ID == "" {
		// Never written. An empty label is correct here — there is no author —
		// and is NOT the "nameless ghost" case User.Username guards against,
		// which is a real person with no readable name.
		return content, version, "", nil
	}
	return content, version, u.Username(), nil
}

// SaveNotepad writes a workspace's notes.
//
// THE VERSION GUARD IS IN THE WHERE CLAUSE, not just in the hub's memory. With
// one replica the in-memory version is already the authority and this can never
// fire; with two, both hold their own copy of a workspace's notepad and the
// older one must not be able to write over the newer. It makes the statement
// safe to run in an order nobody promised, which is the only kind of ordering a
// second replica offers.
func (s *Store) SaveNotepad(ctx context.Context, workspaceID, content string, version int, updatedByUserID string) error {
	if !looksLikeUUID(workspaceID) {
		return fmt.Errorf("not a workspace id: %q", workspaceID)
	}
	var author any
	if looksLikeUUID(updatedByUserID) {
		author = updatedByUserID
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE projects
		   SET notes = $2,
		       notes_version = $3,
		       notes_updated_by = $4::uuid
		 WHERE id = $1
		   AND coalesce(notes_version, 0) < $3`,
		workspaceID, content, version, author)
	return err
}
