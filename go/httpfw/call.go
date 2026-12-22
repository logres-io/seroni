package httpfw

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"seroni.logres.io/go/trace"
)

// OperationCall is the request of one in-process call of a typed operation ([CallOperation]).
type OperationCall struct {
	// Path holds the value of each path parameter, by name, not escaped.
	Path map[string]string
	// Query holds the query parameters.
	Query url.Values
	// Body is the JSON request body; nil for an operation without one.
	Body []byte
	// MaxResponse is the largest response body kept, in bytes. A larger one is dropped and the
	// result says so ([OperationResult.TooLarge]). Less than 1 keeps nothing.
	MaxResponse int64
}

// OperationResult is how the operation answered.
type OperationResult struct {
	// Status is the HTTP status.
	Status int
	// Header holds the response headers.
	Header http.Header
	// Body is the response body, empty when TooLarge.
	Body []byte
	// TooLarge is true when the body was larger than [OperationCall.MaxResponse] and was dropped.
	// The operation ran all the same.
	TooLarge bool
}

// ErrNotBound is returned by [CallOperation] for an operation that has no route in the server that
// serves the request.
var ErrNotBound = errors.New("httpfw: the operation is not bound in this server")

// CallOperation runs a typed operation's route in process, for an adapter that serves typed
// operations over another protocol (the MCP adapter). The route runs as it does for an HTTP
// request: its middleware, the permission check, the parameters, the body, the handler; a failure
// is answered and logged by the framework's error mapping, so the result always has a status and,
// for a failure, the error envelope. It runs with the Context, the correlation id and the trace of
// r, the request the adapter is serving, and with r's Authorization, User-Agent and X-Forwarded-For
// headers. Global middleware, CORS and the access log are not run again.
//
// r must be on a route that requires a context when the operation does. An application's handler
// does not call another operation this way: it calls the use case.
func CallOperation(r *http.Request, op Described, call OperationCall) (OperationResult, error) {
	outer := stateOf(r)
	d := outer.dispatcher
	if d == nil {
		return OperationResult{}, ErrNotBound
	}
	desc := op.descriptor()
	route, ok := d.operations[desc]
	if !ok {
		return OperationResult{}, ErrNotBound
	}
	if route.requiresContext && !outer.hasCx {
		return OperationResult{}, errors.New("httpfw: operation " + desc.label() + " requires a context and the calling route has none")
	}
	target, err := callTarget(route.pattern, call)
	if err != nil {
		return OperationResult{}, err
	}
	ctx, span := trace.StartKind(r.Context(), trace.Internal, "call "+desc.method+" "+desc.pattern,
		trace.String("http.route", desc.pattern))
	defer span.End()
	st := &reqState{
		correlation: outer.correlation, route: route.pattern.text, maxBody: route.maxBody, logger: outer.logger,
		draining: outer.draining, span: span, dispatcher: d,
	}
	if route.requiresContext {
		st.cx, st.hasCx = outer.cx, true
	}
	inner, err := http.NewRequestWithContext(context.WithValue(ctx, stateKey{}, st), desc.method, target, bytes.NewReader(call.Body))
	if err != nil {
		return OperationResult{}, err
	}
	inner.RequestURI, inner.RemoteAddr = target, r.RemoteAddr
	for _, name := range []string{"Authorization", "User-Agent", "X-Forwarded-For"} {
		if vs := r.Header.Values(name); len(vs) > 0 {
			inner.Header[name] = append([]string(nil), vs...)
		}
	}
	inner.Header.Set(correlationHeader, st.correlation.String())
	if call.Body != nil {
		inner.Header.Set("Content-Type", "application/json")
	}
	for name, v := range call.Path {
		inner.SetPathValue(name, v)
	}
	buf := &callWriter{header: http.Header{}, limit: call.MaxResponse}
	rec := &recorder{ResponseWriter: buf}
	_ = d.errorMapping(route.handler)(rec, inner)
	if st.cutOff {
		span.FailWith("the response was cut off", nil)
		return OperationResult{}, errors.New("httpfw: operation " + desc.label() + " failed after its response began")
	}
	status := http.StatusOK
	if rec.wrote {
		status = rec.status
	}
	span.SetAttr(trace.Int("http.response.status_code", int64(status)))
	if status >= http.StatusInternalServerError {
		span.FailWith("answered "+strconv.Itoa(status), nil)
	}
	out := OperationResult{Status: status, Header: buf.header, TooLarge: buf.over}
	if !buf.over {
		out.Body = buf.body.Bytes()
	}
	return out, nil
}

// callTarget writes the request target of an in-process call: the pattern with each parameter's
// value percent-encoded, and the query.
func callTarget(p routePattern, call OperationCall) (string, error) {
	var sb strings.Builder
	for seg := range strings.SplitSeq(strings.TrimPrefix(p.text, "/"), "/") {
		sb.WriteByte('/')
		if !strings.HasPrefix(seg, "{") {
			sb.WriteString(seg)
			continue
		}
		name := strings.TrimSuffix(strings.TrimPrefix(seg, "{"), "}")
		v, ok := call.Path[name]
		if !ok {
			return "", errors.New("httpfw: the call gives no value for the path parameter '" + name + "'")
		}
		sb.WriteString(url.PathEscape(v))
	}
	if q := call.Query.Encode(); q != "" {
		sb.WriteByte('?')
		sb.WriteString(q)
	}
	return sb.String(), nil
}

// callWriter keeps a response in memory, up to a limit.
type callWriter struct {
	header http.Header
	body   bytes.Buffer
	limit  int64
	over   bool
}

func (w *callWriter) Header() http.Header { return w.header }

func (*callWriter) WriteHeader(int) {}

func (w *callWriter) Write(b []byte) (int, error) {
	if w.over || int64(w.body.Len()+len(b)) > w.limit {
		w.over = true
		w.body.Reset()
		return len(b), nil
	}
	return w.body.Write(b)
}
