package locks_test

import (
	"context"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/testcontainers/testcontainers-go"
	tcpg "github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/wait"

	"vessel/apps/hub/internal/locks"
)

// The subset of the real schema these queries touch: `users` and `projects`
// because the foreign keys point at them, `workspace_sessions` because the steal
// rule reads it, and `file_locks` itself. Column types and constraints are
// copied from migrations/0001, 0004 and 0005 rather than loaded, so this test
// does not silently start depending on thirty unrelated tables — but a change to
// any of the four columns below has to be made here too, which is the point.
const schema = `
CREATE TABLE users (
    id uuid PRIMARY KEY,
    name varchar(100) NOT NULL,
    handle varchar(50) NOT NULL
);
CREATE TABLE projects (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE workspace_sessions (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    workspace_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id text NOT NULL UNIQUE,
    connected_at timestamptz DEFAULT now() NOT NULL,
    last_seen_at timestamptz DEFAULT now() NOT NULL,
    hub_instance text NOT NULL
);
CREATE TABLE file_locks (
    workspace_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path text NOT NULL,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id text NOT NULL,
    acquired_at timestamptz DEFAULT now() NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (workspace_id, path)
);`

var pool *pgxpool.Pool

func TestMain(m *testing.M) {
	if os.Getenv("SKIP_DOCKER_TESTS") != "" {
		fmt.Fprintln(os.Stderr, "SKIP_DOCKER_TESTS set — skipping the file-lock tests")
		os.Exit(0)
	}
	ctx := context.Background()
	started := time.Now()

	c, err := tcpg.Run(ctx, "postgres:16-alpine",
		tcpg.WithDatabase("vessel_test"),
		tcpg.WithUsername("vessel"),
		tcpg.WithPassword("vessel"),
		testcontainers.WithWaitStrategy(
			wait.ForLog("database system is ready to accept connections").
				WithOccurrence(2).WithStartupTimeout(90*time.Second)),
	)
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not start postgres: %v\n", err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "[testcontainers] postgres ready in %v\n", time.Since(started).Round(time.Millisecond))

	dsn, err := c.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		fmt.Fprintf(os.Stderr, "dsn: %v\n", err)
		os.Exit(1)
	}
	pool, err = pgxpool.New(ctx, dsn)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pool: %v\n", err)
		os.Exit(1)
	}
	if _, err := pool.Exec(ctx, schema); err != nil {
		fmt.Fprintf(os.Stderr, "schema: %v\n", err)
		os.Exit(1)
	}

	code := m.Run()
	pool.Close()
	_ = testcontainers.TerminateContainer(c)
	os.Exit(code)
}

// ── fixtures ─────────────────────────────────────────────────────────────────

var idSeq struct {
	sync.Mutex
	n int
}

func nextUUID(t *testing.T) string {
	t.Helper()
	idSeq.Lock()
	idSeq.n++
	n := idSeq.n
	idSeq.Unlock()
	return fmt.Sprintf("00000000-0000-4000-8000-%012d", n)
}

type user struct {
	ID     string
	Handle string
}

func newUser(t *testing.T, handle string) user {
	t.Helper()
	id := nextUUID(t)
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO users (id, name, handle) VALUES ($1::uuid, $2, $3)`,
		id, handle+" Person", handle); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	return user{ID: id, Handle: handle}
}

func newWorkspace(t *testing.T, owner user) string {
	t.Helper()
	id := nextUUID(t)
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO projects (id, user_id) VALUES ($1::uuid, $2::uuid)`, id, owner.ID); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	return id
}

