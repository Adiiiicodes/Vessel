package vcs

import (
	"context"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
)

// WHO A COMMIT IS BY, AND WHY IT IS NOT `hub.Client`.
//
// The connection already carries `UserID` and `Username`, and `Username` is
// `users.handle` — unique, stable, url-safe (store/pg/store.go). That is half a
// git identity. The other half is an email address, git REQUIRES one, and the
// socket layer has never had a reason to hold it.
//
// The alternative was to fabricate one — `<handle>@vessel.local` — and it was
// rejected, because a fabricated address is worse than an obviously-fake one:
// it has the shape of a real mailbox, it lands in `git log` and in a GitHub
// commit list where it renders as an unknown contributor, and nobody reading
// the history later can tell it apart from an address the person actually gave.
// The DEFAULT is `vessel <agent@vessel.local>`, which is the identity T108's
// staging commit already uses, so a workspace has one fallback author rather
// than two, and `authorSource` goes on the wire so a client can say which
// happened.
//
// THIS DOES NOT LIVE IN internal/store/pg. That package's Directory is the
// transport's — membership, a display name, a container status — and it is
// consumed through an interface declared in internal/ws. Adding a git-specific
// query to it would put a feature's data access in a package that is otherwise
// about the socket itself; the interface is declared where it is used
// (ws/vcs.go) and implemented here, beside the thing that needs it.

// Identity resolves a user id into a git author.
type Identity struct {
	Pool *pgxpool.Pool
	Log  *slog.Logger
}

// NewIdentity builds an Identity. A nil pool is legal and always answers the
// default author, which is what a hub with no database would do anyway.
func NewIdentity(pool *pgxpool.Pool, log *slog.Logger) *Identity {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Identity{Pool: pool, Log: log}
}

// CommitAuthor reads the user's handle and email.
//
// NEVER AN ERROR TO THE CALLER. A commit that cannot be attributed is still a
// commit worth making, and failing one because a SELECT timed out would be a
// database blip presented to the user as "your commit failed". A lookup that
// does not answer degrades to the default author and says so in the log and in
// `authorSource`.
func (i *Identity) CommitAuthor(ctx context.Context, userID, fallbackUsername string) Author {
	if i == nil || i.Pool == nil || userID == "" {
		return AuthorFor(fallbackUsername, "")
	}
	var name, handle, email string
	err := i.Pool.QueryRow(ctx,
		`SELECT name, handle, email FROM users WHERE id = $1::uuid`, userID,
	).Scan(&name, &handle, &email)
	if err != nil {
		i.Log.Warn("could not resolve a commit author; using the default",
			"err", err, "user_id", userID)
		return AuthorFor(fallbackUsername, "")
	}

	// THE HANDLE, NOT THE NAME, for the same reason presence uses it: `name` is
	// free text and two collaborators called "Alex" become one line in
	// `git shortlog`. The name is the fallback when a row somehow has no handle.
	display := strings.TrimSpace(handle)
	if display == "" {
		display = strings.TrimSpace(name)
	}
	if display == "" {
		display = fallbackUsername
	}
	return AuthorFor(display, email)
}
