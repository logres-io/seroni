package httpfw

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"reflect" //nolint:forbidigo // the JSON edge, as in ops.go
	"slices"
	"strconv"
	"strings"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw/openapi"
	"seroni.logres.io/go/trace"
)

// reqState is what the dispatcher keeps about one request, reached through the request's context.
type reqState struct {
	correlation fw.CorrelationID
	route       string // the matched pattern, "(spa)" or "" (unmatched)
	maxBody     int64
	logger      *slog.Logger
	cx          fw.Context
	hasCx       bool
	acceptForms bool            // the matched route was registered with AcceptForms
	openToHeld  bool            // the matched route was registered with OpenToHeldClients
	draining    <-chan struct{} // closed when the server's shutdown begins (Draining)
	span        *trace.Span     // the request's SERVER span; one that does nothing without a tracer
	dispatcher  *Dispatcher     // the dispatcher serving the request, for CallOperation
	cutOff      bool            // the response failed after it began: ServeHTTP aborts it
	sampled     bool            // the caller's traceparent said sampled; honoured once the caller is verified
}

type stateKey struct{}

func stateOf(r *http.Request) *reqState {
	if st, ok := r.Context().Value(stateKey{}).(*reqState); ok {
		return st
	}
	panic("httpfw: the request did not come through the framework's dispatcher")
}

// RouteOpenToHeldClients reports whether the matched route was registered with
// [OpenToHeldClients]. A ContextResolver's gate reads it; false outside the framework's dispatcher.
func RouteOpenToHeldClients(r *http.Request) bool {
	if st, ok := r.Context().Value(stateKey{}).(*reqState); ok {
		return st.openToHeld
	}
	return false
}

// CorrelationID returns the request's correlation id: the valid X-Correlation-Id the caller sent,
// else a generated one.
func CorrelationID(r *http.Request) fw.CorrelationID { return stateOf(r).correlation }

// neverDraining is the drain signal of a dispatcher that no server runs (Compile in a test).
var neverDraining = make(chan struct{})

// Draining returns a channel that is closed when the server begins to shut down, before it waits for
// the requests in flight ([Server.BeforeDrain]). A handler that keeps its response open (a stream)
// selects on it and ends, so it does not hold the drain. Outside a [Server] (for example in a plain
// httptest handler or a compiled dispatcher without a server) it is never closed.
func Draining(r *http.Request) <-chan struct{} {
	if st, ok := r.Context().Value(stateKey{}).(*reqState); ok && st.draining != nil {
		return st.draining
	}
	return neverDraining
}

// RoutePattern returns the pattern of the matched route ("/orders/{id}"), "" when none matched.
func RoutePattern(r *http.Request) string {
	if p := stateOf(r).route; p != "(spa)" {
		return p
	}
	return ""
}

// ContextOf returns the fw.Context the ContextResolver produced for a route that requires one; it
// panics on a route that does not (a programming error caught by the first test).
func ContextOf(r *http.Request) fw.Context {
	st := stateOf(r)
	if !st.hasCx {
		panic("httpfw: this route was not registered with HandleContext, RequiresContext or a permission")
	}
	return st.cx
}

// ContextIfAny returns the fw.Context the ContextResolver produced for a route that requires one,
// and false on a request that has none (global middleware, which runs before context resolution,
// and routes registered without RequiresContext). Middleware that works with and without a
// context, such as the rate limiter's key resolvers, uses it instead of [ContextOf].
func ContextIfAny(r *http.Request) (fw.Context, bool) {
	st := stateOf(r)
	return st.cx, st.hasCx
}

// QueryValue returns the first value of a query parameter. A malformed percent-escape in the query
// is a 400 VALIDATION failure.
func QueryValue(r *http.Request, name string) (string, bool, error) {
	vs, err := QueryValues(r, name)
	if err != nil || len(vs) == 0 {
		return "", false, err
	}
	return vs[0], true, nil
}

// QueryValues returns every value of a query parameter, in order.
func QueryValues(r *http.Request, name string) ([]string, error) {
	var out []string
	raw := r.URL.RawQuery
	for pair := range strings.SplitSeq(raw, "&") {
		if pair == "" {
			continue
		}
		k, v, _ := strings.Cut(pair, "=")
		dk, ok1 := decodeSegment(k, true)
		dv, ok2 := decodeSegment(v, true)
		if !ok1 || !ok2 {
			return nil, NewError(http.StatusBadRequest, "VALIDATION", "request is invalid",
				Detail{"query", "INVALID_ENCODING: contains an invalid percent-escape"})
		}
		if dk == name {
			out = append(out, dv)
		}
	}
	return out, nil
}

// jsonOptions decode a request body strictly: unknown members, duplicate names and wrong-case
// names are refused (HTTP contract section 7), and so is a string outside the declared values of an
// [openapi.EnumValuer] field, as Jackson refuses an unknown enum constant (friction G76-6).
var jsonOptions = json.JoinOptions(
	json.RejectUnknownMembers(true),
	json.WithUnmarshalers(json.UnmarshalFromFunc(unmarshalEnum)),
)

var errNotInEnum = errors.New("not one of the declared values")

// unmarshalEnum checks a JSON string against the values of the enum type it is decoded into, so a
// body field of an EnumValuer type cannot hold a value its type does not declare, with or without a
// validate.OneOf rule. A JSON null leaves the zero value (a validate rule decides if that is
// acceptable, as for any field); any other kind than a string is a wrong type.
func unmarshalEnum(dec *jsontext.Decoder, v openapi.EnumValuer) error {
	if !isStringEnum(v) {
		return errNotInEnum // an EnumValuer that is not a string type has no JSON form here
	}
	kind := dec.PeekKind()
	if kind == jsontext.KindNull {
		return dec.SkipValue()
	}
	if kind != jsontext.KindString {
		if err := dec.SkipValue(); err != nil {
			return err
		}
		return errNotInEnum
	}
	var s string
	if err := json.UnmarshalDecode(dec, &s); err != nil {
		return err
	}
	if !slices.Contains(v.EnumValues(), s) {
		return errNotInEnum
	}
	setEnum(v, s)
	return nil
}

