package httpfw

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw/spa"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/trace"
)

const (
	correlationHeader = "X-Correlation-Id"
	keepHeader        = "X-Trace-Keep"
	unmatched         = "<unmatched>"
	statusClientGone  = 499 // what the access log records for a request the client abandoned
)

var validCorrelation = regexp.MustCompile(`^[A-Za-z0-9._-]{1,100}$`)

type bypassKey struct {
	method string
	path   string
}

// Dispatcher runs a request through the full pipeline: correlation id, error mapping, access log,
// global middleware, routing, context resolution, route middleware, handler. It is an
// http.Handler; the server and httptest both call it.
type Dispatcher struct {
	router *router
	global []Middleware
	bypass map[bypassKey]bool // server's own routes: no global middleware
	spa    *spa.Handler
	lines  []string
	opts   options
	// operations finds the compiled route of a typed operation, for CallOperation.
	operations map[*opDesc]*compiled

	pipeline       HandlerFunc // pre-compiled normal pipeline (built once in Compile)
	bypassPipeline HandlerFunc // pre-compiled server-own pipeline (built once in Compile)

	requests  *metrics.Counter
	durations *metrics.Timer
}

func (d *Dispatcher) buildPipelines() {
	wrap := func(base HandlerFunc) HandlerFunc {
		p := base
		if d.opts.cors != nil {
			p = d.opts.cors.step(p)
		}
		p = d.accessLog(p)
		p = d.errorMapping(p)
		return p
	}
	normal := HandlerFunc(d.route)
	for _, mw := range slices.Backward(d.global) {
		normal = mw(normal)
	}
	d.pipeline = wrap(normal)
	d.bypassPipeline = wrap(d.route)
}

// ServeHTTP implements http.Handler.
func (d *Dispatcher) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	st := &reqState{correlation: correlationOf(r), maxBody: d.opts.maxBody, logger: d.opts.logger, draining: d.opts.drain, dispatcher: d}
	bypass := len(d.bypass) > 0 && d.bypass[bypassKey{method: r.Method, path: r.URL.Path}]
	ctx := r.Context()
	if !bypass {
		caller, _ := trace.Extract(r.Header)
		origin := trace.ChildOf(caller, false)
		if written, ok := trace.WrittenAt(caller.State); ok && d.opts.clock.Now().Sub(written) > trace.LateAfter {
			origin = trace.LinkedTo(caller, false) // a delivery long after its row was written: a new trace that links back
		}
		var span *trace.Span
		ctx, span = d.opts.tracer.Root(ctx, trace.Server, unmatched, origin)
		st.span, st.sampled = span, caller.Sampled
	}
	r = r.WithContext(context.WithValue(ctx, stateKey{}, st))
	h := w.Header()
	h.Set(correlationHeader, st.correlation.String())
	if c := st.span.Context(); c.IsValid() {
		h.Set(trace.HeaderTraceparent, c.Traceparent())
	}
	h.Set("X-Content-Type-Options", "nosniff")
	rec := &recorder{ResponseWriter: w, head: r.Method == http.MethodHead}

	if bypass {
		_ = d.bypassPipeline(rec, r)
	} else {
		_ = d.pipeline(rec, r)
	}
	d.endSpan(st, rec, r)
	if st.cutOff {
		// the only way to tell the client that the body it has is not the whole one: net/http closes the
		// connection (HTTP/2: resets the stream) without the end of the body, and logs nothing
		panic(http.ErrAbortHandler)
	}
}

// endSpan names the request's span for its route, records how it was answered and ends it. Only a
// 5xx, or a response that was cut off, is an error: a 4xx is an outcome. The message is the status and never the error's text, which
// the log line carries beside the trace id.
func (d *Dispatcher) endSpan(st *reqState, rec *recorder, r *http.Request) {
	if st.span == nil {
		return
	}
	if st.span.Recording() {
		status := http.StatusOK
		if rec.wrote {
			status = rec.status
		}
		route := st.route
		if route == "" {
			route = unmatched
		}
		st.span.SetName(r.Method + " " + route)
		st.span.SetAttr(trace.String("http.request.method", r.Method), trace.String("http.route", route),
			trace.Int("http.response.status_code", int64(status)))
		switch {
		case st.cutOff:
			st.span.FailWith("the response was cut off", nil)
		case status >= http.StatusInternalServerError:
			st.span.FailWith("answered "+statusString(status), nil)
		}
	}
	st.span.End()
}

