package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"vessel/apps/auth/internal/mailer"
	"vessel/apps/auth/internal/store/rds"
)

// errAlwaysFails is a mail provider that is down — the condition spec §6 says
// must never fail the operation that asked for the mail.
var errAlwaysFails = errors.New("mail provider is down")

// testFrontendURL is the base of the reset link the handler builds. The
// trailing slash is deliberate: the handler has to strip it, or every link
// comes out with a double slash that some routers 404.
const testFrontendURL = "https://app.vessel.test/"

// recordingMailer stands in for Resend.
//
// > [!important] IT IS ALSO THE ONLY PLACE THE CODE EXISTS IN PLAINTEXT.
// > Redis stores `sha256(code)`, by design, so a test cannot read the code back
// > out of the store any more than an attacker could. It reads it here, which
// > is exactly how a developer reads it out of the log-only mailer's WARN line.
type recordingMailer struct {
	mu   sync.Mutex
	sent []mailer.Message
	// fail makes every send return an error, for the cases where a mail outage
	// must not fail the operation that asked for the mail.
	fail error
}

func (m *recordingMailer) Send(_ context.Context, msg mailer.Message) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.sent = append(m.sent, msg)
	return m.fail
}

func (m *recordingMailer) Stub() bool { return true }

func (m *recordingMailer) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sent)
}

// await returns the nth message (1-based), waiting for it to arrive.
//
// Delivery is dispatched OFF the request path — that is what keeps the
// anti-enumeration endpoints from leaking through their response time — so a
// test that read the slice the instant the response came back would be racing
// the goroutine that fills it.
func (m *recordingMailer) await(t *testing.T, n int) mailer.Message {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		m.mu.Lock()
		if len(m.sent) >= n {
			msg := m.sent[n-1]
			m.mu.Unlock()
			return msg
		}
		m.mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("expected at least %d message(s), got %d", n, m.count())
	return mailer.Message{}
}

// otpFor registers an account and returns its address, id and the six-digit
// code that registration mailed.
func (h *harness) otpFor(t *testing.T) (email, userID, code string) {
	t.Helper()
	email = uniqueEmail(t)
	w := h.registerUser(t, email, "hunter2hunter2")
	if w.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", w.Code, w.Body)
	}
	userID = decode[authResponse](t, w).User.ID
	msg := h.mail.await(t, 1)
	if msg.SecretKind != mailer.SecretOTPCode {
		t.Fatalf("registration sent a %q, want an OTP code", msg.SecretKind)
	}
	if len(msg.Secret) != 6 {
		t.Fatalf("code = %q, want six digits", msg.Secret)
	}
	return email, userID, msg.Secret
}

func (h *harness) emailVerified(t *testing.T, userID string) bool {
	t.Helper()
	var verified bool
	if err := testPool.QueryRow(context.Background(),
		`SELECT email_verified FROM users WHERE id = $1`, userID).Scan(&verified); err != nil {
		t.Fatalf("read email_verified: %v", err)
	}
	return verified
}

// ── verify-email ─────────────────────────────────────────────────────────────

// Case #26: 200, the row flipped, and ALL THREE OTP keys gone. The third one is
// the lock: leaving it behind would lock a user out immediately after they
// successfully verified.
func TestVerifyEmailAcceptsTheCodeAndClearsEveryKey(t *testing.T) {
	h := newHarness(t)
	email, userID, code := h.otpFor(t)

	w := h.post(t, PathVerifyEmail, map[string]string{"email": email, "code": code})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	if got := decode[messageResponse](t, w).Message; got != msgEmailVerified {
		t.Errorf("message = %q, want %q", got, msgEmailVerified)
	}
	if !h.emailVerified(t, userID) {
		t.Error("users.email_verified is still false")
	}
	for _, key := range []string{
		rds.OTPVerifyKey(email), rds.OTPAttemptsKey(email), rds.OTPLockedKey(email),
	} {
		if h.keyExists(t, key) {
			t.Errorf("%s survived a successful verification", key)
		}
	}
}

