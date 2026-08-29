package httpapi

// The rate limiter's window, and the one property a status code cannot show.
//
// These tests run against a REAL Redis (the package's testcontainers stack, see
// handler_test.go's TestMain) rather than a fake, for the reason that file
// already gives about Postgres and Redis: the behaviour under test is TTL
// semantics, and a fake of TTL semantics would be a test of the fake. The two
// tests that need no Redis at all — the Retry-After arithmetic and the fail-open
// path — run everywhere, including under SKIP_DOCKER_TESTS=1.
//
// What they pin down is the T096 defect: the limiter INCREMENTED and re-armed
// the expiry on every request INCLUDING the ones it refused, so a client that
// kept knocking pushed its own deadline forward and could never drain the ban.
// The e2e helper does exactly that — Sign In once a second for ninety seconds
// against a 10/min window — and spent its full ninety seconds guaranteeing it
// stayed locked out. `cd9f091` fixed the same shape in the TypeScript limiter.

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// ── retryAfterSeconds ────────────────────────────────────────────────────────

// No Redis, no Docker: this is the arithmetic that replaced the flat 120, and
// it is where the negative PTTL sentinels have to be neutralised.
func TestRetryAfterSecondsIsTheTimeLeftRoundedUp(t *testing.T) {
	cases := []struct {
		name string
		ttl  time.Duration
		want int
	}{
		{"a whole minute-long window", time.Minute, 60},
		{"exactly on a second boundary", 13 * time.Second, 13},
		{"rounds UP, so nobody is invited back early", 13100 * time.Millisecond, 14},
		{"a fraction of a second still rounds up", 1 * time.Millisecond, 1},
		{"the last few hundred ms floor at 1, never 0", 200 * time.Millisecond, 1},
		{"a window that just closed", 0, 1},
		{"PTTL's -1 (key exists, no expiry) is not a negative header", -1 * time.Nanosecond, 1},
		{"PTTL's -2 (no such key) likewise", -2 * time.Nanosecond, 1},
	}
	for _, c := range cases {
		if got := retryAfterSeconds(c.ttl); got != c.want {
			t.Errorf("%s: retryAfterSeconds(%v) = %d, want %d", c.name, c.ttl, got, c.want)
		}
	}
}

// ── Probe ────────────────────────────────────────────────────────────────────

// limiterProbe is the middleware under test wrapped round a handler that does
// nothing but record that it was reached, driven on its own client address.
type limiterProbe struct {
	t       *testing.T
	h       http.Handler
	path    string
	ip      string
	key     string
	window  time.Duration
	reached int
}

func newLimiterProbe(t *testing.T, path string, max int, window time.Duration) *limiterProbe {
	t.Helper()
	if !haveStack {
		t.Skip("needs Redis (unset SKIP_DOCKER_TESTS to run)")
	}
	// A fresh address per probe. The counter lives in a Redis shared by every
	// test in this package, and two probes on one address would throttle each
	// other intermittently, depending on the order the tests happened to run.
	p := &limiterProbe{t: t, path: path, ip: freshIP(), window: window}
	p.key = "rl:" + p.ip + ":" + path

	lim := NewLimiter(testRedis, discardLog())
	p.h = lim.Middleware(path, max, window)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.reached++
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(func() { testRedis.Del(context.Background(), p.key) })
	return p
}

func (p *limiterProbe) hit() *httptest.ResponseRecorder {
	p.t.Helper()
	r := httptest.NewRequest(http.MethodPost, p.path, nil)
	r.Header.Set("X-Forwarded-For", p.ip)
	w := httptest.NewRecorder()
	p.h.ServeHTTP(w, r)
	return w
}

// deadline is the instant Redis will drop this counter, read as an ABSOLUTE
// time on purpose.
//
// A TTL on its own cannot express "the window did not move": it falls as time
// passes even when the deadline is fixed, and it also falls back to a full
// window when the deadline is pushed forward. Comparing two absolute deadlines
// tells the two apart, which is the entire difference this file measures.
func (p *limiterProbe) deadline() time.Time {
	p.t.Helper()
	now := time.Now()
	ttl, err := testRedis.PTTL(context.Background(), p.key).Result()
	if err != nil {
		p.t.Fatalf("PTTL %s: %v", p.key, err)
	}
	if ttl < 0 {
		p.t.Fatalf("PTTL %s = %v — a counter with no expiry is a ban that never ends", p.key, ttl)
	}
	return now.Add(ttl)
}

func retryAfterOf(t *testing.T, w *httptest.ResponseRecorder) int {
	t.Helper()
	raw := w.Header().Get("Retry-After")
	if raw == "" {
		t.Fatalf("no Retry-After on a %d response", w.Code)
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		t.Fatalf("Retry-After = %q, want a whole number of seconds: %v", raw, err)
	}
	return n
}

