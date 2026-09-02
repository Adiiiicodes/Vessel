// Package mailer sends the two transactional emails the auth service owes its
// users: the six-digit verification code, and the password-reset link.
//
// > [!important]
// > A MAILER FAILURE MUST NEVER FAIL THE OPERATION THAT ASKED FOR THE EMAIL.
// > Spec §6 says a mail outage must not fail a registration that already
// > succeeded, and §5 says forgot-password answers 200 even when delivery
// > failed — because a 500 there would tell an attacker the address is real.
// > Every caller in this service logs and swallows what Send returns; nothing
// > surfaces it. That is a property of the CALLERS, and this package's job is
// > only to be honest about what happened.
//
// The env variable names and the message templates are the TypeScript
// service's, from `services/auth/utils/email.util.ts`. They are copied rather
// than modernised: the same account can be sent a code by either service
// during the migration, and two different-looking emails from one product
// reads as a phishing attempt.
package mailer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// SecretKind names what a message is carrying, for the stub's log line.
type SecretKind string

const (
	// SecretOTPCode is the six-digit verification code.
	SecretOTPCode SecretKind = "otp_code"
	// SecretResetURL is the whole password-reset link, token and all.
	SecretResetURL SecretKind = "reset_url"
)

// Message is one email: a recipient, a subject, an HTML body.
//
// `Secret` is the odd field, and it is deliberate. Every message this service
// sends exists to deliver exactly one value — a code or a link — and the
// log-only mailer's entire purpose is to put THAT value where a developer can
// read it. Reconstructing it by scraping the HTML body would work until
// somebody edited the template.
type Message struct {
	To      string
	Subject string
	HTML    string
	// Secret is the one value the email exists to carry. It is logged by
	// LogMailer and NEVER logged by ResendMailer.
	Secret     string
	SecretKind SecretKind
}

// Mailer delivers one message. Send is the whole interface: the callers are
// fire-and-forget, so there is nothing else for them to ask.
type Mailer interface {
	Send(ctx context.Context, msg Message) error
	// Stub reports whether this mailer only pretends to deliver. It exists so
	// the process can say so ONCE at boot rather than leaving an operator to
	// infer it from mail that never arrives.
	Stub() bool
}

// ── Templates ────────────────────────────────────────────────────────────────

// OTPMessage is `sendOtpEmail`'s subject and body, verbatim.
//
// The code is in the SUBJECT as well as the body because that is what makes it
// readable from a phone's notification without opening the mail — and because
// the TypeScript service does it, so changing it would make the two services'
// mail look like it came from two products.
func OTPMessage(to, code string) Message {
	return Message{
		To:      to,
		Subject: code + " is your Microdolphin verification code",
		HTML: `
      <p>Enter the following code to verify your email address. It expires in <strong>10 minutes</strong>.</p>
      <p style="font-size:32px;font-weight:700;letter-spacing:6px;text-align:center">` + html.EscapeString(code) + `</p>
      <p>If you didn't create a Microdolphin account, you can ignore this email.</p>
    `,
		Secret:     code,
		SecretKind: SecretOTPCode,
	}
}

// PasswordResetMessage is `sendPasswordResetEmail`'s subject and body.
func PasswordResetMessage(to, resetURL string) Message {
	return Message{
		To:      to,
		Subject: "Reset your Microdolphin password",
		HTML: `
      <p>We received a request to reset the password for your Microdolphin account.</p>
      <p>
        <a href="` + html.EscapeString(resetURL) + `" style="display:inline-block;padding:12px 24px;background:#0070f3;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">
          Reset password
        </a>
      </p>
      <p>This link expires in <strong>30 minutes</strong> and can only be used once.</p>
      <p>If you didn't request a password reset, you can safely ignore this email — your password won't change.</p>
    `,
		Secret:     resetURL,
		SecretKind: SecretResetURL,
	}
}

// ── The log-only mailer ──────────────────────────────────────────────────────