// Case #35: the OTP key is the address LOWERCASED, so a code issued for
// `User@X.com` is redeemable as `user@x.com`. Two casings must not get two
// independent attempt counters either, or the five-attempt lockout is bypassed
// by holding shift.
//
// Only the casing is exercised, and that is not an omission. The other half of
// the normalisation — `.trim()` — can never fire on this path: `format: 'email'`
// is an anchored regex in both services, so `"  sam@x.com  "` is a 400 before
// any handler sees it. The trim protects the store's key builders from an
// address that reached them another way.
func TestVerifyEmailIsCaseInsensitive(t *testing.T) {
	h := newHarness(t)
	email, userID, code := h.otpFor(t)

	shouted := strings.ToUpper(email)
	w := h.post(t, PathVerifyEmail, map[string]string{"email": shouted, "code": code})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d for %q, want 200: %s", w.Code, shouted, w.Body)
	}
	if !h.emailVerified(t, userID) {
		t.Error("users.email_verified is still false")
	}
}

// Cases #27, #28 and #29 in one walk, because what they pin is a SEQUENCE: the
// counter, the singular at one, and the lock on the fifth.
func TestVerifyEmailCountsDownAndThenLocks(t *testing.T) {
	h := newHarness(t)
	email, _, code := h.otpFor(t)

	wrong := "000000"
	if wrong == code {
		wrong = "111111"
	}

	want := []string{
		"Invalid verification code — 4 attempts remaining.",
		"Invalid verification code — 3 attempts remaining.",
		"Invalid verification code — 2 attempts remaining.",
		// Singular. Nobody tests this and everybody sees it.
		"Invalid verification code — 1 attempt remaining.",
		msgOTPLocked,
	}

	for i, expected := range want {
		w := h.post(t, PathVerifyEmail, map[string]string{"email": email, "code": wrong})
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: status = %d, want 401: %s", i+1, w.Code, w.Body)
		}
		if got := decode[envelope](t, w).Error.Message; got != expected {
			t.Errorf("attempt %d: message = %q, want %q", i+1, got, expected)
		}
	}

	if !h.keyExists(t, rds.OTPLockedKey(email)) {
		t.Error("otp:locked: was not set on the fifth failure")
	}
	// The code is deleted along with the counter, so the lockout cannot be
	// waited out with the same code still valid.
	if h.keyExists(t, rds.OTPVerifyKey(email)) {
		t.Error("otp:verify: survived the lockout")
	}
	if h.keyExists(t, rds.OTPAttemptsKey(email)) {
		t.Error("otp:attempts: survived the lockout")
	}
}

// Case #30: the lock is read BEFORE the stored code, so five wrong guesses
// cannot be followed by a lucky right one inside the window.
func TestLockoutBeatsACorrectCode(t *testing.T) {
	h := newHarness(t)
	email, userID, code := h.otpFor(t)

	if err := h.cache.LockOTP(context.Background(), email); err != nil {
		t.Fatalf("LockOTP: %v", err)
	}
	// LockOTP deletes the code, so put one back — the point is that a VALID
	// code is refused while the lock stands, not that there is no code.
	if err := h.cache.StoreOTP(context.Background(), email, code, userID); err != nil {
		t.Fatalf("StoreOTP: %v", err)
	}

	w := h.post(t, PathVerifyEmail, map[string]string{"email": email, "code": code})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 — the lock beats a correct code: %s", w.Code, w.Body)
	}
	if got := decode[envelope](t, w).Error.Message; got != msgOTPLocked {
		t.Errorf("message = %q, want %q", got, msgOTPLocked)
	}
	if h.emailVerified(t, userID) {
		t.Error("a locked account was verified anyway")
	}
}

func TestVerifyEmailWithoutAStoredCode(t *testing.T) {
	h := newHarness(t)
	email, _, _ := h.otpFor(t)
	if err := testRedis.Del(context.Background(), rds.OTPVerifyKey(email)).Err(); err != nil {
		t.Fatalf("DEL: %v", err)
	}

	w := h.post(t, PathVerifyEmail, map[string]string{"email": email, "code": "123456"})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", w.Code, w.Body)
	}
	if got := decode[envelope](t, w).Error.Message; got != msgOTPNotFound {
		t.Errorf("message = %q, want %q", got, msgOTPNotFound)
	}
}

