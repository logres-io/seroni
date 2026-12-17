package usecase

import (
	"errors"
	"fmt"
	"log/slog"
	"maps"

	"seroni.logres.io/go/errlog"
)

// Name is a use case's name, [a-z][a-z0-9-]*, used in logs, metrics and the audit row.
type Name struct{ v string }

// ParseName checks a use-case name.
func ParseName(s string) (Name, error) {
	if !isSlug(s) {
		return Name{}, fmt.Errorf("use case name must match [a-z][a-z0-9-]*: %q", s)
	}
	return Name{v: s}, nil
}

// MustName is [ParseName] for literals; it panics on a bad name (the seronivet analyzer reports a bad literal when the code is vetted: make vet).
func MustName(s string) Name {
	n, err := ParseName(s)
	if err != nil {
		panic(err)
	}
	return n
}

// String returns the name.
func (n Name) String() string { return n.v }

// IsZero reports whether n is the zero Name.
func (n Name) IsZero() bool { return n.v == "" }

// ErrorCode is an UPPER_SNAKE error code ([A-Z][A-Z0-9_]*).
type ErrorCode struct{ v string }

// ParseErrorCode checks an error code.
func ParseErrorCode(s string) (ErrorCode, error) {
	if s == "" || s[0] < 'A' || s[0] > 'Z' {
		return ErrorCode{}, fmt.Errorf("error code must be UPPER_SNAKE: %q", s)
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '_' {
			return ErrorCode{}, fmt.Errorf("error code must be UPPER_SNAKE: %q", s)
		}
	}
	return ErrorCode{v: s}, nil
}

// MustErrorCode is [ParseErrorCode] for literals; it panics on a bad code (the seronivet analyzer reports a bad literal when the code is vetted: make vet).
func MustErrorCode(s string) ErrorCode {
	c, err := ParseErrorCode(s)
	if err != nil {
		panic(err)
	}
	return c
}

// String returns the code.
func (c ErrorCode) String() string { return c.v }

// IsZero reports whether c is the zero ErrorCode.
func (c ErrorCode) IsZero() bool { return c.v == "" }

// Kind is what kind of failure an [Error] is; it fixes the HTTP status (write-path contract
// section 5).
type Kind int

// The kinds.
const (
	KindValidation Kind = iota + 1
	KindAuthorization
	KindNotFound
	KindConflict
	KindBusinessRule
	KindInternal
)

// String returns the kind's name as the contract writes it (VALIDATION, ...).
func (k Kind) String() string {
	switch k {
	case KindValidation:
		return "VALIDATION"
	case KindAuthorization:
		return "AUTHORIZATION"
	case KindNotFound:
		return "NOT_FOUND"
	case KindConflict:
		return "CONFLICT"
	case KindBusinessRule:
		return "BUSINESS_RULE"
	case KindInternal:
		return "INTERNAL"
	}
	return "UNKNOWN"
}

// Status returns the HTTP status of the kind.
func (k Kind) Status() int {
	switch k {
	case KindValidation:
		return 400
	case KindAuthorization:
		return 403
	case KindNotFound:
		return 404
	case KindConflict, KindBusinessRule:
		return 409
	case KindInternal:
		return 500
	}
	return 500
}

// Error is why a use case did not commit: kind, code, a message safe to show a caller, and
// string details. It also carries what the log needs and a caller never sees: where it was made
// ([Error.Origin]) and, when there is one, its cause ([Error.WithCause]). Neither is part of the
// message or of the HTTP envelope.
type Error struct {
	kind     Kind
	code     string
	message  string
	details  map[string]string
	cause    error
	origin   errlog.Origin
	reported bool
}

// newError is called by the exported constructors only, so the origin is two frames up: the
// function that called NotFound, Conflict and the rest.
func newError(kind Kind, code ErrorCode, message string) *Error {
	if code.IsZero() {
		code = ErrorCode{v: "UNSPECIFIED"}
	}
	return &Error{kind: kind, code: code.v, message: message, origin: errlog.Here(2)}
}

// Validation returns a VALIDATION error (400).
func Validation(code ErrorCode, message string) *Error {
	return newError(KindValidation, code, message)
}

// Authorization returns an AUTHORIZATION error (403).
func Authorization(code ErrorCode, message string) *Error {
	return newError(KindAuthorization, code, message)
}

// NotFound returns a NOT_FOUND error (404).
func NotFound(code ErrorCode, message string) *Error { return newError(KindNotFound, code, message) }

// StaleAggregateCode is the error code returned on an optimistic-locking conflict (HTTP 409).
var StaleAggregateCode = MustErrorCode("STALE_AGGREGATE")

// Conflict returns a CONFLICT error (409).
func Conflict(code ErrorCode, message string) *Error { return newError(KindConflict, code, message) }

// StaleAggregate returns a CONFLICT / STALE_AGGREGATE error (409) when a caller's expected version
// does not match the aggregate's stored version (current == 0 when the record does not exist yet).
func StaleAggregate(expected, current int64) *Error {
	msg := fmt.Sprintf("The record changed since version %d (current version is %d); reload and try again.", expected, current)
	if current == 0 {
		msg = fmt.Sprintf("The record does not exist yet (expected version %d).", expected)
	}
	e := newError(KindConflict, StaleAggregateCode, msg)
	e.details = map[string]string{
		"expected": fmt.Sprintf("%d", expected),
		"current":  fmt.Sprintf("%d", current),
	}
	return e
}

