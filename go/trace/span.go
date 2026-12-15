package trace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"

	"seroni.logres.io/go/errlog"
)

// Span is one timed piece of work. Its methods are safe for concurrent use and do nothing on a
// span that records nothing, on an ended span and on a nil span.
type Span struct {
	part   *part // nil: the span does nothing and has no context
	parent *Span
	root   bool
	id     SpanID

	// Guarded by part.mu.
	live bool // recording and not ended
	data SpanData
}

// noop is the span of a context that carries none.
var noop = &Span{}

type (
	spanKey struct{}
	logKey  struct{}
)

func withSpan(ctx context.Context, s *Span) context.Context {
	return context.WithValue(ctx, spanKey{}, s)
}

// SpanFromContext returns the active span of ctx, or a span that does nothing.
func SpanFromContext(ctx context.Context) *Span {
	if s, ok := ctx.Value(spanKey{}).(*Span); ok && s != nil {
		return s
	}
	return noop
}

// FromContext returns the context of the active span: what is written to an outgoing call or an
// outbox row. False when ctx carries no span.
func FromContext(ctx context.Context) (SpanContext, bool) {
	c := SpanFromContext(ctx).Context()
	return c, c.IsValid()
}

// Start starts an INTERNAL span beneath the active span of ctx. On a context without one it
// returns ctx and a span that does nothing; it never fails.
func Start(ctx context.Context, name string, attrs ...Attr) (context.Context, *Span) {
	return StartKind(ctx, Internal, name, attrs...)
}

// StartKind is [Start] for a span of another kind: the framework's own CLIENT and CONSUMER spans.
func StartKind(ctx context.Context, kind Kind, name string, attrs ...Attr) (context.Context, *Span) {
	parent := SpanFromContext(ctx)
	p := parent.part
	if p == nil {
		return ctx, noop
	}
	s := &Span{part: p, parent: parent, id: p.tracer.ids.SpanID()}
	if !p.recording {
		return withSpan(ctx, s), s
	}
	now := p.tracer.now()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return withSpan(ctx, s), s
	}
	s.live = true
	s.data = SpanData{TraceID: p.traceID, SpanID: s.id, Parent: parent.id, State: p.state, Name: name, Kind: kind, Start: now}
	s.data.Attrs, s.data.DroppedAttrs = setAttrs(nil, attrs)
	p.open[s] = struct{}{}
	return withSpan(ctx, s), s
}

// under reports whether a is an ancestor of s.
func (s *Span) under(a *Span) bool {
	for p := s.parent; p != nil; p = p.parent {
		if p == a {
			return true
		}
	}
	return false
}

// Context returns what the span says of itself to the next process. Sampled is true when the part
// is already known to be kept. The zero value for a span that does nothing.
func (s *Span) Context() SpanContext {
	if s == nil || s.part == nil {
		return SpanContext{}
	}
	p := s.part
	return SpanContext{TraceID: p.traceID, SpanID: s.id, Sampled: KeepReason(p.mark.Load()) != KeptNo, State: p.state}
}

// Keep marks the span's part as kept for a reason known while it runs ([KeptCapture], [KeptAsked]);
// its outgoing calls and outbox rows then say so. A weaker reason than the part already has changes
// nothing.
func (s *Span) Keep(reason KeepReason) {
	if s == nil || s.part == nil || reason == KeptSlow || reason == KeptError {
		return
	}
	s.part.raise(reason)
}

// Recording reports whether this span is actively recording attributes and timings.
func (s *Span) Recording() bool {
	return s != nil && s.part != nil && s.part.recording
}

// SetName renames the span: a request's span is named for its route once the route is known.
func (s *Span) SetName(name string) {
	if s == nil || s.part == nil || !s.part.recording {
		return
	}
	s.part.mu.Lock()
	defer s.part.mu.Unlock()
	if s.live {
		s.data.Name = name
	}
}

// Stream says the span's part lasts as long as its client listens (a server-sent event stream), so
// that its length is not slowness: the slow rule does not keep it.
func (s *Span) Stream() {
	if s == nil || s.part == nil {
		return
	}
	s.part.stream.Store(true)
}

// SetAttr sets attributes, replacing a key already set. A span holds at most 32; more are counted
// and dropped. Never pass a value bound to a statement, a body, a query string, a credential, an
// e-mail address or a secret (tracing contract section 6.3).
func (s *Span) SetAttr(attrs ...Attr) {
	if s == nil || s.part == nil || !s.part.recording {
		return
	}
	s.part.mu.Lock()
	defer s.part.mu.Unlock()
	if !s.live {
		return
	}
	var dropped int
	s.data.Attrs, dropped = setAttrs(s.data.Attrs, attrs)
	s.data.DroppedAttrs += dropped
}

// Event records that something happened now. A span holds at most 32 events.
func (s *Span) Event(name string, attrs ...Attr) {
	if s == nil || s.part == nil || !s.part.recording {
		return
	}
	now := s.part.tracer.now()
	s.part.mu.Lock()
	defer s.part.mu.Unlock()
	if !s.live {
		return
	}
	if len(s.data.Events) >= maxEvents {
		s.data.DroppedEvents++
		return
	}
	list, _ := setAttrs(nil, attrs)
	s.data.Events = append(s.data.Events, Event{Name: name, Time: now, Attrs: list})
}