// A malformed code must not reach the comparison — it would fail anyway, but it
// would burn one of the five attempts, and the lockout is per ACCOUNT rather
// than per caller.
func TestVerifyEmailRejectsAMalformedCodeBeforeCountingIt(t *testing.T) {
	h := newHarness(t)
	email, _, _ := h.otpFor(t)

	w := h.post(t, PathVerifyEmail, map[string]string{"email": email, "code": "12345"})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body)
	}
	if got := decode[envelope](t, w).Error.Code; got != CodeValidation {
		t.Errorf("code = %q, want %q", got, CodeValidation)
	}
	if h.keyExists(t, rds.OTPAttemptsKey(email)) {
		t.Error("a body that failed validation consumed one of the five attempts")
	}
}

// ── resend-otp ───────────────────────────────────────────────────────────────

// Case #31: registration starts a 30-second cooldown, so the immediate resend
// every impatient user attempts is a 429 rather than a second code.
func TestResendOTPRespectsTheCooldown(t *testing.T) {
	h := newHarness(t)
	email, _, _ := h.otpFor(t)

	w := h.post(t, PathResendOTP, map[string]string{"email": email})
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429: %s", w.Code, w.Body)
	}
	got := decode[envelope](t, w).Error
	if got.Message != msgOTPCooldown {
		t.Errorf("message = %q, want %q", got.Message, msgOTPCooldown)
	}
	if got.Code != CodeTooManyRequests {
		t.Errorf("code = %q, want %q", got.Code, CodeTooManyRequests)
	}
}

// Case #32, and the ORDER that produces it: cooldown is checked first, lockout
// second. Both are 429 and the order only decides which sentence a
// locked-and-cooling caller reads — which is exactly why the spec pins it.
func TestResendOTPReportsTheLockoutOnceTheCooldownHasPassed(t *testing.T) {
	h := newHarness(t)
	email, _, _ := h.otpFor(t)

	if err := h.cache.LockOTP(context.Background(), email); err != nil {
		t.Fatalf("LockOTP: %v", err)
	}
	// Locked AND cooling: the cooldown message is the one that wins.
	w := h.post(t, PathResendOTP, map[string]string{"email": email})
	if got := decode[envelope](t, w).Error.Message; got != msgOTPCooldown {
		t.Errorf("locked and cooling: message = %q, want the COOLDOWN message %q", got, msgOTPCooldown)
	}

	// Ending the cooldown is what the 30 seconds would have done.
	if err := testRedis.Del(context.Background(), rds.OTPCooldownKey(email)).Err(); err != nil {
		t.Fatalf("DEL cooldown: %v", err)
	}
	w = h.post(t, PathResendOTP, map[string]string{"email": email})
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429: %s", w.Code, w.Body)
	}
	if got := decode[envelope](t, w).Error.Message; got != msgOTPLockout {
		t.Errorf("message = %q, want %q", got, msgOTPLockout)
	}
}

// Case #33: an address nobody has ever registered gets the same 200 and the
// same sentence as a real one. The body is the only thing an attacker can read,
// and it must not answer the question they asked.
func TestResendOTPDoesNotEnumerate(t *testing.T) {
	h := newHarness(t)
	email, _, _ := h.otpFor(t)
	if err := testRedis.Del(context.Background(), rds.OTPCooldownKey(email)).Err(); err != nil {
		t.Fatalf("DEL cooldown: %v", err)
	}

	// 1. A real, pending address — the only one of the three that actually
	//    gets a code.
	real := h.post(t, PathResendOTP, map[string]string{"email": email})
	if real.Code != http.StatusOK {
		t.Fatalf("real address: %d %s", real.Code, real.Body)
	}
	if got := decode[messageResponse](t, real).Message; got != msgOTPResent {
		t.Errorf("message = %q, want %q", got, msgOTPResent)
	}

	// 2. An address nobody has registered.
	unknown := h.post(t, PathResendOTP, map[string]string{"email": "nobody-" + uniqueEmail(t)})
	if unknown.Code != http.StatusOK {
		t.Fatalf("unknown address: %d %s", unknown.Code, unknown.Body)
	}

	// 3. An address that verified already, which is the case a rewrite is most
	//    likely to answer differently — there is nothing pending to resend.
	code := h.mail.await(t, 2).Secret
	if v := h.post(t, PathVerifyEmail, map[string]string{"email": email, "code": code}); v.Code != http.StatusOK {
		t.Fatalf("verify: %d %s", v.Code, v.Body)
	}
	if err := testRedis.Del(context.Background(), rds.OTPCooldownKey(email)).Err(); err != nil {
		t.Fatalf("DEL cooldown: %v", err)
	}
	alreadyVerified := h.post(t, PathResendOTP, map[string]string{"email": email})
	if alreadyVerified.Code != http.StatusOK {
		t.Fatalf("verified address: %d %s", alreadyVerified.Code, alreadyVerified.Body)
	}

	if real.Body.String() != unknown.Body.String() || real.Body.String() != alreadyVerified.Body.String() {
		t.Errorf("the three bodies are not identical:\n pending:  %s unknown:  %s verified: %s",
			real.Body, unknown.Body, alreadyVerified.Body)
	}
	// And the two that must send nothing sent nothing: only the pending
	// address's resend added a message.
	if n := h.mail.count(); n != 2 {
		t.Errorf("%d messages were dispatched, want 2 (registration + one real resend)", n)
	}
}

