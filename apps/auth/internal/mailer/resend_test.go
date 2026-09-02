package mailer

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// RESEND HAS NEVER BEEN CALLED BY THIS SERVICE. `RESEND_API_KEY` has never
// been set in any deployment (ADR 0004), so the code below the `if` in
// `mailer.New` has run only in tests — and until this file, only in tests that
// asked it for one happy request.
//
// The fake here is Resend's `POST /emails` as documented: a bearer token, a
// JSON body of four fields, a 2xx with an id, and the two failure families
// that behave completely differently — the 4xx that will never succeed and the
// 5xx that might.
//
// The API key in this file is a literal, and every assertion about it is that
// it does NOT appear somewhere.
const testKey = "re_notarealkey_0000000000000000000000"

// fakeResend counts attempts and can be told to fail the first n of them.
//
// The `last*` fields are guarded because a retry that TIMES OUT leaves its
// handler goroutine still running when the next attempt's handler starts, so
// two of them write here at once — which -race is right to object to, and
// which is the same overlap the real client produces against a slow provider.
type fakeResend struct {
	server   *httptest.Server
	attempts atomic.Int32

	mu sync.Mutex
	// failFirst responses get failStatus; the rest get 200.
	failFirst  int32
	failStatus int
	// delay is how long each response is held — for the timeout test.
	delay time.Duration

	lastAuth        string
	lastMethod      string
	lastPath        string
	lastContentType string
	lastBody        resendRequest
}

// fail makes the next `first` responses answer with `status`. Set through
// the mutex like everything else here: the handler goroutine reads these, and
// a socket round trip is not a happens-before edge the race detector knows
// about.
func (f *fakeResend) fail(first int32, status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failFirst, f.failStatus = first, status
}

// hold makes every response wait, for the per-attempt timeout test.
func (f *fakeResend) hold(d time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.delay = d
}

// seen returns a snapshot of the last request the fake answered.
func (f *fakeResend) seen() (auth, method, path, contentType string, body resendRequest) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lastAuth, f.lastMethod, f.lastPath, f.lastContentType, f.lastBody
}

