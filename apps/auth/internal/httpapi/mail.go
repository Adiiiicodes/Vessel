package httpapi

import (
	"context"
	"time"

	"vessel/apps/auth/internal/mailer"
)

// mailDispatchTimeout bounds one background delivery.
//
// It is generous — nothing waits on it — and exists only so a provider that
// accepts the connection and then says nothing cannot pin a goroutine forever.
const mailDispatchTimeout = 30 * time.Second

// dispatchMail sends off the request path, and never lets the result reach the
// caller.
//
// > [!important] TWO SEPARATE REASONS, AND THE SECOND IS THE STRONGER ONE.
//
// The first is the one spec §6 states: "a mail outage must not fail the
// registration that already succeeded". That much is achieved by swallowing the
// error, which is what `void this.sendVerificationOtp(...)` does in
// `auth.service.ts`.
//
// The second is that `forgot-password` and `resend-otp` are ANTI-ENUMERATION
// endpoints (spec §5), and awaiting delivery makes their response TIME depend
// on the thing their response BODY is careful not to reveal. A registered
// address takes an HTTPS round trip to Resend; an unknown one returns
// immediately. The bodies are identical and the timings are not, and a
// stopwatch is a perfectly good oracle. `auth.service.ts` awaits its send
// inside `forgotPassword`, so it has this measurable gap; dispatching here
// closes it, and closes it for register too, where a slow provider would
// otherwise add its latency to every account creation.
//
// The context is detached from the request on purpose: the response is written
// and the request context cancelled long before the provider answers, and a
// mail cancelled by its own success would never be sent at all.
func (h *Handler) dispatchMail(ctx context.Context, msg mailer.Message, event string) {
	if h.Mailer == nil {
		// A Handler assembled without a mailer is a programming error, not a
		// runtime condition — but it must not panic on a live path, and the
		// code or link is already in Redis either way.
		h.Log.Error("mailer_not_configured", "event", event, "to", msg.To)
		return
	}
	sendCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), mailDispatchTimeout)
	go func() {
		defer cancel()
		if err := h.Mailer.Send(sendCtx, msg); err != nil {
			// Logged and dropped. Every caller of this function has already
			// committed the state the email describes — the OTP is stored, the
			// reset token is stored — so a failed delivery is a user who must
			// ask for another one, not a user whose account is in a broken
			// state.
			h.Log.Error(event, "err", err, "to", msg.To)
		}
	}()
}
