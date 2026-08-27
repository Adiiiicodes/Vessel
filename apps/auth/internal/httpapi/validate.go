package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"unicode/utf8"
)

// maxBodyBytes matches Fastify's default `bodyLimit`. A registration body is a
// few hundred bytes; anything near this is either a bug or an attempt to make
// the process allocate.
const maxBodyBytes = 1 << 20 // 1 MiB

// emailPattern is ajv-formats' `email` regex, copied rather than improved.
//
// The TypeScript service validates `format: 'email'` with this exact pattern,
// and the two services must agree on which addresses exist: an address the Go
// service rejects and the TS service accepts is an account that can be created
// through one door and never logged into through the other.
var emailPattern = regexp.MustCompile(
	"(?i)^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$",
)

// fieldError mirrors one entry of the `details.errors` array that
// `plugins/error-handler.ts` builds out of AJV's output. The strings are AJV's
// own, because a client that renders `message` verbatim should not see the
// wording change underneath it when the implementation language does.
type fieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

// validation collects field failures and renders the 400 the TS API renders.
type validation struct {
	errs []fieldError
}

func (v *validation) add(field, message string) {
	v.errs = append(v.errs, fieldError{Field: field, Message: message})
}

// required checks presence, reporting AJV's missing-property shape — where the
// `field` is the bare property name, not a JSON pointer.
func (v *validation) required(name string, present bool) bool {
	if !present {
		v.add(name, "must have required property '"+name+"'")
	}
	return present
}

// str applies minLength/maxLength. Lengths are counted in runes; AJV counts
// UTF-16 code units, so the two disagree only for astral-plane characters in a
// name within one character of the 100-rune limit.
func (v *validation) str(name, value string, minLen, maxLen int) {
	n := utf8.RuneCountInString(value)
	switch {
	case n < minLen:
		v.add("/"+name, plural("must NOT have fewer than %d character%s", minLen))
	case n > maxLen:
		v.add("/"+name, plural("must NOT have more than %d character%s", maxLen))
	}
}

func (v *validation) email(name, value string) {
	if !emailPattern.MatchString(value) {
		v.add("/"+name, `must match format "email"`)
	}
}

// Err returns the 400 to send, or nil when everything passed.
func (v *validation) Err() *Error {
	if len(v.errs) == 0 {
		return nil
	}
	// The message is fixed and the specifics live in `details` — exactly what
	// `error-handler.ts` does, so a client can keep showing one banner and
	// highlight fields from the array.
	return &Error{
		Status:  http.StatusBadRequest,
		Code:    CodeValidation,
		Message: "Request validation failed",
		Details: map[string]any{"errors": v.errs},
	}
}

func plural(format string, n int) string {
	s := "s"
	if n == 1 {
		s = ""
	}
	return fmt.Sprintf(format, n, s)
}

// ── Request bodies ───────────────────────────────────────────────────────────
//
// Every field is a POINTER so "absent" and "present but empty" are different
// things. `{"password":""}` must fail with a length error and `{}` with a
// missing-property error, which is what the TypeScript service reports, and a
// non-pointer string cannot tell the two apart.

type registerBody struct {
	Email    *string `json:"email"`
	Password *string `json:"password"`
	Name     *string `json:"name"`
}

type loginBody struct {
	Email    *string `json:"email"`
	Password *string `json:"password"`
}

// decodeJSON reads a request body. A body that is not JSON is a BAD_REQUEST,
// not a VALIDATION_ERROR: nothing was validated, because nothing parsed.
func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) *Error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return BadRequest("Request body is too large")
		}
		return BadRequest("Could not read the request body")
	}
	if len(raw) == 0 {
		// An absent body is an empty object. The endpoints that can accept one
		// (refresh, whose token normally arrives in a cookie) then see all-nil
		// fields; the ones that cannot fail on required properties, which is a
		// better error than "unexpected end of JSON input".
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return BadRequest("Request body must be valid JSON")
	}
	return nil
}