func newFakeResend(t *testing.T) *fakeResend {
	t.Helper()
	f := &fakeResend{failStatus: http.StatusInternalServerError}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := f.attempts.Add(1)

		var body resendRequest
		_ = json.NewDecoder(r.Body).Decode(&body)

		f.mu.Lock()
		f.lastAuth = r.Header.Get("authorization")
		f.lastMethod, f.lastPath = r.Method, r.URL.Path
		f.lastContentType = r.Header.Get("content-type")
		f.lastBody = body
		delay, failFirst, failStatus := f.delay, f.failFirst, f.failStatus
		f.mu.Unlock()

		if delay > 0 {
			time.Sleep(delay)
		}
		if n <= failFirst {
			w.WriteHeader(failStatus)
			_, _ = w.Write([]byte(`{"message":"upstream is having a bad day"}`))
			return
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"id":"5b7d1f0a"}`))
	}))
	t.Cleanup(f.server.Close)
	return f
}

// mailerFor builds a ResendMailer with a retry policy that costs no wall
// clock: the POLICY is what is under test, not the length of the pause.
func (f *fakeResend) mailer(log *slog.Logger) *ResendMailer {
	return &ResendMailer{
		APIKey: testKey, From: "noreply@vessel.app", Endpoint: f.server.URL + "/emails",
		Log: log, MaxAttempts: 3, Backoff: time.Millisecond,
	}
}

// ── The wire shape, per message ──────────────────────────────────────────────

// Both of the product's messages, through the real sender, asserted field by
// field. The subjects are `email.util.ts`'s verbatim, because the SAME account
// can be mailed by either service during the migration and two different
// -looking emails from one product read as a phishing attempt.
func TestResendSendsBothMessagesInTheDocumentedShape(t *testing.T) {
	cases := []struct {
		name        string
		msg         Message
		wantSubject string
		wantInBody  string
	}{
		{
			"verification code",
			OTPMessage("sam@example.com", "483920"),
			"483920 is your Microdolphin verification code",
			"483920",
		},
		{
			"password reset",
			PasswordResetMessage("sam@example.com", "https://app.vessel.app/reset-password?token=abc123"),
			"Reset your Microdolphin password",
			"https://app.vessel.app/reset-password?token=abc123",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFakeResend(t)
			if err := f.mailer(nil).Send(context.Background(), c.msg); err != nil {
				t.Fatalf("Send: %v", err)
			}
			auth, method, path, contentType, body := f.seen()
			if method != http.MethodPost || path != "/emails" {
				t.Errorf("%s %s, want POST /emails", method, path)
			}
			if auth != "Bearer "+testKey {
				t.Errorf("authorization header is not a bearer of the configured key")
			}
			if !strings.HasPrefix(contentType, "application/json") {
				t.Errorf("content-type = %q", contentType)
			}
			if body.From != "noreply@vessel.app" {
				t.Errorf("from = %q", body.From)
			}
			// `to` is an ARRAY in Resend's API; a bare string is rejected.
			if len(body.To) != 1 || body.To[0] != "sam@example.com" {
				t.Errorf("to = %v, want a one-element array", body.To)
			}
			if body.Subject != c.wantSubject {
				t.Errorf("subject = %q, want %q", body.Subject, c.wantSubject)
			}
			if !strings.Contains(body.HTML, c.wantInBody) {
				t.Errorf("html body does not carry %q: %s", c.wantInBody, body.HTML)
			}
			if n := f.attempts.Load(); n != 1 {
				t.Errorf("a message that was accepted was sent %d times", n)
			}
		})
	}
}

// ── The retry policy: what a 5xx and a 4xx each deserve ──────────────────────

func TestResendRetriesAServerErrorAndSucceeds(t *testing.T) {
	f := newFakeResend(t)
	f.fail(2, http.StatusInternalServerError)

	if err := f.mailer(nil).Send(context.Background(), OTPMessage("sam@example.com", "483920")); err != nil {
		t.Fatalf("Send: %v — two 5xx then a 200 must deliver", err)
	}
	if n := f.attempts.Load(); n != 3 {
		t.Errorf("attempts = %d, want 3", n)
	}
}

func TestResendRetriesA429(t *testing.T) {
	f := newFakeResend(t)
	f.fail(1, http.StatusTooManyRequests)

	if err := f.mailer(nil).Send(context.Background(), OTPMessage("sam@example.com", "483920")); err != nil {
		t.Fatalf("Send: %v — a rate limit is the definition of try-again-later", err)
	}
	if n := f.attempts.Load(); n != 2 {
		t.Errorf("attempts = %d, want 2", n)
	}
}

// > [!important] THE 4xx MUST NOT BE RETRIED, AND THIS IS THE MOST LIKELY
// > FAILURE THE FIRST REAL CREDENTIAL WILL PRODUCE.
// > 403 "domain is not verified" is what Resend answers while
// > RESEND_FROM_EMAIL is still an address on a domain nobody has verified.
// > Retrying it three times turns one wrong answer into three, held open for
// > the length of two backoffs, and changes nothing.
func TestResendDoesNotRetryARejection(t *testing.T) {
	for _, status := range []int{http.StatusUnprocessableEntity, http.StatusForbidden, http.StatusUnauthorized} {
		f := newFakeResend(t)
		f.fail(99, status)

		err := f.mailer(nil).Send(context.Background(), OTPMessage("sam@example.com", "483920"))
		if err == nil {
			t.Fatalf("a %d was reported as success", status)
		}
		if n := f.attempts.Load(); n != 1 {
			t.Errorf("a %d was attempted %d times, want 1", status, n)
		}
		if !strings.Contains(err.Error(), "upstream is having a bad day") {
			t.Errorf("the error must carry what Resend said: %v", err)
		}
	}
}

func TestResendGivesUpAfterTheLastAttemptAndReportsTheFailure(t *testing.T) {
	f := newFakeResend(t)
	f.fail(99, http.StatusInternalServerError)

	err := f.mailer(nil).Send(context.Background(), OTPMessage("sam@example.com", "483920"))
	if err == nil {
		t.Fatal("three 5xx must be reported as an error — swallowed upstream is not the same as invisible")
	}
	if n := f.attempts.Load(); n != 3 {
		t.Errorf("attempts = %d, want exactly MaxAttempts", n)
	}
	if !strings.Contains(err.Error(), "500") {
		t.Errorf("the error must name the status: %v", err)
	}
}

// The timeout is PER ATTEMPT. A provider that accepts the connection and then
// says nothing must not pin the goroutine, and must not eat the budget of the
// retries meant to rescue it.
func TestResendTimesOutEachAttemptAndStillRetries(t *testing.T) {
	f := newFakeResend(t)
	f.hold(300 * time.Millisecond)

	m := f.mailer(nil)
	// A client timeout stands in for sendTimeout, which is ten seconds and
	// would make this test ten seconds long.
	m.HTTP = &http.Client{Timeout: 50 * time.Millisecond}

	start := time.Now()
	err := m.Send(context.Background(), OTPMessage("sam@example.com", "483920"))
	if err == nil {
		t.Fatal("a provider that never answers must be an error")
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Errorf("Send took %v — the per-attempt deadline is not bounding anything", elapsed)
	}
	if n := f.attempts.Load(); n != 3 {
		t.Errorf("attempts = %d, want 3 — a timeout is retryable", n)
	}
	if !strings.Contains(err.Error(), "resend request") {
		t.Errorf("error = %v, want a transport failure", err)
	}
}

// A cancelled caller stops the retries rather than sleeping through them.
func TestResendStopsRetryingWhenTheContextIsDone(t *testing.T) {
	f := newFakeResend(t)
	f.fail(99, http.StatusInternalServerError)

	m := f.mailer(nil)
	m.Backoff = 2 * time.Second // long enough that only the ctx can end this

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	start := time.Now()
	if err := m.Send(ctx, OTPMessage("sam@example.com", "483920")); err == nil {
		t.Fatal("want an error")
	}
	if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
		t.Errorf("Send slept through the cancellation: %v", elapsed)
	}
}

// ── The credential, on the unhappy path ──────────────────────────────────────

// > [!important] A FAILING SEND IS WHERE A LOG BECOMES A CREDENTIAL STORE.
// > The happy path was already covered; the retry lines and the returned error
// > are new writers, and this asserts that neither the API key nor the OTP nor
// > the reset link reaches either of them.
func TestAFailedSendLeaksNeitherTheAPIKeyNorTheSecret(t *testing.T) {
	f := newFakeResend(t)
	f.fail(99, http.StatusInternalServerError)

	var logged bytes.Buffer
	m := f.mailer(slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{Level: slog.LevelDebug})))

	err := m.Send(context.Background(),
		PasswordResetMessage("sam@example.com", "https://app.vessel.app/reset-password?token=SECRET-TOKEN"))
	if err == nil {
		t.Fatal("want an error")
	}
	if n := f.attempts.Load(); n != 3 {
		t.Fatalf("attempts = %d, want the retries to have run and written their log lines", n)
	}

	haystacks := map[string]string{"the returned error": err.Error(), "the log": logged.String()}
	for what, hay := range haystacks {
		for _, secret := range []string{testKey, "re_", "SECRET-TOKEN", "Bearer "} {
			if strings.Contains(hay, secret) {
				t.Errorf("%s carries %q: %s", what, secret, hay)
			}
		}
	}
	// It must still be USEFUL: the address and the status, which is what an
	// operator needs to find the user and the cause.
	if !strings.Contains(logged.String(), "sam@example.com") || !strings.Contains(logged.String(), "email_send_retrying") {
		t.Errorf("the retry log says too little: %s", logged.String())
	}
}

// Assembling the sender with no key is a programming error, and it must say so
// rather than putting `Bearer ` on the wire and reporting Resend's 401 as if a
// real key had been rejected.
func TestResendRefusesToSendWithoutAnAPIKey(t *testing.T) {
	f := newFakeResend(t)
	m := f.mailer(nil)
	m.APIKey = "   "

	err := m.Send(context.Background(), OTPMessage("sam@example.com", "483920"))
	if err == nil {
		t.Fatal("a keyless sender must not attempt a send")
	}
	if !strings.Contains(err.Error(), "RESEND_API_KEY") {
		t.Errorf("the error must name the variable to set: %v", err)
	}
	if n := f.attempts.Load(); n != 0 {
		t.Errorf("it made %d request(s) with no credential", n)
	}
}