// connect plants the workspace_sessions row a real join would write. The steal
// rule reads exactly this table, so a test that skips it is testing the
// dead-holder path by accident.
func connect(t *testing.T, ws string, u user, connID string) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO workspace_sessions (workspace_id, user_id, connection_id, hub_instance)
		 VALUES ($1::uuid, $2::uuid, $3, 'test')`, ws, u.ID, connID); err != nil {
		t.Fatalf("insert session: %v", err)
	}
}

func disconnect(t *testing.T, connID string) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`DELETE FROM workspace_sessions WHERE connection_id = $1`, connID); err != nil {
		t.Fatalf("delete session: %v", err)
	}
}

func backdate(t *testing.T, ws, path string, d time.Duration) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`UPDATE file_locks SET expires_at = now() - $3::interval
		  WHERE workspace_id = $1::uuid AND path = $2`,
		ws, path, fmt.Sprintf("%d seconds", int64(d.Seconds()))); err != nil {
		t.Fatalf("backdate: %v", err)
	}
}

func manager() *locks.Manager { return locks.New(pool, 10*time.Minute) }

// ── the four behaviours ──────────────────────────────────────────────────────

// A holds it, B is refused BY NAME. The name is the whole reason this event
// exists: the original UI rendered the holder's raw id.
func TestAcquireGrantsThenRefusesTheSecondUserByName(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice, bob := newUser(t, "alice"), newUser(t, "bob")
	ws := newWorkspace(t, alice)
	connect(t, ws, alice, "conn-a-"+ws)
	connect(t, ws, bob, "conn-b-"+ws)

	got, err := m.Acquire(ctx, ws, "app/page.tsx", alice.ID, alice.Handle, "conn-a-"+ws)
	if err != nil {
		t.Fatalf("alice acquire: %v", err)
	}
	if !got.Granted {
		t.Fatalf("alice was refused an unheld lock")
	}

	denied, err := m.Acquire(ctx, ws, "app/page.tsx", bob.ID, bob.Handle, "conn-b-"+ws)
	if err != nil {
		t.Fatalf("bob acquire: %v", err)
	}
	if denied.Granted {
		t.Fatalf("bob was granted a lock alice holds")
	}
	if denied.Holder == nil {
		t.Fatalf("a refusal with no holder tells the loser nothing")
	}
	if denied.Holder.Username != "alice" {
		t.Errorf("holder rendered as %q, want the handle %q", denied.Holder.Username, "alice")
	}
	if denied.Holder.UserID != alice.ID {
		t.Errorf("holder id = %q, want %q", denied.Holder.UserID, alice.ID)
	}
}

// One lock per user per workspace: opening a second file MOVES it, and the move
// is reported so the room can drop the old padlock.
func TestOpeningASecondFileMovesTheLock(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice := newUser(t, "mover")
	ws := newWorkspace(t, alice)
	connect(t, ws, alice, "conn-mover-"+ws)

	if _, err := m.Acquire(ctx, ws, "one.ts", alice.ID, alice.Handle, "conn-mover-"+ws); err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	second, err := m.Acquire(ctx, ws, "two.ts", alice.ID, alice.Handle, "conn-mover-"+ws)
	if err != nil {
		t.Fatalf("second acquire: %v", err)
	}
	if !second.Granted {
		t.Fatalf("refused the same user a second file")
	}
	if len(second.Released) != 1 || second.Released[0].Path != "one.ts" {
		t.Fatalf("released = %+v, want exactly one.ts", second.Released)
	}
	held, err := m.List(ctx, ws)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(held) != 1 || held[0].Path != "two.ts" {
		t.Fatalf("held = %+v, want only two.ts", held)
	}
}

// A REFUSED open must not cost the caller the file it already had open. This is
// the one deliberate departure from the original design, which deleted the user's other
// locks before it had looked at the incumbent.
func TestARefusedOpenKeepsTheCallersExistingLock(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice, bob := newUser(t, "keeper"), newUser(t, "blocker")
	ws := newWorkspace(t, alice)
	connect(t, ws, alice, "conn-keeper-"+ws)
	connect(t, ws, bob, "conn-blocker-"+ws)

	if _, err := m.Acquire(ctx, ws, "mine.ts", alice.ID, alice.Handle, "conn-keeper-"+ws); err != nil {
		t.Fatalf("alice acquire: %v", err)
	}
	if _, err := m.Acquire(ctx, ws, "theirs.ts", bob.ID, bob.Handle, "conn-blocker-"+ws); err != nil {
		t.Fatalf("bob acquire: %v", err)
	}

	out, err := m.Acquire(ctx, ws, "theirs.ts", alice.ID, alice.Handle, "conn-keeper-"+ws)
	if err != nil {
		t.Fatalf("alice second acquire: %v", err)
	}
	if out.Granted {
		t.Fatalf("alice was granted a lock bob holds")
	}
	if len(out.Released) != 0 {
		t.Fatalf("a refused open released %+v; it must release nothing", out.Released)
	}
	still, err := m.Holder(ctx, ws, "mine.ts")
	if err != nil {
		t.Fatalf("holder: %v", err)
	}
	if still == nil || still.UserID != alice.ID {
		t.Fatalf("alice lost mine.ts to a refused open on another file")
	}
}

// Rule 2: no live session ⇒ stealable. This is the case a crashed hub creates,
// and without it one dead process locks a file for everybody forever.
func TestALockWhoseHolderHasNoSessionIsStealable(t *testing.T) {
	ctx := context.Background()
	m := manager()
	ghost, bob := newUser(t, "ghost"), newUser(t, "taker")
	ws := newWorkspace(t, ghost)
	connect(t, ws, ghost, "conn-ghost-"+ws)
	connect(t, ws, bob, "conn-taker-"+ws)

	if _, err := m.Acquire(ctx, ws, "haunted.ts", ghost.ID, ghost.Handle, "conn-ghost-"+ws); err != nil {
		t.Fatalf("ghost acquire: %v", err)
	}

	// Still connected: the steal must be REFUSED, or the rule is just "anyone
	// may take any lock".
	blocked, err := m.Acquire(ctx, ws, "haunted.ts", bob.ID, bob.Handle, "conn-taker-"+ws)
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if blocked.Granted {
		t.Fatalf("stole a lock from a holder with a live session")
	}

	disconnect(t, "conn-ghost-"+ws)

	stolen, err := m.Acquire(ctx, ws, "haunted.ts", bob.ID, bob.Handle, "conn-taker-"+ws)
	if err != nil {
		t.Fatalf("acquire after disconnect: %v", err)
	}
	if !stolen.Granted {
		t.Fatalf("a lock held by a connection with no session was not stealable")
	}
	if !stolen.Stolen {
		t.Errorf("the steal was not reported as one")
	}
	if len(stolen.Released) != 1 || stolen.Released[0].UserID != ghost.ID {
		t.Fatalf("released = %+v, want the ghost's lock so the room is told", stolen.Released)
	}
}

// Rule 3: past the TTL ⇒ stealable, even with a live session. Isolated from
// rule 2 by leaving the holder's session row in place.
func TestAnExpiredLockIsStealableEvenWithALiveSession(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice, bob := newUser(t, "idler"), newUser(t, "waiter")
	ws := newWorkspace(t, alice)
	connect(t, ws, alice, "conn-idler-"+ws)
	connect(t, ws, bob, "conn-waiter-"+ws)

	if _, err := m.Acquire(ctx, ws, "stale.ts", alice.ID, alice.Handle, "conn-idler-"+ws); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	backdate(t, ws, "stale.ts", time.Second) // expires_at one second in the past

	out, err := m.Acquire(ctx, ws, "stale.ts", bob.ID, bob.Handle, "conn-waiter-"+ws)
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if !out.Granted || !out.Stolen {
		t.Fatalf("an expired lock was not stealable: granted=%v stolen=%v", out.Granted, out.Stolen)
	}
}

// ── the surrounding rules ────────────────────────────────────────────────────

func TestOnlyTheHolderCanRelease(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice, bob := newUser(t, "holder2"), newUser(t, "meddler")
	ws := newWorkspace(t, alice)
	connect(t, ws, alice, "conn-holder2-"+ws)

	if _, err := m.Acquire(ctx, ws, "a.ts", alice.ID, alice.Handle, "conn-holder2-"+ws); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	got, err := m.Release(ctx, ws, "a.ts", bob.ID)
	if err != nil {
		t.Fatalf("release: %v", err)
	}
	if got != nil {
		t.Fatalf("bob released a lock alice holds")
	}
	if h, _ := m.Holder(ctx, ws, "a.ts"); h == nil {
		t.Fatalf("the lock is gone after a release by a non-holder")
	}
	if got, err = m.Release(ctx, ws, "a.ts", alice.ID); err != nil || got == nil {
		t.Fatalf("the holder could not release its own lock: %v %+v", err, got)
	}
}

func TestReleaseConnectionDropsEverythingThatConnectionHeld(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice := newUser(t, "multi")
	ws1, ws2 := newWorkspace(t, alice), newWorkspace(t, alice)
	conn := "conn-multi-" + ws1
	connect(t, ws1, alice, conn)

	// One lock per user per WORKSPACE — so one connection can legitimately hold
	// two locks, in two workspaces, and a disconnect has to release both.
	if _, err := m.Acquire(ctx, ws1, "x.ts", alice.ID, alice.Handle, conn); err != nil {
		t.Fatalf("acquire ws1: %v", err)
	}
	if _, err := m.Acquire(ctx, ws2, "y.ts", alice.ID, alice.Handle, conn); err != nil {
		t.Fatalf("acquire ws2: %v", err)
	}
	released, err := m.ReleaseConnection(ctx, conn)
	if err != nil {
		t.Fatalf("release connection: %v", err)
	}
	if len(released) != 2 {
		t.Fatalf("released %d locks, want 2: %+v", len(released), released)
	}
	for _, ws := range []string{ws1, ws2} {
		if held, _ := m.List(ctx, ws); len(held) != 0 {
			t.Errorf("workspace %s still holds %+v", ws, held)
		}
	}
}

// THE ORIGINAL DESIGN'S BUG, as a test. It created a SECOND unique index on
// (teamId, filename) alongside (projectId, filename), so once anyone on a team
// locked `src/index.ts` in one project, nobody could lock a file of that name in
// any other project on the team. migrations/0005 has one unique index and this
// asserts that.
func TestTheSameFilenameCanBeLockedInTwoWorkspaces(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice, bob := newUser(t, "one"), newUser(t, "two")
	ws1, ws2 := newWorkspace(t, alice), newWorkspace(t, alice)
	connect(t, ws1, alice, "conn-one-"+ws1)
	connect(t, ws2, bob, "conn-two-"+ws2)

	if out, err := m.Acquire(ctx, ws1, "src/index.ts", alice.ID, alice.Handle, "conn-one-"+ws1); err != nil || !out.Granted {
		t.Fatalf("first workspace: %v %+v", err, out)
	}
	out, err := m.Acquire(ctx, ws2, "src/index.ts", bob.ID, bob.Handle, "conn-two-"+ws2)
	if err != nil {
		t.Fatalf("second workspace: %v", err)
	}
	if !out.Granted {
		t.Fatalf("the same filename could not be locked in a second workspace — the old index bug is back")
	}
}

func TestListFiltersExpiredLocksAndNamesHolders(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice := newUser(t, "lister")
	ws := newWorkspace(t, alice)
	connect(t, ws, alice, "conn-lister-"+ws)

	if _, err := m.Acquire(ctx, ws, "live.ts", alice.ID, alice.Handle, "conn-lister-"+ws); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	held, err := m.List(ctx, ws)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(held) != 1 || held[0].Username != "lister" {
		t.Fatalf("list = %+v, want one entry named by handle", held)
	}

	backdate(t, ws, "live.ts", time.Minute)
	held, err = m.List(ctx, ws)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(held) != 0 {
		t.Fatalf("list returned an expired lock: %+v", held)
	}
	if h, _ := m.Holder(ctx, ws, "live.ts"); h != nil {
		t.Fatalf("Holder returned an expired lock: %+v", h)
	}
}

func TestSweepDeletesExpiredLocksAndReportsThem(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice := newUser(t, "sweepee")
	ws := newWorkspace(t, alice)
	connect(t, ws, alice, "conn-sweepee-"+ws)

	if _, err := m.Acquire(ctx, ws, "gone.ts", alice.ID, alice.Handle, "conn-sweepee-"+ws); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	backdate(t, ws, "gone.ts", time.Minute)

	gone, err := m.Sweep(ctx)
	if err != nil {
		t.Fatalf("sweep: %v", err)
	}
	var found bool
	for _, l := range gone {
		if l.WorkspaceID == ws && l.Path == "gone.ts" {
			found = true
			if l.Username != "sweepee" {
				t.Errorf("swept lock named %q, want the handle", l.Username)
			}
		}
	}
	if !found {
		t.Fatalf("the expired lock was not reported by the sweep: %+v", gone)
	}
	var n int
	if err := pool.QueryRow(ctx,
		`SELECT count(*) FROM file_locks WHERE workspace_id = $1::uuid`, ws).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 0 {
		t.Fatalf("%d expired rows survived the sweep", n)
	}
}

func TestTouchExtendsTheHoldersExpiry(t *testing.T) {
	ctx := context.Background()
	m := manager()
	alice := newUser(t, "toucher")
	ws := newWorkspace(t, alice)
	connect(t, ws, alice, "conn-toucher-"+ws)

	if _, err := m.Acquire(ctx, ws, "t.ts", alice.ID, alice.Handle, "conn-toucher-"+ws); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	backdate(t, ws, "t.ts", time.Minute)
	if err := m.Touch(ctx, ws, "t.ts", alice.ID); err != nil {
		t.Fatalf("touch: %v", err)
	}
	if h, _ := m.Holder(ctx, ws, "t.ts"); h == nil {
		t.Fatalf("the lock is still expired after a touch by its holder")
	}
}

// The race the original design lost on `open-file`: two people opening the same unheld
// file at the same instant. Exactly one must win, and the other must be told who
// did — not both told they hold it.
func TestConcurrentAcquireProducesExactlyOneWinner(t *testing.T) {
	ctx := context.Background()
	m := manager()
	ws := newWorkspace(t, newUser(t, "owner"))

	const racers = 8
	users := make([]user, racers)
	for i := range users {
		users[i] = newUser(t, fmt.Sprintf("racer%d", i))
		connect(t, ws, users[i], fmt.Sprintf("conn-racer%d-%s", i, ws))
	}

	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		granted int
		denied  int
	)
	for i := range users {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			out, err := m.Acquire(ctx, ws, "contended.ts", users[i].ID, users[i].Handle,
				fmt.Sprintf("conn-racer%d-%s", i, ws))
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				t.Errorf("racer %d: %v", i, err)
				return
			}
			if out.Granted {
				granted++
			} else {
				denied++
				if out.Holder == nil {
					t.Errorf("racer %d was denied with no holder named", i)
				}
			}
		}(i)
	}
	wg.Wait()

	if granted != 1 {
		t.Fatalf("%d racers were granted the same lock (denied=%d)", granted, denied)
	}
	if denied != racers-1 {
		t.Fatalf("granted=%d denied=%d, want 1 and %d", granted, denied, racers-1)
	}
}
