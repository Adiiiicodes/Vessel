package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// ── mintAfter ────────────────────────────────────────────────────────────────

// The rule the M2 lifecycle run exposed: a rotation signs strictly LATER than
// the token it replaces. Anything weaker lets a rotation reproduce a token from
// two steps back, putting a consumed credential back in play. See mintAfter.
func TestMintAfterIsStrictlyLaterThanTheTokenItReplaces(t *testing.T) {
	base := time.Date(2026, 8, 27, 19, 25, 8, 0, time.UTC)

	cases := []struct {
		name              string
		presentedIssuedAt time.Time
		now               time.Time
		want              time.Time
	}{
		{
			// The ordinary case: seconds have passed, the wall clock is already
			// past the parent, and nothing is adjusted.
			"the clock has moved on",
			base, base.Add(30 * time.Second), base.Add(30 * time.Second),
		},
		{
			// The same-second rotation mintRotated was written for.
			"same second", base, base, base.Add(time.Second),
		},
		{
			// THE ONE THAT WAS BROKEN: the parent was itself bumped into the
			// future by a previous collision, and the wall clock is behind it.
			// Signing at `now` here reproduces the grandparent exactly.
			"the parent was bumped into the future",
			base.Add(time.Second), base, base.Add(2 * time.Second),
		},
		{
			"far in the future (a clock that went backwards)",
			base.Add(time.Minute), base, base.Add(time.Minute + time.Second),
		},
	}

	for _, c := range cases {
		got := mintAfter(c.presentedIssuedAt.Unix(), c.now)
		if !got.Equal(c.want) {
			t.Errorf("%s: mintAfter = %v, want %v", c.name, got, c.want)
		}
		if !got.After(c.presentedIssuedAt) {
			t.Errorf("%s: mintAfter = %v is not strictly after the presented token's iat %v",
				c.name, got, c.presentedIssuedAt)
		}
	}
}

// ── ClientIP ─────────────────────────────────────────────────────────────────

func TestClientIPTakesTheLastForwardedEntry(t *testing.T) {
	// The header a client can write is the FRONT of the list. Caddy appends the
	// peer address it actually saw, so the last entry is the only trustworthy
	// one — and reading the first, which is the usual reading, would let this
	// caller present a new "identity" on every request and never be limited.
	r := httptest.NewRequest(http.MethodPost, PathLogin, nil)
	r.RemoteAddr = "10.0.0.9:33333"
	r.Header.Set("X-Forwarded-For", "1.2.3.4, 203.0.113.7")

	if got := ClientIP(r); got != "203.0.113.7" {
		t.Errorf("ClientIP = %q, want the LAST entry 203.0.113.7 — a spoofable first entry defeats the rate limit", got)
	}
}

func TestClientIPFallsBackToRemoteAddr(t *testing.T) {
	r := httptest.NewRequest(http.MethodPost, PathLogin, nil)
	r.RemoteAddr = "198.51.100.4:51234"

	if got := ClientIP(r); got != "198.51.100.4" {
		t.Errorf("ClientIP = %q, want 198.51.100.4 (port stripped)", got)
	}
}

func TestClientIPIgnoresEmptyForwardedEntries(t *testing.T) {
	r := httptest.NewRequest(http.MethodPost, PathLogin, nil)
	r.RemoteAddr = "10.0.0.9:1"
	r.Header.Set("X-Forwarded-For", "203.0.113.7, ")

	if got := ClientIP(r); got != "203.0.113.7" {
		t.Errorf("ClientIP = %q, want 203.0.113.7 — a trailing comma must not become the key", got)
	}
}

// ── Validation ───────────────────────────────────────────────────────────────

func strp(s string) *string { return &s }