// TrustCaller says the application verified who sent the request (a signed delivery, a platform
// service token): the caller's sampled flag is then honoured, so a trace the caller keeps is kept
// here too. From anyone else the flag is ignored.
func TrustCaller(r *http.Request) {
	if st := stateOf(r); st.sampled {
		st.span.Keep(trace.KeptCaller)
	}
}

func correlationOf(r *http.Request) fw.CorrelationID {
	if v := r.Header.Get(correlationHeader); v != "" && validCorrelation.MatchString(v) {
		if id, err := fw.ParseCorrelationID(v); err == nil {
			return id
		}
	}
	return fw.NewCorrelationID()
}

func statusString(code int) string {
	switch code {
	case 200:
		return "200"
	case 201:
		return "201"
	case 204:
		return "204"
	case 302:
		return "302"
	case 304:
		return "304"
	case 400:
		return "400"
	case 401:
		return "401"
	case 403:
		return "403"
	case 404:
		return "404"
	case 405:
		return "405"
	case 409:
		return "409"
	case 422:
		return "422"
	case 429:
		return "429"
	case 500:
		return "500"
	case 502:
		return "502"
	case 503:
		return "503"
	default:
		return strconv.Itoa(code)
	}
}

// recorder remembers the status written, and drops the body of a HEAD request (the headers, among
// them the Content-Length a handler set, stay).
type recorder struct {
	http.ResponseWriter
	status int
	wrote  bool
	head   bool
}

func (r *recorder) WriteHeader(status int) {
	if r.wrote {
		return
	}
	r.status, r.wrote = status, true
	r.ResponseWriter.WriteHeader(status)
}

func (r *recorder) Write(b []byte) (int, error) {
	if !r.wrote {
		r.WriteHeader(http.StatusOK)
	}
	if r.head {
		return len(b), nil
	}
	return r.ResponseWriter.Write(b)
}

// FlushError is what http.ResponseController calls: a flush sends the header when nothing was
// written yet, so the response has begun.
func (r *recorder) FlushError() error {
	err := http.NewResponseController(r.ResponseWriter).Flush()
	if !r.wrote && !errors.Is(err, http.ErrNotSupported) {
		r.status, r.wrote = http.StatusOK, true
	}
	return err
}

// Unwrap lets http.ResponseController reach the real writer.
func (r *recorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

func asRecorder(w http.ResponseWriter) *recorder {
	rec, _ := w.(*recorder)
	return rec
}

func began(w http.ResponseWriter) bool {
	rec := asRecorder(w)
	return rec != nil && rec.wrote
}

// errorMapping turns returned errors and panics into the envelope. Once the response has begun there
// is no envelope to send any more: the failure is logged and the response is marked to be cut off
// (http contract section 8), so the client does not take the part it has for the whole.
func (d *Dispatcher) errorMapping(next HandlerFunc) HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) (_ error) {
		defer func() {
			p := recover()
			switch p {
			case nil:
				return
			case http.ErrAbortHandler: // the value a handler panics with to ask for exactly this
				stateOf(r).cutOff = true
				return
			}
			d.opts.logger.ErrorContext(r.Context(), "unhandled panic", slog.String("correlation_id", stateOf(r).correlation.String()),
				slog.Any("panic", p), slog.String(errlog.KeyStack, errlog.Recovered(p).Stack))
			if began(w) {
				stateOf(r).cutOff = true
				return
			}
			writeInternal(w)
		}()
		err := next(w, r)
		if err == nil {
			return nil
		}
		cid := stateOf(r).correlation.String()
		switch {
		case canceled(r, err), began(w) && r.Context().Err() != nil:
			// the request's own context ends when the client goes; a write to it then fails with whatever
			// the connection says
			d.opts.logger.DebugContext(r.Context(), "client disconnected", slog.String("correlation_id", cid))
		case began(w):
			if !errlog.Reported(err) {
				d.opts.logger.ErrorContext(r.Context(), "error after the response began", failed(r, err)...)
			}
			stateOf(r).cutOff = true
		case isService(err):
			se, _ := errors.AsType[ServiceError](err)
			// An expected outcome is not a failure and is on the access line. A 5xx is logged once:
			// here, unless whoever made it already did (the use-case runner logs every INTERNAL).
			if se.Status() >= http.StatusInternalServerError && !errlog.Reported(err) {
				d.opts.logger.ErrorContext(r.Context(), "request failed", failed(r, err)...)
			}
			setRetryAfter(w, se)
			writeEnvelope(w, se.Status(), se.Code(), se.Message(), serviceDetails(se))
		default:
			if secs, ok := unavailable(err); ok {
				d.opts.logger.WarnContext(r.Context(), "service unavailable", failed(r, err)...)
				writeUnavailable(w, secs)
				return nil
			}
			d.opts.logger.ErrorContext(r.Context(), "unhandled error", failed(r, err)...)
			writeInternal(w)
		}
		return nil
	}
}