// LogMailer writes the secret to the service log instead of sending it.
//
// > [!warning] IT PRINTS A LIVE CREDENTIAL. THAT IS THE POINT, AND THE RISK.
// > A logged OTP is a working OTP and a logged reset link resets a password, so
// > this is a development affordance only. It announces itself at WARN under a
// > fixed `mailer_stub_active` message on every send, and once more at boot, so
// > a production deployment that reached this code path cannot do it quietly:
// > the alternative failure — no mail, no error, nothing in the log — is one an
// > operator finds out about from a user who never got their code.
//
// The TypeScript service does the same thing for the same reason
// (`otp_email_stub`, `password_reset_email_stub`).
type LogMailer struct{ Log *slog.Logger }

// Send logs and reports success: from the caller's point of view the message
// was handled, and there is nothing to retry.
func (m *LogMailer) Send(_ context.Context, msg Message) error {
	if m.Log == nil {
		return nil
	}
	m.Log.Warn("mailer_stub_active",
		"reason", "RESEND_API_KEY is not set — nothing was sent; the credential below is logged instead",
		"to", msg.To,
		"subject", msg.Subject,
		string(msg.SecretKind), msg.Secret,
	)
	return nil
}

// Stub is true: this mailer delivers nothing.
func (m *LogMailer) Stub() bool { return true }

// ── Resend ───────────────────────────────────────────────────────────────────

// resendEndpoint is the only URL this package talks to.
const resendEndpoint = "https://api.resend.com/emails"

// sendTimeout bounds one delivery attempt.
//
// The callers dispatch mail off the request path, so this does not delay a
// response — but an unbounded HTTP call to a third party would pin a goroutine
// for as long as that third party felt like holding the socket.
const sendTimeout = 10 * time.Second

// The retry policy, and the line it draws between the two kinds of failure.
//
// > [!important] A 5xx AND A 4xx ARE NOT THE SAME EVENT.
// > A dead socket, a timeout, a 429 or a 5xx is the PROVIDER having a bad
// > moment: the request is fine and the same bytes a moment later may well be
// > accepted. A 4xx is Resend telling us the request itself is wrong — an
// > unverified sending domain, a malformed address, a revoked key — and
// > retrying it earns the identical rejection three times, three times slower.
// > The first is worth another attempt; the second never is.
//
// Three attempts and half a second is deliberately modest. Nothing WAITS on
// this send — the callers dispatch it off the request path — but the user is
// waiting on the mail, and a policy generous enough to ride out a real outage
// would deliver a verification code well after its ten minutes were up.
const (
	defaultMaxAttempts = 3
	defaultBackoff     = 500 * time.Millisecond
)

// ResendMailer posts to Resend's REST API.
//
// A plain HTTPS POST rather than a client library: the whole surface used here
// is one endpoint, one bearer token and four JSON fields, and a dependency for
// that is a dependency to keep patched.
type ResendMailer struct {
	APIKey string
	From   string
	Log    *slog.Logger
	// Endpoint is overridden by tests. Empty means Resend's own.
	Endpoint string
	// HTTP is overridden by tests. Nil means a client with sendTimeout.
	HTTP *http.Client

	// MaxAttempts and Backoff override the retry policy; zero or less means
	// the defaults above. Tests set a tiny Backoff so that proving the policy
	// costs no wall clock.
	MaxAttempts int
	Backoff     time.Duration
}

// resendRequest is Resend's `POST /emails` body.
type resendRequest struct {
	From    string   `json:"from"`
	To      []string `json:"to"`
	Subject string   `json:"subject"`
	HTML    string   `json:"html"`
}