func TestValidateRegister(t *testing.T) {
	cases := []struct {
		name    string
		body    registerBody
		wantErr bool
	}{
		{"valid", registerBody{strp("sam@example.com"), strp("hunter2hunter2"), strp("Sam")}, false},
		{"missing everything", registerBody{}, true},
		{"password too short", registerBody{strp("s@e.com"), strp("hunter2"), strp("Sam")}, true},
		{"password at the 8-char boundary", registerBody{strp("s@e.com"), strp("hunter22"), strp("Sam")}, false},
		{"password too long", registerBody{strp("s@e.com"), strp(strings.Repeat("x", 129)), strp("Sam")}, true},
		{"password at the 128-char boundary", registerBody{strp("s@e.com"), strp(strings.Repeat("x", 128)), strp("Sam")}, false},
		{"empty name", registerBody{strp("s@e.com"), strp("hunter2hunter2"), strp("")}, true},
		{"name too long", registerBody{strp("s@e.com"), strp("hunter2hunter2"), strp(strings.Repeat("n", 101))}, true},
		{"no at sign", registerBody{strp("sam.example.com"), strp("hunter2hunter2"), strp("Sam")}, true},
		{"no domain", registerBody{strp("sam@"), strp("hunter2hunter2"), strp("Sam")}, true},
		{"spaces in address", registerBody{strp("sam smith@example.com"), strp("hunter2hunter2"), strp("Sam")}, true},
		{"subdomain and plus tag", registerBody{strp("sam+tag@mail.example.co.uk"), strp("hunter2hunter2"), strp("Sam")}, false},
		{"uppercase address", registerBody{strp("Sam@Example.COM"), strp("hunter2hunter2"), strp("Sam")}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateRegister(tc.body)
			if tc.wantErr && err == nil {
				t.Fatalf("expected a validation error, got none")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("expected no error, got %+v", err.Details)
			}
			if err != nil {
				if err.Status != http.StatusBadRequest || err.Code != CodeValidation {
					t.Errorf("got %d/%s, want 400/%s", err.Status, err.Code, CodeValidation)
				}
			}
		})
	}
}

// The login schema's password bound is 1, not 8 — a user whose password
// predates the current policy must still be able to sign in.
func TestValidateLoginAcceptsAShortPassword(t *testing.T) {
	if err := validateLogin(loginBody{strp("sam@example.com"), strp("x")}); err != nil {
		t.Fatalf("a 1-character password must reach the password check, not a 400: %+v", err.Details)
	}
	if err := validateLogin(loginBody{strp("sam@example.com"), strp("")}); err == nil {
		t.Fatal("an EMPTY password is still a validation error")
	}
}

// `{}` and `{"password":""}` are different failures, and only pointer fields
// can tell them apart.
func TestValidateDistinguishesAbsentFromEmpty(t *testing.T) {
	absent := validateLogin(loginBody{Email: strp("sam@example.com")})
	if absent == nil {
		t.Fatal("an absent password must fail")
	}
	if got := errorFields(t, absent); got[0].Message != "must have required property 'password'" {
		t.Errorf("absent password reported as %q, want AJV's missing-property message", got[0].Message)
	}

	empty := validateLogin(loginBody{Email: strp("sam@example.com"), Password: strp("")})
	if empty == nil {
		t.Fatal("an empty password must fail")
	}
	if got := errorFields(t, empty); got[0].Message != "must NOT have fewer than 1 character" {
		t.Errorf("empty password reported as %q, want the singular length message", got[0].Message)
	}
}

func errorFields(t *testing.T, e *Error) []fieldError {
	t.Helper()
	errs, ok := e.Details["errors"].([]fieldError)
	if !ok || len(errs) == 0 {
		t.Fatalf("details.errors missing or empty: %+v", e.Details)
	}
	return errs
}

// ── The error envelope ───────────────────────────────────────────────────────

func TestErrorEnvelopeShape(t *testing.T) {
	w := httptest.NewRecorder()
	WriteError(w, nil, Unauthorized(msgInvalidCredentials))

	if w.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", w.Code)
	}
	// The literal the TypeScript error handler produces. Asserted as a string,
	// not decoded and re-encoded, because the client parses these bytes.
	const want = `{"error":{"code":"UNAUTHORIZED","message":"Invalid email or password"}}`
	if got := strings.TrimSpace(w.Body.String()); got != want {
		t.Errorf("body = %s\nwant   %s", got, want)
	}
	if ct := w.Header().Get("content-type"); !strings.HasPrefix(ct, "application/json") {
		t.Errorf("content-type = %q, want application/json", ct)
	}
}