// Fail marks the span as an error, with the error's message scrubbed for known data-leaking error
// types and cut to 200 characters, and the Go type of the error that failed as error.type (the
// value a log line carries as error_type), and its part as failed, which keeps it. A nil error
// does nothing. Only something unexpected is an error: an expected outcome is an attribute.
func (s *Span) Fail(err error) {
	if s == nil || s.part == nil || !s.part.recording || err == nil {
		return
	}
	s.part.mu.Lock()
	defer s.part.mu.Unlock()
	if !s.live {
		return
	}
	s.data.Status, s.data.Message = Error, cut(safeErrorMessage(err), maxValue)
	var dropped int
	s.data.Attrs, dropped = setAttrs(s.data.Attrs, []Attr{String(AttrErrorType, errlog.Type(err))})
	s.data.DroppedAttrs += dropped
	s.part.failed = true
}

// safeErrorMessage replaces known data-leaking error types anywhere in err's chain with short
// safe descriptions so that request URLs, host/port pairs, file paths, JSON payload fragments, or
// PostgreSQL server messages quoting bound values do not leak onto exported spans. Full error
// text stays in logs; error.type still records the concrete Go type.
func safeErrorMessage(err error) string {
	if _, ok := errors.AsType[*json.SyntaxError](err); ok {
		return "invalid JSON syntax"
	}
	if _, ok := errors.AsType[*json.UnmarshalTypeError](err); ok {
		return "unexpected JSON type"
	}
	if ue, ok := errors.AsType[*url.Error](err); ok {
		if ue.Op != "" {
			return "URL " + ue.Op + " error"
		}
		return "URL error"
	}
	if _, ok := errors.AsType[*net.DNSError](err); ok {
		return "DNS lookup error"
	}
	if ne, ok := errors.AsType[*net.OpError](err); ok {
		if ne.Op != "" {
			return "network " + ne.Op + " error"
		}
		return "network error"
	}
	if pe, ok := errors.AsType[*os.PathError](err); ok {
		if pe.Op != "" {
			return "file " + pe.Op + " error"
		}
		return "file error"
	}
	if le, ok := errors.AsType[*os.LinkError](err); ok {
		if le.Op != "" {
			return "file " + le.Op + " error"
		}
		return "file error"
	}
	if hasTypeName(err, "*pgconn.PgError") {
		return "database error"
	}
	return err.Error()
}

// hasTypeName checks err and its unwrapped chain for a concrete Go type name without importing the
// driver package (keeping go/trace dependency-free).
func hasTypeName(err error, want string) bool {
	if err == nil {
		return false
	}
	if fmt.Sprintf("%T", err) == want {
		return true
	}
	if multi, ok := err.(interface{ Unwrap() []error }); ok {
		for _, sub := range multi.Unwrap() {
			if hasTypeName(sub, want) {
				return true
			}
		}
		return false
	}
	return hasTypeName(errors.Unwrap(err), want)
}

// FailWith is [Span.Fail] with a message chosen by the caller in place of the error's own text, for
// an error whose text may repeat data a span must not carry (a server's message that quotes a bound
// value, an unhandled error's detail). error.type is still the type of err; a nil err sets none.
func (s *Span) FailWith(message string, err error) {
	if s == nil || s.part == nil || !s.part.recording {
		return
	}
	s.part.mu.Lock()
	defer s.part.mu.Unlock()
	if !s.live {
		return
	}
	s.data.Status, s.data.Message = Error, cut(message, maxValue)
	if err != nil {
		var dropped int
		s.data.Attrs, dropped = setAttrs(s.data.Attrs, []Attr{String(AttrErrorType, errlog.Type(err))})
		s.data.DroppedAttrs += dropped
	}
	s.part.failed = true
}

// End ends the span, and with it any span still open beneath it. Ending the root decides the part.
// A second End does nothing.
func (s *Span) End() {
	if s == nil || s.part == nil || !s.part.recording {
		return
	}
	p := s.part
	now := p.tracer.now()
	p.mu.Lock()
	if !s.live {
		p.mu.Unlock()
		return
	}
	lasted := now.Sub(s.data.Start)
	left := p.endLocked(s, now)
	var (
		d     Decision
		spans []SpanData
	)
	switch {
	case s.root:
		p.closed = true
		d, spans = p.takeLocked(p.reasonLocked(lasted, true))
	case now.Sub(p.groupStart) >= p.tracer.maxPartAge:
		p.groupStart = now
		d, spans = p.takeLocked(p.reasonLocked(0, false))
	}
	p.mu.Unlock()
	p.tracer.deliver(d, spans, left)
}

// ContextWithLogAttrs returns ctx carrying the fields every log line of the request should have:
// the framework places a Context's fields here where it makes the Context. They replace the ones
// ctx carried.
func ContextWithLogAttrs(ctx context.Context, attrs ...slog.Attr) context.Context {
	return context.WithValue(ctx, logKey{}, append([]slog.Attr(nil), attrs...))
}

// LogAttrs returns the fields a log line written with ctx carries without its call site adding
// them: trace_id and span_id of the active span, then the fields of [ContextWithLogAttrs]. Nil when
// ctx carries neither.
func LogAttrs(ctx context.Context) []slog.Attr {
	var out []slog.Attr
	if c, ok := FromContext(ctx); ok {
		out = append(out, slog.String("trace_id", c.TraceID.String()), slog.String("span_id", c.SpanID.String()))
	}
	if placed, ok := ctx.Value(logKey{}).([]slog.Attr); ok {
		out = append(out, placed...)
	}
	return out
}