// isStringEnum reports whether v is a pointer to a string-kinded type.
//
//nolint:forbidigo // the JSON edge: an enum type is stored through its pointer
func isStringEnum(v openapi.EnumValuer) bool {
	rv := reflect.ValueOf(v)
	return rv.Kind() == reflect.Pointer && rv.Elem().Kind() == reflect.String
}

// setEnum stores s in the string-kinded type v points to (checked by isStringEnum).
//
//nolint:forbidigo // the JSON edge
func setEnum(v openapi.EnumValuer, s string) { reflect.ValueOf(v).Elem().SetString(s) }

// readBody reads the request body up to the limit; one over it is a 413.
func readBody(r *http.Request) ([]byte, error) {
	limit := stateOf(r).maxBody
	if r.ContentLength > limit {
		return nil, NewError(http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body is too large")
	}
	b, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, limit))
	var tooBig *http.MaxBytesError
	switch {
	case errors.As(err, &tooBig):
		return nil, NewError(http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body is too large")
	case err != nil:
		if r.Context().Err() != nil {
			return nil, r.Context().Err()
		}
		return nil, NewError(http.StatusBadRequest, "VALIDATION", "the request body could not be read")
	}
	return b, nil
}

// ReadBody reads the whole request body, up to http.max-body-bytes: a body over the limit is a 413
// PAYLOAD_TOO_LARGE error, a body that cannot be read a 400 VALIDATION one. For a handler that
// needs the exact bytes (a signature is computed over them) rather than a decoded value. The
// request must have come through the framework's server, which is where the limit is set: with any
// other *http.Request it panics.
func ReadBody(r *http.Request) ([]byte, error) { return readBody(r) }

// requireJSON refuses a request whose content type is not application/json.
func requireJSON(r *http.Request) error {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mt != "application/json" {
		return NewError(http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "content type must be application/json")
	}
	return nil
}

// DecodeJSON reads the request body as a T: 415 unless the content type is application/json, 413
// over the body limit, and 400 VALIDATION with one INVALID_JSON detail (the path of the member,
// never its value) for malformed JSON, a wrong type or an unknown member. It does not validate T;
// typed operations do that with their validator. The request must have come through the
// framework's server (the body limit is set there): with any other *http.Request it panics.
func DecodeJSON[T any](r *http.Request) (T, error) {
	var v T
	if err := requireJSON(r); err != nil {
		return v, err
	}
	b, err := readBody(r)
	if err != nil {
		return v, err
	}
	if err := json.Unmarshal(b, &v, jsonOptions); err != nil {
		return v, invalidJSON(err)
	}
	return v, nil
}

// invalidJSON turns a decode failure into a 400 with one INVALID_JSON detail whose message never
// echoes the offending value.
func invalidJSON(err error) *Error {
	field, message, code := "body", "invalid JSON", "INVALID_JSON"
	if se, ok := errors.AsType[*json.SemanticError](err); ok {
		field = pointerPath(string(se.JSONPointer))
		switch {
		case se.Err != nil && hasCode(se.Err):
			// a value type refused its text with a code of its own (the measure types): report that
			// code and message at the property's path, as Java's Json.toValidation does
			ce, _ := errors.AsType[codedError](se.Err)
			code, message = ce.Code(), ce.Message()
		case errors.Is(se.Err, json.ErrUnknownName):
			message = "unknown property"
		case se.Err != nil && strings.Contains(se.Err.Error(), "cannot be null"):
			message = "must not be null"
		default:
			message = "wrong type or format"
		}
	} else if sy, ok := errors.AsType[*jsontext.SyntacticError](err); ok {
		field = pointerPath(string(sy.JSONPointer))
		message = "malformed JSON"
		if errors.Is(sy.Err, io.ErrUnexpectedEOF) {
			message = "unexpected end of input"
		}
	}
	return NewError(http.StatusBadRequest, "VALIDATION", "request is invalid", Detail{field, code + ": " + message})
}

// codedError is what a value type returns from UnmarshalJSON or UnmarshalText when it refuses its
// input with a code of its own (the measure packages' *decimal.Error).
type codedError interface {
	error
	Code() string
	Message() string
}

func hasCode(err error) bool {
	_, ok := errors.AsType[codedError](err)
	return ok
}

// pointerPath turns a JSON Pointer (/a/b/1) into the framework's field path (a.b[1]); the root is
// "body".
func pointerPath(p string) string {
	if p == "" {
		return "body"
	}
	var sb strings.Builder
	for part := range strings.SplitSeq(strings.TrimPrefix(p, "/"), "/") {
		part = strings.NewReplacer("~1", "/", "~0", "~").Replace(part)
		if _, err := strconv.Atoi(part); err == nil {
			sb.WriteString("[" + part + "]")
			continue
		}
		if sb.Len() > 0 {
			sb.WriteByte('.')
		}
		sb.WriteString(part)
	}
	if sb.Len() == 0 {
		return "body"
	}
	return sb.String()
}

func loggerOf(r *http.Request) *slog.Logger { return stateOf(r).logger }

// canceled reports a request the client abandoned: nothing can be written to it.
func canceled(r *http.Request, err error) bool {
	return r.Context().Err() != nil && errors.Is(err, context.Canceled)
}