// Reading the deadline twice takes two round trips to a container on the same
// host; this is the slack allowed for that, and it is two orders of magnitude
// below the full window a regression would add.
const deadlineDrift = 250 * time.Millisecond

// ── The shared key ───────────────────────────────────────────────────────────

// The key shape is a contract with the TypeScript API, which reads and writes
// the same keys in the same Redis. A change here would not fail anything — it
// would silently hand every client a second budget for the same endpoint.
func TestLimiterKeyIsTheContractSharedWithTheTypeScriptAPI(t *testing.T) {
	p := newLimiterProbe(t, PathLogin, 10, time.Minute)
	p.hit()

	want := "rl:" + p.ip + ":/auth/login"
	n, err := testRedis.Exists(context.Background(), want).Result()
	if err != nil {
		t.Fatalf("EXISTS: %v", err)
	}
	if n != 1 {
		t.Errorf("no key at %q — `plugins/rate-limit.ts` writes exactly this shape", want)
	}
}

// ── The refusal, and the header that comes with it ───────────────────────────

func TestTheRequestPastTheLimitIs429WithARetryAfterInsideTheWindow(t *testing.T) {
	const max = 3
	const window = 5 * time.Second
	p := newLimiterProbe(t, PathLogin, max, window)

	for i := 1; i <= max; i++ {
		if w := p.hit(); w.Code != http.StatusOK {
			t.Fatalf("request %d of an allowance of %d: %d, want 200", i, max, w.Code)
		}
	}

	w := p.hit()
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("request %d: %d, want 429", max+1, w.Code)
	}
	if got := w.Header().Get("X-RateLimit-Remaining"); got != "0" {
		t.Errorf("X-RateLimit-Remaining = %q, want %q", got, "0")
	}

	ra := retryAfterOf(t, w)
	if ra < 1 || ra > int(window.Seconds()) {
		t.Errorf("Retry-After = %d, want 1..%d — the header must name THIS window's "+
			"deadline, and a constant longer than the window (the old 120) is a promise "+
			"about a deadline the limiter is not consulting",
			ra, int(window.Seconds()))
	}
	if p.reached != max {
		t.Errorf("the handler was reached %d times, want %d — a refused request must not be served", p.reached, max)
	}
}

// ── The regression ───────────────────────────────────────────────────────────

// THE BUG, stated as a test: knocking while banned must not move the deadline.
func TestRefusedRequestsDoNotMoveTheDeadline(t *testing.T) {
	const max = 2
	const window = 8 * time.Second
	p := newLimiterProbe(t, PathLogin, max, window)

	for i := 1; i <= max; i++ {
		if w := p.hit(); w.Code != http.StatusOK {
			t.Fatalf("request %d: %d, want 200", i, w.Code)
		}
	}
	opened := p.deadline()

	// Twenty refusals, the shape the e2e helper produces. Under the old code
	// each one of these called EXPIRE and bought the client another full window.
	prev := 0
	for i := 1; i <= 20; i++ {
		w := p.hit()
		if w.Code != http.StatusTooManyRequests {
			t.Fatalf("knock %d: %d, want 429", i, w.Code)
		}
		ra := retryAfterOf(t, w)
		if ra > int(window.Seconds()) {
			t.Errorf("knock %d: Retry-After = %d, longer than the %v window", i, ra, window)
		}
		if prev != 0 && ra > prev {
			t.Errorf("knock %d: Retry-After went UP, %d -> %d — the client just refreshed its own ban", i, prev, ra)
		}
		prev = ra
		time.Sleep(20 * time.Millisecond)
	}

	after := p.deadline()
	drift := after.Sub(opened)
	if drift > deadlineDrift || drift < -deadlineDrift {
		t.Errorf("the window moved %v under 20 refused requests (%s -> %s); "+
			"a refused request must leave the expiry alone",
			drift.Round(time.Millisecond),
			opened.Format("15:04:05.000"), after.Format("15:04:05.000"))
	}
	if p.reached != max {
		t.Errorf("the handler was reached %d times, want %d", p.reached, max)
	}
}