// failed is the fields of a line about a request that failed: which request (the correlation id,
// the method and the matched route, never the path or the query), then what failed
// (errlog.Attrs: the text, the Go type beneath its context, and a code, a kind, an origin and a
// cause when the error has them).
func failed(r *http.Request, err error) []any {
	st := stateOf(r)
	route := st.route
	if route == "" {
		route = unmatched
	}
	return append([]any{
		slog.String("correlation_id", st.correlation.String()), slog.String("method", r.Method), slog.String("route", route),
	}, errlog.Args(err)...)
}

// outcome is what the access line says about a request that ended with an error: the envelope's
// "error" value as error_code and, when the error says where it was made, error_origin. Nothing
// for a request the client abandoned.
func outcome(r *http.Request, err error) []any {
	if err == nil || canceled(r, err) {
		return nil
	}
	code := "INTERNAL"
	if se, ok := errors.AsType[ServiceError](err); ok {
		code = se.Code()
	} else if _, ok := unavailable(err); ok {
		code = "UNAVAILABLE"
	}
	out := []any{slog.String(errlog.KeyCode, code)}
	if o := errlog.OriginOf(err); !o.IsZero() {
		out = append(out, slog.String(errlog.KeyOrigin, o.String()))
	}
	return out
}

func isService(err error) bool {
	_, ok := errors.AsType[ServiceError](err)
	return ok
}

func writeInternal(w http.ResponseWriter) {
	writeEnvelope(w, http.StatusInternalServerError, "INTERNAL", "internal error", nil)
}

// accessLog logs method, route pattern, status, duration and correlation id (never the query or a
// body) and records the request metrics with the same labels. The route label is the matched
// pattern, "(spa)" or "<unmatched>", so request paths never become label values.
func (d *Dispatcher) accessLog(next HandlerFunc) HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) error {
		start := d.opts.clock.Now()
		err := next(w, r)
		took := d.opts.clock.Now().Sub(start)
		st := stateOf(r)
		status := http.StatusOK
		switch rec := asRecorder(w); {
		case rec != nil && rec.wrote:
			status = rec.status
		case err != nil:
			status = statusOf(r, err)
		}
		route := st.route
		if route == "" {
			route = unmatched
		}
		if d.requests != nil {
			d.requests.With(r.Method, route, statusString(status)).Inc()
			d.durations.With(r.Method, route).Record(took)
		}
		if d.opts.logger.Enabled(r.Context(), slog.LevelInfo) {
			d.opts.logger.InfoContext(r.Context(), "request", append([]any{
				slog.String("method", r.Method), slog.String("route", route),
				slog.Int("status", status), slog.Int64("took_ms", took.Milliseconds()), slog.String("cid", st.correlation.String()),
			}, outcome(r, err)...)...)
		}
		return err
	}
}

func statusOf(r *http.Request, err error) int {
	switch {
	case canceled(r, err):
		return statusClientGone
	case isService(err):
		se, _ := errors.AsType[ServiceError](err)
		return se.Status()
	}
	if _, ok := unavailable(err); ok {
		return http.StatusServiceUnavailable
	}
	return http.StatusInternalServerError
}

// rawPath is the request-target's path as sent (still percent-encoded): RequestURI for a server
// request, else the URL's escaped path.
func rawPath(r *http.Request) string {
	target := r.RequestURI
	if target == "" {
		target = r.URL.EscapedPath()
	}
	if !strings.HasPrefix(target, "/") && strings.Contains(target, "://") { // absolute form
		if u, err := url.Parse(target); err == nil {
			target = u.EscapedPath()
		}
	}
	if i := strings.IndexByte(target, '?'); i >= 0 {
		target = target[:i]
	}
	return target
}