// validateRegister mirrors `RegisterBodySchema` in `auth.dto.ts`.
func validateRegister(b registerBody) *Error {
	v := &validation{}
	if v.required("email", b.Email != nil) {
		v.str("email", *b.Email, 0, 255)
		v.email("email", *b.Email)
	}
	if v.required("password", b.Password != nil) {
		v.str("password", *b.Password, 8, 128)
	}
	if v.required("name", b.Name != nil) {
		v.str("name", *b.Name, 1, 100)
	}
	return v.Err()
}

// validateLogin mirrors `LoginBodySchema`.
//
// The password bound is 1, not 8: the login schema deliberately does not
// enforce the registration policy, because a user whose password predates a
// policy change must still be able to sign in — and because a 400 that only
// fires for short passwords tells an attacker the minimum length is not what
// they thought.
func validateLogin(b loginBody) *Error {
	v := &validation{}
	if v.required("email", b.Email != nil) {
		v.str("email", *b.Email, 0, 255)
		v.email("email", *b.Email)
	}
	if v.required("password", b.Password != nil) {
		v.str("password", *b.Password, 1, 128)
	}
	return v.Err()
}

// pattern applies AJV's `pattern` keyword, and reports it the way AJV does —
// the regex itself, quoted, in the message. It is not a friendly message, and
// it is the one the TypeScript service produces for the same body.
func (v *validation) pattern(name, value string, re *regexp.Regexp) {
	if !re.MatchString(value) {
		v.add("/"+name, `must match pattern "`+re.String()+`"`)
	}
}

// otpPattern is `VerifyEmailBodySchema`'s `^[0-9]{6}$`.
//
// It is what stops a code of `123456 ` or `12345٦` reaching the comparison —
// which would fail anyway, but would burn one of the five attempts a real user
// gets, and the lockout is per ACCOUNT rather than per caller.
var otpPattern = regexp.MustCompile(`^[0-9]{6}$`)

// logoutBody is optional in every part: the refresh token normally arrives in
// the cookie, and a client that sends neither still logs out.
type logoutBody struct {
	RefreshToken *string `json:"refreshToken"`
}

type verifyEmailBody struct {
	Email *string `json:"email"`
	Code  *string `json:"code"`
}

type resendOTPBody struct {
	Email *string `json:"email"`
}

type forgotPasswordBody struct {
	Email *string `json:"email"`
}

type resetPasswordBody struct {
	Token       *string `json:"token"`
	NewPassword *string `json:"newPassword"`
}

// validateVerifyEmail mirrors `VerifyEmailBodySchema`.
func validateVerifyEmail(b verifyEmailBody) *Error {
	v := &validation{}
	if v.required("email", b.Email != nil) {
		v.str("email", *b.Email, 0, 255)
		v.email("email", *b.Email)
	}
	if v.required("code", b.Code != nil) {
		v.str("code", *b.Code, 6, 6)
		v.pattern("code", *b.Code, otpPattern)
	}
	return v.Err()
}

// validateResendOTP mirrors `ResendOtpBodySchema`.
func validateResendOTP(b resendOTPBody) *Error {
	v := &validation{}
	if v.required("email", b.Email != nil) {
		v.str("email", *b.Email, 0, 255)
		v.email("email", *b.Email)
	}
	return v.Err()
}

// validateForgotPassword mirrors `ForgotPasswordBodySchema`.
//
// The 400 for a malformed address is the ONE way this endpoint can answer with
// something other than its neutral 200 — and it leaks nothing, because it is a
// judgement about the string, not about whether it names an account.
func validateForgotPassword(b forgotPasswordBody) *Error {
	v := &validation{}
	if v.required("email", b.Email != nil) {
		v.str("email", *b.Email, 0, 255)
		v.email("email", *b.Email)
	}
	return v.Err()
}

// validateResetPassword mirrors `ResetPasswordBodySchema`.
//
// `newPassword` gets registration's 8-character floor rather than login's 1:
// this endpoint WRITES a password, and a reset that could set a weaker one than
// registration allows is a policy with a side door.
func validateResetPassword(b resetPasswordBody) *Error {
	v := &validation{}
	if v.required("token", b.Token != nil) {
		v.str("token", *b.Token, 1, 256)
	}
	if v.required("newPassword", b.NewPassword != nil) {
		v.str("newPassword", *b.NewPassword, 8, 128)
	}
	return v.Err()
}