// The same property from the other end: the ban ends when it was always going
// to end, however hard the client hits it in the meantime.
func TestTheCounterResetsAtTheOriginalDeadlineHoweverHardItIsHit(t *testing.T) {
	const max = 2
	const window = 2 * time.Second
	p := newLimiterProbe(t, PathLogin, max, window)

	for i := 1; i <= max; i++ {
		if w := p.hit(); w.Code != http.StatusOK {
			t.Fatalf("request %d: %d, want 200", i, w.Code)
		}
	}
	opened := p.deadline()
	if w := p.hit(); w.Code != http.StatusTooManyRequests {
		t.Fatalf("request %d: %d, want 429", max+1, w.Code)
	}

	// Knock continuously, ten times a second, stopping just short of the
	// deadline: a knock racing the expiry itself would be answered 200 and that
	// is not what this test is asking about.
	knocks := 0
	stopAt := opened.Add(-2 * deadlineDrift)
	for time.Now().Before(stopAt) {
		if w := p.hit(); w.Code != http.StatusTooManyRequests {
			t.Fatalf("knock %d: %d, want 429 while still inside the window", knocks+1, w.Code)
		}
		knocks++
		time.Sleep(100 * time.Millisecond)
	}
	if knocks < 5 {
		t.Fatalf("only %d knocks landed inside the window — the test did not exercise the bug", knocks)
	}

	// Wait out the deadline Redis was given at the START — not a window from
	// the last knock, which is where the old code had pushed it.
	time.Sleep(time.Until(opened.Add(deadlineDrift)))

	if w := p.hit(); w.Code != http.StatusOK {
		t.Fatalf("still refused (%d) %v after the original deadline, having knocked %d times — "+
			"the client kept its own ban alive", w.Code, time.Since(opened).Round(time.Millisecond), knocks)
	}
}

// The allowed requests must not move it either: the window belongs to the
// request that opened it, not to the most recent one.
func TestTheWindowIsOpenedOnceByTheRequestThatCreatesIt(t *testing.T) {
	const window = 8 * time.Second
	p := newLimiterProbe(t, PathLogin, 10, window)

	if w := p.hit(); w.Code != http.StatusOK {
		t.Fatalf("first request: %d, want 200", w.Code)
	}
	opened := p.deadline()

	for i := 2; i <= 6; i++ {
		time.Sleep(60 * time.Millisecond)
		if w := p.hit(); w.Code != http.StatusOK {
			t.Fatalf("request %d: %d, want 200", i, w.Code)
		}
	}

	after := p.deadline()
	drift := after.Sub(opened)
	if drift > deadlineDrift || drift < -deadlineDrift {
		t.Errorf("the window moved %v across five allowed requests; the expiry is set "+
			"ONCE, by the request that created the key", drift.Round(time.Millisecond))
	}
}

// ── The key that lost its TTL ────────────────────────────────────────────────

// A crash between the INCR and the EXPIRE leaves a counter with no expiry, and
// a counter with no expiry never resets — a permanent ban on an address. The
// conditional EXPIRE has a second arm precisely so the next request repairs it.
func TestTheLimiterRepairsACounterLeftWithoutATTL(t *testing.T) {
	const window = 30 * time.Second
	p := newLimiterProbe(t, PathLogin, 10, window)
	ctx := context.Background()

	if err := testRedis.Set(ctx, p.key, 7, 0).Err(); err != nil {
		t.Fatalf("arrange: %v", err)
	}
	if ttl := testRedis.PTTL(ctx, p.key).Val(); ttl != -1 {
		t.Fatalf("arrange: PTTL = %v, want -1 (exists, no expiry)", ttl)
	}

	if w := p.hit(); w.Code != http.StatusOK {
		t.Fatalf("%d, want 200 — 8 of an allowance of 10", w.Code)
	}

	ttl := testRedis.PTTL(ctx, p.key).Val()
	if ttl <= 0 || ttl > window {
		t.Errorf("PTTL = %v after the repairing request, want 0 < ttl <= %v", ttl, window)
	}
}

// ── The outage ───────────────────────────────────────────────────────────────

// Fail open, still. The fix added a second round trip to Redis on the
// window-opening request, so there is one more place an outage can surface, and
// a Redis that is down must not fail every login in the product.
//
// No Docker: the limiter is pointed at a closed port, as unconfiguredRouter
// does for the same reason.
func TestTheLimiterFailsOpenWhenRedisIsUnreachable(t *testing.T) {
	dead := redis.NewClient(&redis.Options{
		Addr: "127.0.0.1:1", DialTimeout: 100 * time.Millisecond, MaxRetries: -1,
	})
	t.Cleanup(func() { _ = dead.Close() })

	reached := 0
	h := NewLimiter(dead, discardLog()).Middleware(PathLogin, 1, time.Minute)(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			reached++
			w.WriteHeader(http.StatusOK)
		}))

	// Three requests against an allowance of one: every one must be served.
	for i := 1; i <= 3; i++ {
		r := httptest.NewRequest(http.MethodPost, PathLogin, nil)
		r.Header.Set("X-Forwarded-For", "203.0.113.9")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("request %d: %d, want 200 — a Redis outage is not an authorization decision", i, w.Code)
		}
	}
	if reached != 3 {
		t.Errorf("the handler was reached %d times, want 3", reached)
	}
}