// Case #34: a new code resets the attempt counter and starts a new cooldown,
// and does NOT clear a lockout — or five wrong guesses could be undone by
// asking for another code.
func TestResendOTPResetsAttemptsAndKeepsTheLockout(t *testing.T) {
	h := newHarness(t)
	email, _, _ := h.otpFor(t)
	ctx := context.Background()

	if _, err := h.cache.RecordFailedAttempt(ctx, email); err != nil {
		t.Fatalf("RecordFailedAttempt: %v", err)
	}
	if err := testRedis.Del(ctx, rds.OTPCooldownKey(email)).Err(); err != nil {
		t.Fatalf("DEL cooldown: %v", err)
	}

	w := h.post(t, PathResendOTP, map[string]string{"email": email})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	if h.keyExists(t, rds.OTPAttemptsKey(email)) {
		t.Error("the attempt counter survived a new code")
	}
	if !h.keyExists(t, rds.OTPCooldownKey(email)) {
		t.Error("a new code did not start a new cooldown")
	}

	// The second code works, and is a DIFFERENT one from the first.
	second := h.mail.await(t, 2)
	first := h.mail.await(t, 1)
	if second.Secret == first.Secret {
		t.Error("the resent code is the same as the original")
	}
	v := h.post(t, PathVerifyEmail, map[string]string{"email": email, "code": second.Secret})
	if v.Code != http.StatusOK {
		t.Fatalf("the resent code was refused: %d %s", v.Code, v.Body)
	}

	// The other half of case #34, which the endpoint alone cannot show because
	// it refuses a locked caller before it ever issues a code: issuing one must
	// not clear a lockout either. If it did, five wrong guesses would be undone
	// by asking for another code and the limit would be decorative.
	locked := uniqueEmail(t)
	if err := h.cache.LockOTP(ctx, locked); err != nil {
		t.Fatalf("LockOTP: %v", err)
	}
	if err := h.cache.StoreOTP(ctx, locked, "123456", "00000000-0000-0000-0000-000000000000"); err != nil {
		t.Fatalf("StoreOTP: %v", err)
	}
	if stillLocked, err := h.cache.IsOTPLocked(ctx, locked); err != nil || !stillLocked {
		t.Errorf("IsOTPLocked = %v (err %v) after a new code was issued, want true", stillLocked, err)
	}
}

// Spec §6 and case #4: a mail outage must not fail the registration that
// already succeeded, and the OTP must still be STORED — a code that exists is
// one a user can ask to have resent.
func TestAMailFailureDoesNotFailRegistration(t *testing.T) {
	h := newHarness(t)
	h.mail.fail = errAlwaysFails

	email := uniqueEmail(t)
	w := h.registerUser(t, email, "hunter2hunter2")
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 with a broken mailer: %s", w.Code, w.Body)
	}
	h.mail.await(t, 1) // the attempt was made
	if !h.keyExists(t, rds.OTPVerifyKey(email)) {
		t.Error("otp:verify: was not written")
	}
	if !h.keyExists(t, rds.OTPCooldownKey(email)) {
		t.Error("otp:cooldown: was not written")
	}
}