// Send delivers one message, and returns an error describing what Resend said.
//
// It never logs `msg.Secret`. The stub logs the credential because that is the
// only way to read it in development; a configured mailer has no such excuse,
// and a production log full of live OTPs is a credential store nobody meant to
// create.
func (m *ResendMailer) Send(ctx context.Context, msg Message) error {
	// Reachable only by assembling this struct by hand — New selects the stub
	// on an empty key — but an explicit refusal beats putting a bare `Bearer `
	// on the wire and reporting Resend's 401 as if a real key had been
	// rejected.
	if strings.TrimSpace(m.APIKey) == "" {
		return errors.New("resend mailer has no API key: set RESEND_API_KEY, " +
			"or leave it unset and mailer.New selects the log-only mailer")
	}

	body, err := json.Marshal(resendRequest{
		From:    m.From,
		To:      []string{msg.To},
		Subject: msg.Subject,
		HTML:    msg.HTML,
	})
	if err != nil {
		return fmt.Errorf("encode resend request: %w", err)
	}

	attempts := m.MaxAttempts
	if attempts <= 0 {
		attempts = defaultMaxAttempts
	}
	backoff := m.Backoff
	if backoff <= 0 {
		backoff = defaultBackoff
	}

	var last error
	for attempt := 1; ; attempt++ {
		retryable, err := m.attempt(ctx, msg, body)
		if err == nil {
			return nil
		}
		last = err
		if !retryable || attempt >= attempts {
			return last
		}
		if m.Log != nil {
			// The address and the attempt number, never the body and never the
			// key: this line is written on the unhappy path, which is exactly
			// where a log accidentally becomes a credential store.
			m.Log.Warn("email_send_retrying",
				"to", msg.To, "attempt", attempt, "attempts", attempts, "err", err)
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("resend: %w after %d attempt(s); last failure: %v",
				ctx.Err(), attempt, last)
		case <-time.After(backoff):
		}
	}
}

// attempt makes ONE delivery attempt and reports whether trying again could
// plausibly help.
//
// The timeout is PER ATTEMPT. A single deadline across all three would let one
// slow attempt eat the budget of the retries meant to rescue it, which is the
// same as having no retries at all on precisely the failure they were added
// for.
func (m *ResendMailer) attempt(ctx context.Context, msg Message, body []byte) (retryable bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, sendTimeout)
	defer cancel()

	endpoint := m.Endpoint
	if endpoint == "" {
		endpoint = resendEndpoint
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return false, fmt.Errorf("build resend request: %w", err)
	}
	req.Header.Set("authorization", "Bearer "+m.APIKey)
	req.Header.Set("content-type", "application/json")

	client := m.HTTP
	if client == nil {
		client = &http.Client{Timeout: sendTimeout}
	}
	resp, err := client.Do(req)
	if err != nil {
		// A transport error names the METHOD and the URL and nothing else —
		// net/http never puts headers in it — so this cannot carry the key.
		return true, fmt.Errorf("resend request: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	// Read the body even on success and even when discarding it: an unread
	// body is a connection that cannot be reused.
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Resend's errors are JSON with a `message`, but a proxy or an outage
		// can return anything; the raw body is truncated into the error rather
		// than parsed, so a 502 from something in the middle is still legible.
		err := fmt.Errorf("resend returned %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
		return resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests, err
	}
	if m.Log != nil {
		m.Log.Info("email_sent", "to", msg.To, "subject", msg.Subject)
	}
	return false, nil
}

// Stub is false: this mailer really sends.
func (m *ResendMailer) Stub() bool { return false }

// ── Construction ─────────────────────────────────────────────────────────────

// Config is the mailer's slice of the environment.
type Config struct {
	// APIKey is RESEND_API_KEY. Empty selects the log-only mailer — the same
	// switch `email.util.ts` makes, so a developer's environment needs no
	// third-party account to exercise the whole flow.
	APIKey string
	// From is RESEND_FROM_EMAIL, and must be a domain verified in Resend.
	From string
}

// New returns the mailer the configuration selects, and logs WHICH ONE at boot.
//
// The boot line is not decoration. The failure mode this package can produce is
// silent — mail that is never sent, by a service that reports no error — and
// the one moment it can be caught cheaply is startup.
func New(cfg Config, log *slog.Logger) Mailer {
	if strings.TrimSpace(cfg.APIKey) == "" {
		if log != nil {
			log.Warn("mailer_stub_active",
				"reason", "RESEND_API_KEY is not set: NO EMAIL WILL BE SENT",
				"effect", "verification codes and password-reset links are written to this log instead",
				"fix", "set RESEND_API_KEY and RESEND_FROM_EMAIL to deliver mail",
			)
		}
		return &LogMailer{Log: log}
	}
	if log != nil {
		log.Info("mailer ready", "provider", "resend", "from", cfg.From)
	}
	return &ResendMailer{APIKey: cfg.APIKey, From: cfg.From, Log: log}
}
