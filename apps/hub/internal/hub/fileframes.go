package hub

// The FILE LOCKING payloads, mirroring packages/contract/src/events/socket.ts.
//
// They live in this package rather than in internal/ws for one reason: TWO
// packages emit them. The socket handlers emit them in response to a frame, and
// internal/locks emits `file:unlocked` when a connection dies or a lock expires
// — neither of which is a frame anybody sent. A second copy of the shape in the
// second package is exactly the drift docs/specs/socket-contract.md exists to
// prevent, and it is how the original design ended up with `command-result` disagreeing
// with `ExecutionResult` about what the exit code was called.
//
// The tree/content/mutation payloads deliberately do NOT live here: they carry
// internal/fs types, and importing internal/fs into this package would drag a
// docker CLI dependency into the one package whose tests run with no I/O at all.

// FileOpened is `file:opened` — broadcast to the WHOLE room, sender included.
//
// Including the sender is deliberate: this contract has no acks
// (socket-contract.md §1 rule 5), so the broadcast IS the acquirer's
// confirmation that it now holds the lock.
type FileOpened struct {
	Path string   `json:"path"`
	Lock FileLock `json:"lock"`
}

// FileClosed is `file:closed` — the holder closed the file.
type FileClosed struct {
	Path         string `json:"path"`
	UserID       string `json:"userId"`
	ConnectionID string `json:"connectionId"`
}

// FileUnlocked is `file:unlocked` — every OTHER way a lock ends: an explicit
// `file:unlock`, the lock moving to another file, a steal, a TTL sweep, a
// disconnect.
//
// The two events have identical shapes and the split is a promise to the client
// rather than a technicality: `file:closed` means a person closed the file, and
// `file:unlocked` means the lock went away for a reason that person may not know
// about — which is precisely when a UI should say something.
type FileUnlocked struct {
	Path         string `json:"path"`
	UserID       string `json:"userId"`
	ConnectionID string `json:"connectionId"`
}

// FileLocked is `file:locked`, THE LOSER'S NOTICE, sent to one connection.
//
// `lockedBy` carries the holder's HANDLE. The original frontend rendered the raw
// Mongo id here — "File is locked by 507f1f77bcf86cd799439011" — because the
// lock document held nothing else. The hub joins `users` at read time, so the
// name is current rather than a copy taken when the lock was acquired.
type FileLocked struct {
	Path       string   `json:"path"`
	LockedBy   ActorRef `json:"lockedBy"`
	AcquiredAt int64    `json:"acquiredAt"`
	Message    string   `json:"message"`
}

// FileLocks is `file:locks`, the whole lock table.
//
// NOT SENT ON JOIN, and that is the point of the note. The original design emitted its
// equivalent (`active-locks`) as a separate event that raced `joined-project`,
// so a client could render the file tree before it knew what was locked. The
// contract folded the snapshot into `workspace:joined.locks`, which is where the
// hub delivers it. This type exists for the case the contract kept the event
// for — a rebuild of the whole table that is not attributable to one path — and
// nothing in the hub produces one today.
type FileLocks struct {
	WorkspaceID string     `json:"workspaceId"`
	Locks       []FileLock `json:"locks"`
}
