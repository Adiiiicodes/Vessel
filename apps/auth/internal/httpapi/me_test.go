package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// get issues an authenticated GET through the real router.
func (h *harness) get(t *testing.T, path string, opts ...reqOpt) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, path, nil)
	r.Header.Set("User-Agent", "vessel-auth-test")
	r.Header.Set("X-Forwarded-For", freshIP())
	for _, o := range opts {
		o(r)
	}
	w := httptest.NewRecorder()
	h.router.ServeHTTP(w, r)
	return w
}

// ── GET /auth/me ─────────────────────────────────────────────────────────────

// The shape is the contract. The frontend reads `{ user: User }` from this
// endpoint and from register and login, and stores one value from all three, so
// this asserts the WRAPPER as well as the fields.
func TestMeReturnsTheProfileWrappedAsUser(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	reg := h.registerUser(t, email, "hunter2hunter2")
	if reg.Code != http.StatusCreated {
		t.Fatalf("register: %d %s", reg.Code, reg.Body)
	}
	registered := decode[authResponse](t, reg)

	w := h.get(t, PathMe, withBearer(registered.Tokens.AccessToken))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", w.Code, w.Body)
	}
	got := decode[meResponse](t, w)

	if got.User != registered.User {
		t.Errorf("/auth/me returned %+v, want the register payload's user %+v",
			got.User, registered.User)
	}
	// Lowercased, because profileOf normalises exactly as `User.toProfileDto()`
	// did: the address is stored as typed and PRESENTED folded, so two clients
	// cannot disagree about whether the signed-in user is Ada@x or ada@x.
	if got.User.ID == "" || got.User.Email != strings.ToLower(email) {
		t.Errorf("profile does not identify the caller: %+v", got.User)
	}
	if got.User.EmailVerified {
		t.Error("a freshly registered account is not email-verified")
	}
}

// It reflects state written elsewhere — this is the call a client makes on page
// load to find out what changed while it was away.
func TestMeReflectsEmailVerification(t *testing.T) {
	h := newHarness(t)
	email, userID, code := h.otpFor(t)

	if w := h.post(t, PathVerifyEmail, map[string]string{"email": email, "code": code}); w.Code != http.StatusOK {
		t.Fatalf("verify-email: %d %s", w.Code, w.Body)
	}
	pair, _ := h.loginAs(t, email, "hunter2hunter2")

	got := decode[meResponse](t, h.get(t, PathMe, withBearer(pair.AccessToken)))
	if !got.User.EmailVerified {
		t.Errorf("emailVerified = false after verify-email (user %s)", userID)
	}
}

// The guard, not the handler, and all three of its refusals — because this is
// the route a client hits on every page load, so its 401 is the one a session
// actually ends on.
func TestMeRefusesEveryUnauthenticatedShape(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	reg := h.registerUser(t, email, "hunter2hunter2")
	pair := decode[authResponse](t, reg).Tokens

	cases := []struct {
		name string
		opts []reqOpt
		want string
	}{
		{"no header", nil, msgMissingAuthHeader},
		{"not a Bearer", []reqOpt{func(r *http.Request) {
			r.Header.Set("Authorization", "Basic abc")
		}}, msgMissingAuthHeader},
		{"garbage token", []reqOpt{withBearer("a.b.c")}, msgInvalidAccess},
		{"a REFRESH token", []reqOpt{withBearer(pair.RefreshToken)}, msgInvalidAccess},
	}
	for _, c := range cases {
		w := h.get(t, PathMe, c.opts...)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s: status = %d, want 401 (%s)", c.name, w.Code, w.Body)
			continue
		}
		if got := decode[errorEnvelope](t, w).Error.Message; got != c.want {
			t.Errorf("%s: message = %q, want %q", c.name, got, c.want)
		}
	}
}

// A logout has to close this door too, or "sign out" means "sign out of
// everything except the endpoint that says who you are".
func TestMeIsRefusedAfterLogout(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	h.registerUser(t, email, "hunter2hunter2")
	pair, cookie := h.loginAs(t, email, "hunter2hunter2")

	if w := h.get(t, PathMe, withBearer(pair.AccessToken)); w.Code != http.StatusOK {
		t.Fatalf("before logout: %d %s", w.Code, w.Body)
	}
	if w := h.post(t, PathLogout, nil, withBearer(pair.AccessToken), withCookie(refreshCookieName, cookie)); w.Code != http.StatusOK {
		t.Fatalf("logout: %d %s", w.Code, w.Body)
	}

	w := h.get(t, PathMe, withBearer(pair.AccessToken))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("after logout: status = %d, want 401: %s", w.Code, w.Body)
	}
	if got := decode[errorEnvelope](t, w).Error.Message; got != msgTokenRevoked {
		t.Errorf("message = %q, want %q", got, msgTokenRevoked)
	}
}

// A token whose user row is gone is a 401, not a 500 and not a 404. The row can
// outlive the token by minutes — the account is deleted through the TypeScript
// API, which can only blocklist the deleting request's own jti.
func TestMeRefusesATokenForADeletedUser(t *testing.T) {
	h := newHarness(t)
	email := uniqueEmail(t)
	reg := h.registerUser(t, email, "hunter2hunter2")
	got := decode[authResponse](t, reg)

	if _, err := testPool.Exec(context.Background(),
		`DELETE FROM users WHERE id = $1`, got.User.ID); err != nil {
		t.Fatalf("delete user: %v", err)
	}

	w := h.get(t, PathMe, withBearer(got.Tokens.AccessToken))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401: %s", w.Code, w.Body)
	}
}
