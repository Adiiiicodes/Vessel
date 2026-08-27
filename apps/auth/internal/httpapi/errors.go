// Package httpapi is the auth service's HTTP surface: the router, the JSON
// helpers, and the error envelope.
//
// > [!important]
// > THE RESPONSE SHAPES ARE NOT THIS PACKAGE'S TO CHOOSE. The frontend types
// > against `AuthContract` in the TypeScript API, and this service is replacing
// > the implementation behind that contract, not the contract. A field renamed
// > here is a frontend that stops compiling; an error `code` changed here is a
// > client branch that stops firing.
//
// docs/specs/auth.md §5 (error shapes), §8 (the case table) and §9 (success
// bodies) are what these handlers implement.
package httpapi

import (
	"encoding/json"
	"log/slog"
	"net/http"
)

// The error codes, verbatim from `packages/shared/src/errors/http-errors.ts`
// and pinned by spec §5. They travel to the client and are branched on there.
const (
	CodeValidation      = "VALIDATION_ERROR"
	CodeBadRequest      = "BAD_REQUEST"
	CodeUnauthorized    = "UNAUTHORIZED"
	CodeConflict        = "CONFLICT"
	CodeTooManyRequests = "TOO_MANY_REQUESTS"
	CodeInternal        = "INTERNAL_ERROR"
)

// Error is an error that knows what the client should be told.
//
// Every handler returns one of these or nil; `handle` below is what turns it
// into a response. Handlers do not write error responses themselves, so there
// is exactly one place where the envelope's shape is decided.
type Error struct {
	Status  int
	Code    string
	Message string
	// Details is the optional third member of the envelope. Only validation
	// failures populate it — every other error in this service is deliberately
	// terse, and three of them (spec §5) are deliberately UNHELPFUL.
	Details map[string]any
	// Cause never reaches the client. It is logged.
	Cause error
}

func (e *Error) Error() string { return e.Message }
func (e *Error) Unwrap() error { return e.Cause }

// Unauthorized is 401. The message is frequently a lie by omission, on purpose:
// login returns the SAME text for an unknown address, a wrong password and an
// OAuth-only account, because a more accurate message tells an attacker which
// addresses are registered.
func Unauthorized(msg string) *Error {
	return &Error{Status: http.StatusUnauthorized, Code: CodeUnauthorized, Message: msg}
}

// Conflict is 409 — used by registration alone, which cannot hide a duplicate
// email (spec §5: the enumeration is inherent to the operation).
func Conflict(msg string) *Error {
	return &Error{Status: http.StatusConflict, Code: CodeConflict, Message: msg}
}

// BadRequest is 400 with the BAD_REQUEST code, for a body that is not a body.
// A body that IS a body but fails a field rule gets Validation instead.
func BadRequest(msg string) *Error {
	return &Error{Status: http.StatusBadRequest, Code: CodeBadRequest, Message: msg}
}

// TooManyRequests is 429.
func TooManyRequests(msg string) *Error {
	return &Error{Status: http.StatusTooManyRequests, Code: CodeTooManyRequests, Message: msg}
}

// Internal is 500. The message the client sees is fixed; the cause is logged.
func Internal(err error) *Error {
	return &Error{
		Status:  http.StatusInternalServerError,
		Code:    CodeInternal,
		Message: "An unexpected error occurred",
		Cause:   err,
	}
}

// envelope is the wire shape, from `plugins/error-handler.ts`:
//
//	{"error":{"code":"UNAUTHORIZED","message":"Invalid email or password"}}
type envelope struct {
	Error envelopeBody `json:"error"`
}

type envelopeBody struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

// WriteJSON writes a value as the whole response body.
func WriteJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// WriteError renders an *Error (or an unknown error, as a 500).
func WriteError(w http.ResponseWriter, log *slog.Logger, err error) {
	apiErr, ok := err.(*Error)
	if !ok {
		apiErr = Internal(err)
	}
	// A 5xx is a surprise and is logged as one; a 4xx is an expected path this
	// service handles many times a minute, and logging it at error level would
	// make a password typo look like an incident.
	if apiErr.Status >= 500 && log != nil {
		log.Error("request failed", "code", apiErr.Code, "err", apiErr.Cause)
	}
	WriteJSON(w, apiErr.Status, envelope{Error: envelopeBody{
		Code:    apiErr.Code,
		Message: apiErr.Message,
		Details: apiErr.Details,
	}})
}

// handlerFunc is a handler that may fail. Returning the error rather than
// writing it is what keeps every error response in this service identical in
// shape — a handler cannot forget the envelope, because it never writes one.
type handlerFunc func(http.ResponseWriter, *http.Request) error

func handle(log *slog.Logger, fn handlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			WriteError(w, log, err)
		}
	}
}