func TestValidationEnvelopeCarriesFieldDetails(t *testing.T) {
	w := httptest.NewRecorder()
	WriteError(w, nil, validateRegister(registerBody{}))

	var got struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Details struct {
				Errors []fieldError `json:"errors"`
			} `json:"details"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Error.Code != CodeValidation || got.Error.Message != "Request validation failed" {
		t.Errorf("got %s/%q, want VALIDATION_ERROR/Request validation failed", got.Error.Code, got.Error.Message)
	}
	if len(got.Error.Details.Errors) != 3 {
		t.Errorf("got %d field errors, want 3 (email, password, name)", len(got.Error.Details.Errors))
	}
}

// ── Small things that are easy to get wrong ──────────────────────────────────

// JavaScript's toISOString() always emits three decimal places; Go's
// RFC3339Nano drops trailing zeros. The frontend compares and formats this
// string, so the two services must produce the same one for the same row.
func TestISOTimeMatchesJavaScriptToISOString(t *testing.T) {
	cases := map[string]time.Time{
		"2026-08-27T14:30:00.000Z": time.Date(2026, 8, 27, 14, 30, 0, 0, time.UTC),
		"2026-08-27T14:30:00.123Z": time.Date(2026, 8, 27, 14, 30, 0, 123000000, time.UTC),
		// A non-UTC row must be converted, not annotated with an offset.
		"2026-08-27T09:00:00.000Z": time.Date(2026, 8, 27, 14, 30, 0, 0, time.FixedZone("IST", 5*3600+1800)),
	}
	for want, in := range cases {
		if got := isoTime(in); got != want {
			t.Errorf("isoTime(%v) = %q, want %q", in, got, want)
		}
	}
}

// bcrypt reads at most 72 bytes and node truncates there silently. Go's bcrypt
// does not — so this function is the only thing keeping a 128-character
// password working across the two implementations.
func TestTruncateForBcrypt(t *testing.T) {
	short := "hunter2hunter2"
	if got := string(truncateForBcrypt(short)); got != short {
		t.Errorf("a short password must pass through unchanged, got %q", got)
	}
	long := strings.Repeat("a", 100)
	if got := truncateForBcrypt(long); len(got) != 72 {
		t.Errorf("truncated to %d bytes, want 72", len(got))
	}
	// BYTES, not runes: node truncates the UTF-8 encoding, so a multi-byte
	// character straddling the boundary is cut in the same place by both.
	multi := strings.Repeat("é", 40) // 80 bytes
	if got := truncateForBcrypt(multi); len(got) != 72 {
		t.Errorf("truncated a multi-byte password to %d bytes, want 72", len(got))
	}
}

// A password hashed here must verify here — the cost is fixed at 12 because
// every hash already in the users table was written at that cost by node.
func TestPasswordRoundTripAtCost12(t *testing.T) {
	hash, err := hashPassword("correct horse battery staple")
	if err != nil {
		t.Fatalf("hashPassword: %v", err)
	}
	if !strings.HasPrefix(hash, "$2a$12$") {
		t.Errorf("hash prefix = %.7q, want $2a$12$ — the cost is encoded in the hash", hash)
	}
	if err := comparePassword(hash, "correct horse battery staple"); err != nil {
		t.Errorf("the password it just hashed does not verify: %v", err)
	}
	if err := comparePassword(hash, "wrong horse battery staple"); err == nil {
		t.Error("a wrong password verified")
	}
}

// A 128-character password is inside the schema's limit and outside bcrypt's.
// Without the truncation this is an error from GenerateFromPassword — a 500 on
// a registration the TypeScript service accepts.
func TestLongPasswordsHashRatherThanError(t *testing.T) {
	long := strings.Repeat("p", 128)
	hash, err := hashPassword(long)
	if err != nil {
		t.Fatalf("a 128-character password must hash, not error: %v", err)
	}
	if err := comparePassword(hash, long); err != nil {
		t.Errorf("a 128-character password must verify: %v", err)
	}
	// And it verifies against its own first 72 bytes, which is what node stores
	// for the same input. This is the interop property, not a curiosity.
	if err := comparePassword(hash, strings.Repeat("p", 72)); err != nil {
		t.Errorf("the 72-byte prefix must verify against the full password's hash: %v", err)
	}
}