// splitPathSegments splits path[1:] on '/' into stack-backed buf, percent-decoding only segments
// containing '%'. Avoids the two heap slice allocations of strings.Split + make([]string).
func splitPathSegments(rest string, buf []string) ([]string, bool) {
	segs := buf[:0]
	hasPct := strings.IndexByte(rest, '%') >= 0
	for {
		idx := strings.IndexByte(rest, '/')
		var raw string
		if idx < 0 {
			raw = rest
		} else {
			raw = rest[:idx]
		}
		if hasPct && strings.IndexByte(raw, '%') >= 0 {
			dec, ok := decodeSegment(raw, false)
			if !ok {
				return nil, false
			}
			segs = append(segs, dec)
		} else {
			segs = append(segs, raw)
		}
		if idx < 0 {
			return segs, true
		}
		rest = rest[idx+1:]
	}
}

// route is the innermost framework step: match the path, then answer 404/405/OPTIONS/SPA or run
// the route.
func (d *Dispatcher) route(w http.ResponseWriter, r *http.Request) error {
	st := stateOf(r)
	path := rawPath(r)
	if !strings.HasPrefix(path, "/") {
		return NewError(http.StatusNotFound, "NOT_FOUND", "no route for this path")
	}
	var segBuf [8]string
	segments, ok := splitPathSegments(path[1:], segBuf[:0])
	if !ok {
		return NewError(http.StatusBadRequest, "VALIDATION", "request is invalid",
			Detail{"path", "INVALID_ENCODING: contains an invalid percent-escape"})
	}
	method := r.Method
	var paramBuf [8]string
	m := d.router.match(method, segments, paramBuf[:0])
	if m.kind == found {
		st.maxBody = m.route.maxBody // the route's own limit (MaxBody), checked below and while reading
	}
	if r.ContentLength > st.maxBody {
		return NewError(http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body is too large")
	}
	switch m.kind {
	case notFound:
		if d.spa != nil && d.spa.Answer(w, r, segments, spaResponder{st: st}) {
			return nil
		}
		return NewError(http.StatusNotFound, "NOT_FOUND", "no route for this path")
	case methodNotAllowed:
		w.Header().Set("Allow", allowHeader(m.allowed))
		return NewError(http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "method not allowed for this path")
	case optionsAnswer:
		w.Header().Set("Allow", allowHeader(m.allowed))
		w.WriteHeader(http.StatusNoContent)
		return nil
	case found:
		route := m.route
		st.route = route.pattern.text
		st.acceptForms = route.acceptForms
		st.openToHeld = route.openToHeld
		for i, name := range route.pattern.params {
			r.SetPathValue(name, m.paramValues[i])
		}
		if route.requiresContext {
			cx, err := d.resolve(r, route)
			if err != nil {
				return err
			}
			if cx.IsZero() {
				return errors.New("the ContextResolver returned the zero Context")
			}
			st.cx, st.hasCx = cx.WithCorrelation(st.correlation), true
			r = d.traced(r, st)
		}
		return route.handler(w, r)
	}
	return fmt.Errorf("httpfw: unknown match kind %d", m.kind)
}

// resolve resolves the Context of a route that requires one: by the resource's rule for a route
// marked ForResource (Compile checked that the resolver can), by the resolver's own otherwise.
func (d *Dispatcher) resolve(r *http.Request, route *compiled) (fw.Context, error) {
	if route.resource != nil {
		if rr, ok := d.opts.resolver.(ResourceResolver); ok {
			return rr.ResolveResource(r, *route.resource)
		}
		return fw.Context{}, errors.New("httpfw: a route marked ForResource without a ResourceResolver")
	}
	return d.opts.resolver.Resolve(r)
}

// traced places the resolved Context beside the request's span and applies the two keep rules that
// need to know the caller: a service account is a verified caller, and a caller holding the
// permission may ask for its trace to be kept.
func (d *Dispatcher) traced(r *http.Request, st *reqState) *http.Request {
	if kind, ok := st.cx.PrincipalKind(); ok && kind == fw.PrincipalService {
		TrustCaller(r)
	}
	if r.Header.Get(keepHeader) == "1" && st.cx.HasPermission(d.opts.keep) {
		st.span.Keep(trace.KeptAsked)
	}
	if d.opts.place == nil {
		return r
	}
	return r.WithContext(d.opts.place(r.Context(), st.cx))
}

// spaResponder is what the SPA answers through.
type spaResponder struct{ st *reqState }

func (s spaResponder) Bind(label string) { s.st.route = label }

func (spaResponder) Error(w http.ResponseWriter, status int, code, message string) {
	writeEnvelope(w, status, code, message, nil)
}