// BusinessRule returns a BUSINESS_RULE error (409).
func BusinessRule(code ErrorCode, message string) *Error {
	return newError(KindBusinessRule, code, message)
}

// ErrorSpec declares an expected domain failure once — its kind (which fixes the HTTP status),
// code, and summary — so both use cases ([ErrorSpec.New], [ErrorSpec.WithMessage]) and typed HTTP
// operations ([httpfw.Builder.ErrorSpec]) share a single source of truth.
type ErrorSpec struct {
	Kind    Kind
	Code    ErrorCode
	Summary string
}

// NewErrorSpec defines a shared domain error specification.
func NewErrorSpec(kind Kind, code ErrorCode, summary string) ErrorSpec {
	return ErrorSpec{Kind: kind, Code: code, Summary: summary}
}

// ErrorSpec implements httpfw.DocumentedError.
func (s ErrorSpec) ErrorSpec() (status int, code, summary string) {
	return s.Kind.Status(), s.Code.String(), s.Summary
}

// New returns a [*Error] with the spec's kind, code, and summary as its message.
func (s ErrorSpec) New() *Error {
	return newError(s.Kind, s.Code, s.Summary)
}

// WithMessage returns a [*Error] with the spec's kind and code and a custom safe message.
func (s ErrorSpec) WithMessage(message string) *Error {
	return newError(s.Kind, s.Code, message)
}

// Internal returns an INTERNAL error (500) whose message is fixed text naming the code. Give it
// what went wrong with [Error.WithCause]: the runner logs the cause, and it never reaches the
// message.
func Internal(code ErrorCode) *Error {
	e := newError(KindInternal, code, "")
	e.message = "The operation could not be completed (" + e.code + ")."
	return e
}

// internal is Internal for the runner's own codes, with the cause kept for the log and for
// errors.Is/As. It has no origin: the step's code says where the runner was.
func internal(code string, cause error) *Error {
	e := Internal(ErrorCode{v: code})
	e.cause = cause
	e.origin = errlog.Origin{}
	return e
}

// logged is internal for a failure the runner has just logged itself.
func logged(code string, cause error) *Error {
	e := internal(code, cause)
	e.reported = true
	return e
}

// WithDetails returns a copy with details.
func (e *Error) WithDetails(details map[string]string) *Error {
	c := *e
	c.details = maps.Clone(details)
	return &c
}

// Error returns "KIND CODE: message".
func (e *Error) Error() string { return e.kind.String() + " " + e.code + ": " + e.message }

// Kind returns the kind.
func (e *Error) Kind() Kind { return e.kind }

// Code returns the UPPER_SNAKE code.
func (e *Error) Code() string { return e.code }

// Message returns the message for the caller.
func (e *Error) Message() string { return e.message }

// Details returns a copy of the details (never nil).
func (e *Error) Details() map[string]string {
	if e.details == nil {
		return map[string]string{}
	}
	return maps.Clone(e.details)
}

// Status returns the HTTP status of the kind (the http layer's ServiceError).
func (e *Error) Status() int { return e.kind.Status() }

// WithCause returns a copy that carries cause: what went wrong underneath, for the log and for
// errors.Is and errors.As. The cause is never part of the message, the details or the HTTP
// envelope, so it may name what a caller must not see. A nil cause returns e.
//
//	return nil, usecase.Internal(RatesUnavailable).WithCause(err)
func (e *Error) WithCause(cause error) *Error {
	if cause == nil {
		return e
	}
	c := *e
	c.cause = cause
	return &c
}

// Unwrap returns the cause ([Error.WithCause], or what failed in the runner's step), if any.
func (e *Error) Unwrap() error { return e.cause }

// Origin returns where the error was made: the function and line that called NotFound, Conflict
// and the rest. It is zero for an INTERNAL error the runner made from a failed step, whose code
// names the step.
func (e *Error) Origin() errlog.Origin { return e.origin }

// LogFields implements errlog.Fielder: the kind, the code, the origin when there is one and the
// cause's text and type when there is one. The message and the details are for the caller and are
// not repeated here.
func (e *Error) LogFields() []slog.Attr {
	attrs := []slog.Attr{slog.String(errlog.KeyKind, e.kind.String()), slog.String(errlog.KeyCode, e.code)}
	if !e.origin.IsZero() {
		attrs = append(attrs, slog.String(errlog.KeyOrigin, e.origin.String()))
	}
	return append(attrs, errlog.Cause(e.cause)...)
}

// Reported reports whether the runner already logged this failure at ERROR (it logs every
// INTERNAL it returns), so the place that answers it does not log it again (errlog.Reported).
func (e *Error) Reported() bool { return e.reported }

func (e *Error) asReported() *Error {
	if e.reported {
		return e
	}
	c := *e
	c.reported = true
	return &c
}

// AsError returns err as an *Error when it is one (or wraps one).
func AsError(err error) (*Error, bool) { return errors.AsType[*Error](err) }

func isSlug(s string) bool {
	if s == "" || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
			return false
		}
	}
	return true
}
