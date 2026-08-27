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

// logoutBody is optional in every part: the refresh token normally arrives in
// the cookie, and a client that sends neither still logs out.
type logoutBody struct {
	RefreshToken *string `json:"refreshToken"`
}
