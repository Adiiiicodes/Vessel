package fs

import (
	"errors"
	"fmt"
)

// The typed failures every caller branches on, in one file because two packages
// read them: the socket's file handlers map each onto a `file:error` code, and
// the lock handlers map the path errors onto the same shape. The original design had one
// `{ message: string }` for all of them, so a client could not tell "too big to
// open" from "not there" from "the container is gone" — and every one of those
// wants a different thing from the person looking at the screen.

// Typed failures. The socket layer maps each one onto a `file:error` code, so a
// client can branch on "too big" versus "not there" versus "the container is
// gone" — the distinction the original design's single `{ message: string }` could not
// carry.
var (
	// ErrNotFound is a path that does not exist in the container.
	ErrNotFound = errors.New("fs: no such file or directory")
	// ErrExists is a create or rename onto something that is already there.
	ErrExists = errors.New("fs: already exists")
	// ErrIsDirectory is a file operation aimed at a directory.
	ErrIsDirectory = errors.New("fs: path is a directory")
	// ErrNotEmpty is a non-recursive delete of a non-empty directory.
	ErrNotEmpty = errors.New("fs: directory is not empty")
	// ErrNoContainer is a workspace with no running container.
	ErrNoContainer = errors.New("fs: workspace has no running container")
)

// TooLargeError carries the size, because "too large" without a number is a
// message a user cannot act on.
type TooLargeError struct {
	Path  string
	Size  int64
	Limit int64
}

func (e *TooLargeError) Error() string {
	return fmt.Sprintf("fs: %s is %d bytes, over the %d byte limit", e.Path, e.Size, e.Limit)
}
