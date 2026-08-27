package mailer

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestNewSelectsTheStubWithoutAnAPIKeyAndSaysSoAtBoot(t *testing.T) {
	var logged bytes.Buffer
	m := New(Config{From: "noreply@vessel.local"}, slog.New(slog.NewTextHandler(&logged, nil)))

	if !m.Stub() {
		t.Fatalf("New with no RESEND_API_KEY returned %T, want the log-only mailer", m)
	}
	// The boot warning is the only cheap moment to notice that no mail will be
	// sent. Its absence is the failure this asserts against.
	if !strings.Contains(logged.String(), "mailer_stub_active") {
		t.Errorf("boot log does not announce the stub: %s", logged.String())
	}
	if !strings.Contains(logged.String(), "level=WARN") {
		t.Errorf("the stub announcement must be a WARN: %s", logged.String())
	}
}

func TestNewSelectsResendWhenConfigured(t *testing.T) {
	m := New(Config{APIKey: "re_test", From: "noreply@vessel.local"}, nil)
	if m.Stub() {
		t.Fatalf("New with an API key returned %T, want the Resend mailer", m)
	}
}

// The stub's whole purpose: the credential reaches the log, at WARN, under a
// name that is greppable and unmistakable.
func TestLogMailerPrintsTheSecretAtWarn(t *testing.T) {
	var logged bytes.Buffer
	m := &LogMailer{Log: slog.New(slog.NewTextHandler(&logged, nil))}

	if err := m.Send(context.Background(), OTPMessage("sam@example.com", "483920")); err != nil {
		t.Fatalf("the stub must not fail: %v", err)
	}

	out := logged.String()
	for _, want := range []string{"mailer_stub_active", "level=WARN", "483920", "otp_code", "sam@example.com"} {
		if !strings.Contains(out, want) {
			t.Errorf("stub log is missing %q: %s", want, out)
		}
	}
}

func TestLogMailerPrintsTheResetURL(t *testing.T) {
	var logged bytes.Buffer
	m := &LogMailer{Log: slog.New(slog.NewTextHandler(&logged, nil))}
	url := "http://localhost:3001/reset-password?token=abc123"

	if err := m.Send(context.Background(), PasswordResetMessage("sam@example.com", url)); err != nil {
		t.Fatalf("the stub must not fail: %v", err)
	}
	if !strings.Contains(logged.String(), "abc123") {
		t.Errorf("stub log does not carry the reset token: %s", logged.String())
	}
	if !strings.Contains(logged.String(), "reset_url") {
		t.Errorf("stub log does not name what it printed: %s", logged.String())
	}
}

func TestResendMailerPostsTheDocumentedShape(t *testing.T) {
	type captured struct {
		auth, contentType string
		body              resendRequest
	}
	var got captured

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.auth = r.Header.Get("authorization")
		got.contentType = r.Header.Get("content-type")
		_ = json.NewDecoder(r.Body).Decode(&got.body)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"id":"a1b2"}`))
	}))
	defer srv.Close()

	m := &ResendMailer{APIKey: "re_test_key", From: "noreply@vessel.local", Endpoint: srv.URL}
	if err := m.Send(context.Background(), OTPMessage("sam@example.com", "483920")); err != nil {
		t.Fatalf("Send: %v", err)
	}

	if got.auth != "Bearer re_test_key" {
		t.Errorf("authorization = %q, want a bearer of the API key", got.auth)
	}
	if !strings.HasPrefix(got.contentType, "application/json") {
		t.Errorf("content-type = %q", got.contentType)
	}
	if got.body.From != "noreply@vessel.local" {
		t.Errorf("from = %q", got.body.From)
	}
	// `to` is an ARRAY in Resend's API. A bare string is accepted by some
	// clients and rejected by the wire format.
	if len(got.body.To) != 1 || got.body.To[0] != "sam@example.com" {
		t.Errorf("to = %v, want a one-element array", got.body.To)
	}
	if got.body.Subject != "483920 is your Microdolphin verification code" {
		t.Errorf("subject = %q", got.body.Subject)
	}
	if !strings.Contains(got.body.HTML, "483920") {
		t.Errorf("html body does not contain the code: %q", got.body.HTML)
	}
}

// A non-2xx must come back as an error the caller can log. It is swallowed
// upstream by design, but swallowed is not the same as invisible.
func TestResendMailerReportsARejection(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"message":"The vessel.local domain is not verified"}`))
	}))
	defer srv.Close()

	m := &ResendMailer{APIKey: "re_test_key", From: "noreply@vessel.local", Endpoint: srv.URL}
	err := m.Send(context.Background(), OTPMessage("sam@example.com", "483920"))
	if err == nil {
		t.Fatal("a 422 from Resend must be reported as an error")
	}
	if !strings.Contains(err.Error(), "422") || !strings.Contains(err.Error(), "not verified") {
		t.Errorf("error should carry the status and what Resend said, got %v", err)
	}
}

// The configured mailer must never write the credential to the log — only the
// stub has a reason to, and only because there is no other way to read it.
func TestResendMailerNeverLogsTheSecret(t *testing.T) {
	var logged bytes.Buffer
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	m := &ResendMailer{
		APIKey:   "re_test_key",
		From:     "noreply@vessel.local",
		Endpoint: srv.URL,
		Log:      slog.New(slog.NewTextHandler(&logged, nil)),
	}
	if err := m.Send(context.Background(), PasswordResetMessage("sam@example.com", "http://x/reset?token=SECRET-TOKEN")); err != nil {
		t.Fatalf("Send: %v", err)
	}
	if strings.Contains(logged.String(), "SECRET-TOKEN") {
		t.Errorf("the configured mailer logged a live reset token: %s", logged.String())
	}
}
